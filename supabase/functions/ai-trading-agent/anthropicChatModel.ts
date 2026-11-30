/**
 * Claude ChatModel — Anthropic Messages API behind the provider-neutral seam.
 *
 * Transcript = Anthropic MessageParam[] (historyToMessages; images stay in the
 * current user message for every round so caching + append-only hold). The
 * transcript is append-only within a turn: assistant `response.content` is
 * echoed back unchanged (thinking blocks are bound to model + conversation),
 * and every tool_use id gets exactly one tool_result, all in ONE user message.
 *
 * SSE (only when opts.writer is set), mirroring the Gemini paths:
 *   thinking deltas            → reasoning_chunk (live, both phases)
 *   phase 'initial'            → text buffered; at the end thought_chunk when
 *                                the round has tool calls, else text_chunk
 *   phase 'continuation'       → text_chunk live (the streaming loop emits
 *                                text_reset + thought_chunk if calls follow)
 *   refusal                    → text_reset (if text was streamed) + apology
 *
 * See .planning/architecture/orion-claude-provider.md ("Claude API rules").
 */

import { log } from '../_shared/supabase.ts';
import { ANTHROPIC_MODEL, effortFor } from '../_shared/llm/config.ts';
import { type ClaudeMessage, streamClaude } from '../_shared/llm/anthropicClient.ts';
import {
  type ClaudeImageMediaType,
  type ContentBlock,
  extractCalls,
  extractText,
  historyToMessages,
  type MessageParam,
  normalizeStop,
  normalizeUsage,
  toClaudeTools,
  toolResultMessage,
  type ToolResultInput,
} from '../_shared/llm/anthropicTranslate.ts';
import type {
  ChatCall,
  ChatHistoryMessage,
  ChatImage,
  ChatModel,
  ChatRound,
  ChatTranscript,
  GenerateOpts,
  ToolRoundResult,
} from './chatModel.ts';
import { loadInjectedImage, sendSSE } from './sseHelpers.ts';
import { splitSystemPromptForCache } from './systemPrompt.ts';

/** Agent-loop wall-clock budget (leaves headroom under the 150 s edge limit). */
export const ANTHROPIC_WALL_CLOCK_BUDGET_MS = 110_000;
/** Floor for a single call's abort timeout once the budget is (nearly) spent. */
const MIN_CALL_TIMEOUT_MS = 5_000;

/** Claude per-image limit is 5 MB of base64 → ~3.75 MB raw. */
const TOOL_IMAGE_MAX_BYTES = 3_750_000;
const TOOL_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;

export const REFUSAL_TEXT =
  "I'm sorry, but I can't help with that request. Feel free to ask me something else about " +
  'your trading.';
const NOT_EXECUTED_RESULT =
  'Error: this tool call was not executed this round (skipped by the agent loop). ' +
  'Do not assume it ran.';

interface ClaudeTranscript {
  messages: MessageParam[];
  /** Transcript start (ms epoch) — anchors the per-call abort timeout. */
  startedAtMs: number;
}

type Block = Record<string, unknown>;

function unwrap(t: ChatTranscript): ClaudeTranscript {
  return t as unknown as ClaudeTranscript;
}

function wrap(c: ClaudeTranscript): ChatTranscript {
  return c as unknown as ChatTranscript;
}

/** Test/debug accessor: the Claude messages a transcript currently holds. */
export function claudeMessagesOf(t: ChatTranscript): MessageParam[] {
  return unwrap(t).messages;
}

function startTranscript(
  history: ChatHistoryMessage[],
  message: string,
  images?: ChatImage[],
): ChatTranscript {
  const turns = history.map((m) => ({
    role: m.role === 'user' ? 'user' as const : 'assistant' as const,
    content: m.content,
  }));
  const messages = historyToMessages(turns, message, images?.map((i) => i.url));
  markHistoryBreakpoint(messages);
  return wrap({ messages, startedAtMs: Date.now() });
}

/**
 * Cache breakpoint on the last stored-history message (just before the current user
 * message). Stored history is append-only text, so next turn's prefix matches up to
 * here and the whole history is read from cache instead of re-written. Breakpoint
 * budget: 2 system blocks + this + the automatic end-of-request one = the API max of 4.
 */
function markHistoryBreakpoint(messages: MessageParam[]): void {
  if (messages.length < 2) return;
  const i = messages.length - 2;
  const m = messages[i];
  if (!m.content) return;
  const blocks = typeof m.content === 'string'
    ? [{ type: 'text' as const, text: m.content }]
    : [...m.content];
  const last = blocks.length - 1;
  if (last < 0) return;
  blocks[last] = { ...blocks[last], cache_control: { type: 'ephemeral' } } as typeof blocks[number];
  messages[i] = { ...m, content: blocks } as MessageParam;
}

