/**
 * handleStreamingRequest — SSE streaming chat turn handler.
 *
 * Manages the function-calling loop for a streaming chat turn:
 * initial model call → tool execution → continuation calls → synthesis.
 * Post-loop processing (ID validation, tag-chip injection, persist, done SSE)
 * is delegated to turnPostProcess.ts. All provider specifics live behind the
 * ChatModel (chatModel.ts).
 */

import { log, createServiceClient, corsHeaders } from '../_shared/supabase.ts';
import { classifyProviderError } from './formatters.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import type { ThinkingLevel } from './agentConfig.ts';
import { redactToolErrorForClient } from './requestHelpers.ts';
import { createSSEStream, sendSSE } from './sseHelpers.ts';
import { turnPostProcess } from './turnPostProcess.ts';
import type { ChatModel, ChatRound, ChatTranscript, GenerateOpts } from './chatModel.ts';
import { TurnUsage } from './turnUsage.ts';
import {
  MAX_TOOL_TURNS,
  batchKeyOf,
  executeToolCalls,
  forceSynthesis,
  searchWebCapReached,
  type ExecutedCall,
} from './toolLoop.ts';

export interface StreamingParams {
  model: ChatModel;
  systemPrompt: string;
  message: string;
  conversationHistory: Array<{ role: string; content: string }>;
  allTools: GeminiFunctionDeclaration[];
  userId: string;
  calendarId: string | undefined;
  projectRef: string;
  supabaseAccessToken: string;
  supabaseUrl: string;
  userImages?: Array<{ url: string; mimeType: string }>;
  calendarTags?: string[];
  conversationId?: string;
  thinkingLevel?: ThinkingLevel;
}

/** Per-turn mutable state threaded through the loop helpers. */
interface TurnState {
  p: StreamingParams;
  writer: WritableStreamDefaultWriter;
  transcript: ChatTranscript;
  usage: TurnUsage;
  wallClockStartMs: number;
  functionCalls: ExecutedCall[];
  finalText: string;
  turnCount: number;
}

const EMPTY_BUG_MAX_RETRIES = 3;
const EMPTY_BUG_RETRY_TOOLS = [
  'execute_sql', 'search_web', 'get_market_data', 'manage_note', 'update_memory',
];
const EMPTY_FALLBACK_TEXT =
  "I apologize, but I'm having trouble generating a response right now. This appears to be a " +
  'temporary issue with the AI service. Please try rephrasing your question or try again in a ' +
  'moment.';
const SYNTHESIS_FALLBACK_TEXT =
  'I gathered some data but ran into a temporary issue composing my response. Please try again.';

function genOpts(s: TurnState, phase: GenerateOpts['phase']): GenerateOpts {
  return {
    system: s.p.systemPrompt,
    tools: s.p.allTools,
    phase,
    maxOutputTokens: 8000,
    thinkingLevel: s.p.thinkingLevel,
    writer: s.writer,
  };
}

/** Message + tool set for empty-bug retry N (each attempt narrows further). */
function retryRequest(s: TurnState, attempt: number) {
  const { message, conversationHistory, allTools } = s.p;
  const lastAssistantMsg = [...conversationHistory].reverse().find(m => m.role === 'assistant');
  const contextPrefix = lastAssistantMsg
    ? `(Continuing our conversation - you previously said: ` +
      `"${lastAssistantMsg.content.substring(0, 200)}...")\n\n`
    : '';
  if (attempt === 1) {
    return {
      message: `${contextPrefix}User response: "${message}"\n\n` +
        `Please respond to the user's message above.`,
      tools: allTools,
    };
  }
  if (attempt === 2) {
    const tools = allTools.filter(t => EMPTY_BUG_RETRY_TOOLS.includes(t.name));
    log(`Retry 2: Using reduced tool set (${tools.length} tools)`, 'info');
    return {
      message: `${contextPrefix}User says: "${message}"\n\nProvide a helpful response.`,
      tools,
    };
  }
  log('Retry 3: No tools - forcing text response', 'info');
  return {
    message: `The user said: "${message}"\n\nBased on our conversation, please provide a ` +
      `helpful response. You can ask clarifying questions if needed.`,
    tools: [] as GeminiFunctionDeclaration[],
  };
}

