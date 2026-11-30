/**
 * Gemini ChatModel — wraps the existing Gemini callers without changing a
 * byte of the outgoing requests:
 *
 *   initial + writer      → callGeminiStreaming (images, preflight, retries)
 *   initial, no writer    → callGemini (non-streaming chat + reminders)
 *   continuation          → callGeminiWithContents (streaming iff writer)
 *
 * The transcript is the Gemini `contents` array the handlers used to build
 * inline: history mapped to user/model text parts + the user message as a
 * text-only part (images ride only on the initial request), then per tool
 * round the model turn echoed verbatim from rawParts (thoughtSignature
 * preservation; buildFunctionCallPart fallback) + functionResponse parts.
 */

import { MODEL } from './agentConfig.ts';
import type {
  ChatHistoryMessage,
  ChatImage,
  ChatModel,
  ChatRound,
  ChatTranscript,
  GenerateOpts,
  ToolRoundResult,
} from './chatModel.ts';
import { buildFunctionCallPart, type ParsedFunctionCall } from './functionCallHelpers.ts';
import { buildFunctionResponseParts } from './sseHelpers.ts';
import { callGemini, callGeminiWithContents } from './geminiCalls.ts';
import { callGeminiStreaming } from './geminiStreaming.ts';

/** Agent-loop wall-clock budget (the 150s edge limit minus persist headroom). */
export const GEMINI_WALL_CLOCK_BUDGET_MS = 130_000;

type GeminiContents = Array<{ role: string; parts: Array<Record<string, unknown>> }>;

interface GeminiTranscript {
  history: ChatHistoryMessage[];
  message: string;
  images?: ChatImage[];
  contents: GeminiContents;
}

function unwrap(t: ChatTranscript): GeminiTranscript {
  return t as unknown as GeminiTranscript;
}

function wrap(g: GeminiTranscript): ChatTranscript {
  return g as unknown as ChatTranscript;
}

/** Test/debug accessor: the Gemini `contents` a transcript currently holds. */
export function geminiContentsOf(t: ChatTranscript): GeminiContents {
  return unwrap(t).contents;
}

function toCalls(r: { functionCall?: ParsedFunctionCall; functionCalls?: ParsedFunctionCall[] }) {
  if (r.functionCalls && r.functionCalls.length > 0) return r.functionCalls;
  return r.functionCall ? [r.functionCall] : [];
}

async function generateInitial(
  apiKey: string,
  g: GeminiTranscript,
  opts: GenerateOpts,
): Promise<ChatRound> {
  // Both initial callers pin tool_config AUTO + maxOutputTokens 8000 in the
  // request body; opts.mode / opts.maxOutputTokens are not consulted here.
  if (opts.writer) {
    const r = await callGeminiStreaming(
      apiKey, opts.system, g.message, g.history, opts.tools,
      opts.writer, g.images, opts.thinkingLevel,
    );
    return {
      text: r.text ?? '',
      calls: toCalls(r),
      usage: r.usageMetadata,
      emptyBug: r.emptyBug,
      raw: r.rawParts ?? [],
    };
  }
  // Non-streaming initial never carried images or a per-turn thinking level.
  const r = await callGemini(apiKey, opts.system, g.message, g.history, opts.tools);
  return {
    text: r.text ?? '',
    calls: toCalls(r),
    usage: r.usageMetadata,
    finishReason: r.finishReason,
    raw: r.rawParts,
  };
}

async function generateContinuation(
  apiKey: string,
  g: GeminiTranscript,
  opts: GenerateOpts,
): Promise<ChatRound> {
  // `mode` / `thinkingLevel` pass through as-is: undefined keeps each
  // branch's existing default (streaming AUTO; shared helper's own default).
  const r = await callGeminiWithContents(apiKey, g.contents, opts.tools, {
    streaming: !!opts.writer,
    writer: opts.writer,
    maxOutputTokens: opts.maxOutputTokens,
    mode: opts.mode,
    systemInstruction: opts.system,
    thinkingLevel: opts.thinkingLevel,
  });
  return {
    text: r.text,
    calls: toCalls(r),
    usage: r.usageMetadata,
    finishReason: r.finishReason,
    raw: r.rawParts,
  };
}

async function appendToolRound(
  t: ChatTranscript,
  round: ChatRound,
  results: ToolRoundResult[],
): Promise<void> {
  const userParts: Array<Record<string, unknown>> = [];
  for (const { call, result } of results) {
    userParts.push(...await buildFunctionResponseParts(call.name, result, call.id));
  }
  const rawParts = (round.raw ?? []) as Array<Record<string, unknown>>;
  const modelParts = rawParts.length > 0 ? rawParts : round.calls.map(buildFunctionCallPart);
  const g = unwrap(t);
  g.contents.push({ role: 'model', parts: modelParts });
  g.contents.push({ role: 'user', parts: userParts });
}

function startTranscript(
  history: ChatHistoryMessage[],
  message: string,
  images?: ChatImage[],
): ChatTranscript {
  const contents: GeminiContents = [
    ...history.map((msg) => ({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }] as Array<Record<string, unknown>>,
    })),
    { role: 'user', parts: [{ text: message }] },
  ];
  return wrap({ history, message, images, contents });
}

export function createGeminiChatModel(apiKey: string): ChatModel {
  return {
    provider: 'gemini',
    model: MODEL,
    wallClockBudgetMs: GEMINI_WALL_CLOCK_BUDGET_MS,
    startTranscript,
    generate: (t, opts) => opts.phase === 'initial'
      ? generateInitial(apiKey, unwrap(t), opts)
      : generateContinuation(apiKey, unwrap(t), opts),
    appendToolRound,
    appendText(t, role, text) {
      unwrap(t).contents.push({ role: role === 'user' ? 'user' : 'model', parts: [{ text }] });
    },
    fork(t) {
      const g = unwrap(t);
      return wrap({ ...g, contents: [...g.contents] });
    },
  };
}