/**
 * Ordered SSE emission from the synchronous stream hooks: each event is
 * chained onto the previous one so the client sees them in stream order.
 */
class RoundEmitter {
  private chain: Promise<void> = Promise.resolve();
  private streamedText = false;

  constructor(
    private readonly writer: WritableStreamDefaultWriter,
    private readonly phase: GenerateOpts['phase'],
  ) {}

  private emit(event: 'text_chunk' | 'text_reset' | 'thought_chunk' | 'reasoning_chunk',
    data: Record<string, unknown>): void {
    this.chain = this.chain.then(() => sendSSE(this.writer, event, data));
  }

  readonly hooks = {
    onThinking: (delta: string) => {
      if (delta) this.emit('reasoning_chunk', { text: delta });
    },
    onText: (delta: string) => {
      // Initial phase buffers: we only know text vs narration once calls are known.
      if (this.phase !== 'continuation' || !delta) return;
      this.streamedText = true;
      this.emit('text_chunk', { text: delta });
    },
  };

  /** Flush the buffered initial-phase text the way callGeminiStreaming does. */
  async finish(text: string, hasCalls: boolean): Promise<void> {
    if (this.phase === 'initial' && text) {
      this.emit(hasCalls ? 'thought_chunk' : 'text_chunk', { text });
    }
    await this.chain;
  }

  /** Replace anything already streamed with the fixed refusal reply. */
  async refusal(): Promise<void> {
    if (this.streamedText) this.emit('text_reset', {});
    this.emit('text_chunk', { text: REFUSAL_TEXT });
    await this.chain;
  }

  /** Drain pending writes (error path — never leave writes dangling). */
  async settle(): Promise<void> {
    await this.chain;
  }
}

function toChatCalls(content: ContentBlock[]): ChatCall[] {
  return extractCalls(content).map((c) => ({ name: c.name, args: c.args, id: c.id }));
}

function logRound(message: ClaudeMessage, calls: number): void {
  const u = message.usage;
  log(`[claude] ${message.model} stop=${message.stop_reason} calls=${calls} ` +
    `in=${u.input_tokens} cacheRead=${u.cache_read_input_tokens ?? 0} ` +
    `cacheWrite=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens}`, 'info');
}

/** Final Claude message → ChatRound (refusal / truncation handling included). */
async function toRound(message: ClaudeMessage, emitter?: RoundEmitter): Promise<ChatRound> {
  const finishReason = normalizeStop(message.stop_reason);
  const usage = normalizeUsage(message.usage, message.model) as unknown as Record<string, unknown>;
  const raw = message.content;
  if (finishReason === 'REFUSAL') {
    log('[claude] stop_reason=refusal — replying with the fixed refusal text', 'warn');
    logRound(message, 0);
    await emitter?.refusal();
    return { text: REFUSAL_TEXT, calls: [], usage, finishReason, raw };
  }
  const text = extractText(raw);
  let calls = toChatCalls(raw);
  if (finishReason === 'MAX_TOKENS' && calls.length > 0) {
    // Tool inputs may be truncated mid-JSON — never execute them.
    log(`[claude] ${message.stop_reason} with ${calls.length} tool call(s) — dropping them`,
      'warn');
    calls = [];
  }
  logRound(message, calls.length);
  await emitter?.finish(text, calls.length > 0);
  return { text, calls, usage, finishReason, raw };
}

function assertEndsWithUser(messages: MessageParam[]): void {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') {
    // An assistant-final transcript is a prefill — a 400 on current Claude models.
    throw new Error('Claude transcript must end with a user message before generate()');
  }
}

function callTimeoutMs(c: ClaudeTranscript): number {
  const remaining = ANTHROPIC_WALL_CLOCK_BUDGET_MS - (Date.now() - c.startedAtMs);
  return Math.max(MIN_CALL_TIMEOUT_MS, remaining);
}

/**
 * One Claude round. `opts.maxOutputTokens` is deliberately not forwarded:
 * adaptive thinking spends from the same max_tokens budget, so the Gemini-
 * tuned 8000 would starve answers — streamClaude uses CLAUDE_MAX_TOKENS.
 */