/**
 * Gemini known empty-STOP bug: re-issue the initial request (fresh transcript
 * with a clarified message, progressively fewer tools) with backoff. The main
 * transcript keeps the ORIGINAL message; only the retry's raw parts are echoed.
 */
async function retryEmptyBug(s: TurnState, round: ChatRound): Promise<ChatRound> {
  log('Detected Gemini empty content bug, attempting retry with context enhancement', 'warn');
  let result = round;
  for (let attempt = 1; attempt <= EMPTY_BUG_MAX_RETRIES; attempt++) {
    // Stop retrying once the wall-clock budget is spent so the turn can still persist.
    if (Date.now() - s.wallClockStartMs > s.p.model.wallClockBudgetMs) {
      log('Wall-clock budget exhausted during empty-bug retries — stopping retries', 'warn');
      break;
    }
    const delayMs = Math.pow(2, attempt - 1) * 1000;
    log(`Retry ${attempt}/${EMPTY_BUG_MAX_RETRIES} after ${delayMs}ms delay`, 'info');
    await new Promise(resolve => setTimeout(resolve, delayMs));

    const req = retryRequest(s, attempt);
    const retryTranscript = s.p.model.startTranscript(
      s.p.conversationHistory, req.message, s.p.userImages,
    );
    result = await s.p.model.generate(retryTranscript, {
      ...genOpts(s, 'initial'),
      tools: req.tools,
    });
    s.usage.recordRetry(result.usage);
    if (!result.emptyBug && (result.text || result.calls.length > 0)) {
      log(`Retry ${attempt} succeeded`, 'info');
      break;
    }
    log(`Retry ${attempt} also returned empty`, 'warn');
  }
  if (result.emptyBug || (!result.text && result.calls.length === 0)) {
    log('All retries failed - providing fallback response', 'warn');
    s.finalText = EMPTY_FALLBACK_TEXT;
    await sendSSE(s.writer, 'text_chunk', { text: s.finalText });
  }
  return result;
}

/** Execute one round's tool calls, emitting tool_call/tool_result SSE events. */
async function runToolRound(s: TurnState, round: ChatRound, writeKeys: Set<string>) {
  log(`Executing ${round.calls.length} function(s)`, 'info');
  for (const call of round.calls) {
    await sendSSE(s.writer, 'tool_call', { name: call.name, args: call.args });
  }
  const results = await executeToolCalls(round.calls, {
    userId: s.p.userId, calendarId: s.p.calendarId, conversationId: s.p.conversationId,
    projectRef: s.p.projectRef, supabaseAccessToken: s.p.supabaseAccessToken,
    supabaseClient: createServiceClient(),
  }, writeKeys, '');
  for (const { call, result } of results) {
    await sendSSE(s.writer, 'tool_result', {
      name: call.name,
      result: redactToolErrorForClient(call.name, result),
    });
    s.functionCalls.push({ name: call.name, args: call.args, result });
  }
  await s.p.model.appendToolRound(s.transcript, round, results);
}

/** Function-calling loop. Returns the last round (the caller reads its text). */
async function runToolLoop(s: TurnState, first: ChatRound): Promise<ChatRound> {
  const executedWriteKeys = new Set<string>();
  let round = first;
  let lastBatchKey = '';
  while (s.turnCount < MAX_TOOL_TURNS) {
    s.turnCount++;
    const elapsedMs = Date.now() - s.wallClockStartMs;
    if (elapsedMs > s.p.model.wallClockBudgetMs) {
      log(`Wall-clock budget exhausted (${elapsedMs}ms) after ${s.turnCount} turns — ` +
        'breaking loop', 'warn');
      break;
    }
    if (round.calls.length === 0) {
      if (round.text) s.finalText = round.text;
      else if (!s.finalText) {
        log('Warning: No function calls and no text in response — breaking loop', 'warn');
      }
      break;
    }
    const batchKey = batchKeyOf(round.calls);
    if (batchKey === lastBatchKey) {
      log('Detected repeated function batch — breaking loop to prevent infinite loop', 'info');
      break;
    }
    lastBatchKey = batchKey;
    if (searchWebCapReached(s.functionCalls, round.calls)) {
      log('search_web rate limit reached (3 calls per turn) — breaking loop', 'info');
      break;
    }

    await runToolRound(s, round, executedWriteKeys);
    const next = await s.p.model.generate(s.transcript, genOpts(s, 'continuation'));
    s.usage.record(next.usage);
    if (next.calls.length === 0 && next.text) {
      s.finalText = next.text;
    } else if (next.calls.length > 0 && next.text) {
      // Narration streamed as text before the tool calls — demote it to a thought.
      await sendSSE(s.writer, 'text_reset', {});
      await sendSSE(s.writer, 'thought_chunk', { text: next.text });
    }
    round = next;
  }
  return round;
}