async function generate(t: ChatTranscript, opts: GenerateOpts): Promise<ChatRound> {
  const c = unwrap(t);
  assertEndsWithUser(c.messages);
  const tools = opts.tools.length > 0 ? toClaudeTools(opts.tools) : undefined;
  const emitter = opts.writer ? new RoundEmitter(opts.writer, opts.phase) : undefined;
  const signal = AbortSignal.timeout(callTimeoutMs(c));
  let message: ClaudeMessage;
  try {
    message = await streamClaude({
      system: splitSystemPromptForCache(opts.system),
      messages: [...c.messages],
      tools,
      // tool_choice only matters (and is only sent) when tools are defined.
      toolChoice: tools && opts.mode === 'NONE' ? 'none' : 'auto',
      effort: effortFor(opts.thinkingLevel),
    }, emitter?.hooks, signal);
  } catch (err) {
    await emitter?.settle();
    // Our own wall-clock timeout: return an empty round so the loop degrades the
    // same way as a silent model (break → synthesis → fallback text) instead of
    // failing the whole turn. Genuine API errors still throw.
    if (signal.aborted) return timedOutRound();
    throw err;
  }
  return toRound(message, emitter);
}

function timedOutRound(): ChatRound {
  log('Claude call aborted by wall-clock timeout — returning empty round', 'warn');
  return { text: '', calls: [], finishReason: 'TIMEOUT', raw: [] };
}

function sameCall(a: ChatCall, name: string, input: unknown): boolean {
  return a.name === name && JSON.stringify(a.args) === JSON.stringify(input ?? {});
}

/**
 * The result for one tool_use block: matched by id; otherwise (a call the loop
 * deduped without its own result) reuse an identical call's result; otherwise
 * an is_error "not executed" result. Every tool_use id must be answered.
 */
function resultFor(block: Block, results: ToolRoundResult[]): ToolRoundResult {
  const id = block.id as string;
  const name = block.name as string;
  const byId = results.find((r) => r.call.id === id);
  if (byId) return byId;
  const twin = results.find((r) => sameCall(r.call, name, block.input));
  if (twin) {
    log(`[claude] tool_use ${id} (${name}) had no result — reusing a duplicate's`, 'warn');
    return { call: { ...twin.call, id }, result: twin.result, ok: twin.ok };
  }
  log(`[claude] tool_use ${id} (${name}) had no result — answering is_error`, 'warn');
  return { call: { name, args: {}, id }, result: NOT_EXECUTED_RESULT, ok: false };
}

/** Tool result → tool_result input, attaching an `[IMAGE_ANALYSIS:url]` image. */
async function toToolResultInput(id: string, r: ToolRoundResult): Promise<ToolResultInput> {
  const loaded = await loadInjectedImage(r.result, {
    maxBytes: TOOL_IMAGE_MAX_BYTES,
    allowedMimeTypes: TOOL_IMAGE_MIME_TYPES,
  });
  const input: ToolResultInput = { id, name: r.call.name, result: loaded.text, ok: r.ok };
  if (loaded.image) {
    input.image = {
      mediaType: loaded.image.mimeType as ClaudeImageMediaType,
      base64: loaded.image.base64,
    };
  }
  return input;
}

async function appendToolRound(
  t: ChatTranscript,
  round: ChatRound,
  results: ToolRoundResult[],
): Promise<void> {
  const content = (round.raw ?? []) as Block[];
  const toolUses = content.filter((b) => b.type === 'tool_use');
  if (toolUses.length === 0) {
    throw new Error('appendToolRound: Claude round has no tool_use blocks to answer');
  }
  const inputs = await Promise.all(
    toolUses.map((b) => toToolResultInput(b.id as string, resultFor(b, results))),
  );
  const c = unwrap(t);
  // Echo the assistant content unchanged (thinking blocks + signatures).
  c.messages.push({ role: 'assistant', content } as unknown as MessageParam);
  c.messages.push(toolResultMessage(inputs));
}

function toBlocks(content: MessageParam['content']): Block[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : [...(content ?? [])] as unknown as Block[];
}

/**
 * Append a text turn. Same role as the last message → merged into it (a NEW
 * message object, so a fork never mutates its parent) to keep alternation.
 * Empty assistant text is skipped (the API rejects empty text blocks).
 */
function appendText(t: ChatTranscript, role: 'user' | 'assistant', text: string): void {
  const c = unwrap(t);
  if (text.trim() === '') {
    if (role === 'assistant') return;
    text = '(empty)';
  }
  const last = c.messages[c.messages.length - 1];
  if (last && last.role === role) {
    const merged = [...toBlocks(last.content), { type: 'text', text }];
    c.messages[c.messages.length - 1] = { role, content: merged } as unknown as MessageParam;
    return;
  }
  c.messages.push({ role, content: text });
}

export function createAnthropicChatModel(): ChatModel {
  return {
    provider: 'anthropic',
    model: ANTHROPIC_MODEL,
    wallClockBudgetMs: ANTHROPIC_WALL_CLOCK_BUDGET_MS,
    startTranscript,
    generate,
    appendToolRound,
    appendText,
    fork(t) {
      const c = unwrap(t);
      return wrap({ messages: [...c.messages], startedAtMs: c.startedAtMs });
    },
  };
}