/** No answer text after the loop: one tool-less synthesis round, then a fallback. */
async function synthesizeIfSilent(s: TurnState): Promise<void> {
  if (s.finalText) {
    log(`Completed in ${s.turnCount} turns with ${s.functionCalls.length} function calls`, 'info');
    return;
  }
  log(`Warning: Completed in ${s.turnCount} turns with ${s.functionCalls.length} function ` +
    'calls but NO TEXT — forcing synthesis with tool_config=NONE', 'warn');
  try {
    const synth = await forceSynthesis(s.p.model, s.transcript, s.p.systemPrompt, s.p.allTools);
    s.usage.record(synth.usage);
    if (synth.text) {
      s.finalText = synth.text;
      await sendSSE(s.writer, 'text_chunk', { text: s.finalText });
      log(`Forced synthesis succeeded (${s.finalText.length} chars)`, 'info');
    } else if (synth.finishReason === 'MAX_TOKENS') {
      log('Forced synthesis hit MAX_TOKENS with empty text — tool-result history too large ' +
        'to summarise in one turn', 'warn');
    }
  } catch (synthErr) {
    log(`Forced synthesis failed: ${synthErr}`, 'error');
  }
  if (!s.finalText) {
    s.finalText = SYNTHESIS_FALLBACK_TEXT;
    await sendSSE(s.writer, 'text_chunk', { text: s.finalText });
  }
}

async function runStreamingTurn(p: StreamingParams, writer: WritableStreamDefaultWriter) {
  const s: TurnState = {
    p,
    writer,
    transcript: p.model.startTranscript(p.conversationHistory, p.message, p.userImages),
    usage: new TurnUsage(p.userId),
    wallClockStartMs: Date.now(),
    functionCalls: [],
    finalText: '',
    turnCount: 0,
  };

  let round = await p.model.generate(s.transcript, genOpts(s, 'initial'));
  s.usage.recordFirst(round.usage);
  if (p.model.provider === 'gemini' && round.emptyBug) {
    round = await retryEmptyBug(s, round);
  }

  const last = await runToolLoop(s, round);
  if (!s.finalText && last.text) s.finalText = last.text;
  await synthesizeIfSilent(s);

  // Delegate ID validation, tag-chip, persist, citations, embedded data, done SSE
  await turnPostProcess({
    model: p.model,
    systemPrompt: p.systemPrompt,
    supabaseUrl: p.supabaseUrl,
    userId: p.userId,
    conversationId: p.conversationId,
    calendarTags: p.calendarTags,
    thinkingLevel: p.thinkingLevel,
    allTools: p.allTools,
    transcript: s.transcript,
    writer,
    finalText: s.finalText,
    functionCalls: s.functionCalls,
    usage: s.usage,
    wallClockStartMs: s.wallClockStartMs,
    turnCount: s.turnCount,
  });
}

/**
 * Handle streaming request with SSE
 */
export function handleStreamingRequest(p: StreamingParams): Response {
  const { stream, writer } = createSSEStream();

  (async () => {
    try {
      await runStreamingTurn(p, writer);
    } catch (error) {
      log(`Error in streaming handler: ${error}`, 'error');
      const rawMessage = error instanceof Error ? error.message : 'Unknown error';
      const classified = classifyProviderError(rawMessage);
      await sendSSE(writer, 'error', {
        error: classified.userMessage,
        errorType: classified.errorType,
        retryAfter: classified.retryAfterSeconds,
      });
    } finally {
      await writer.close();
    }
  })();

  return new Response(stream, {
    headers: {
      ...corsHeaders,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    }
  });
}
