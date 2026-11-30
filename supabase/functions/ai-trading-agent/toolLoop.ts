/**
 * Provider-neutral building blocks for the agent tool loops (streaming,
 * non-streaming, reminder): tool dispatch with within-turn write dedup, loop
 * guards, and the forced-synthesis round.
 */

import { log, createServiceClient } from '../_shared/supabase.ts';
import { ORION_SQL_TOOL_NAMES, executeOrionSqlTool } from '../_shared/orionSql.ts';
import { dispatchWebhookTool, isWebhookTool } from '../_shared/customTools/runtime.ts';
import { CUSTOM_TOOL_NAMES, executeCustomTool } from './tools.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import { getWriteDedupeKey, DEDUP_SKIP_RESULT } from './functionCallHelpers.ts';
import type {
  ChatCall,
  ChatModel,
  ChatRound,
  ChatTranscript,
  ToolRoundResult,
} from './chatModel.ts';

export const MAX_TOOL_TURNS = 15;
export const SEARCH_WEB_CAP = 3;
export const SYNTHESIS_PROMPT =
  'Please now summarise everything you found and give your final answer. ' +
  'Do not call any more tools.';

/** A tool call executed this turn (feeds citations, audit, metadata). */
export type ExecutedCall = { name: string; args: unknown; result: string };

export interface ToolExecContext {
  userId: string;
  calendarId: string | undefined;
  conversationId: string | undefined;
  supabaseClient: ReturnType<typeof createServiceClient>;
}

async function dispatchToolCall(call: ChatCall, ctx: ToolExecContext): Promise<string> {
  if (CUSTOM_TOOL_NAMES.has(call.name)) {
    return await executeCustomTool(call.name, call.args, {
      userId: ctx.userId, calendarId: ctx.calendarId, conversationId: ctx.conversationId,
    }, ctx.supabaseClient);
  }
  if (isWebhookTool(call.name)) {
    return await dispatchWebhookTool({
      userId: ctx.userId, registeredName: call.name, args: call.args,
      conversationId: ctx.conversationId ?? null,
    });
  }
  if (ORION_SQL_TOOL_NAMES.has(call.name)) {
    return await executeOrionSqlTool(call.name, call.args, ctx.userId, ctx.supabaseClient);
  }
  return `Error: tool ${call.name} is not available.`;
}

/**
 * Execute a batch of tool calls in parallel. Repeated write calls (same
 * name + args) within the turn are skipped with DEDUP_SKIP_RESULT; thrown
 * errors become an `Error: ...` result with ok=false. Order matches `calls`.
 */
export function executeToolCalls(
  calls: ChatCall[],
  ctx: ToolExecContext,
  executedWriteKeys: Set<string>,
  logPrefix: string,
): Promise<ToolRoundResult[]> {
  return Promise.all(calls.map(async (call) => {
    try {
      const dedupeKey = getWriteDedupeKey(call.name, call.args);
      if (dedupeKey && executedWriteKeys.has(dedupeKey)) {
        log(`${logPrefix}Dedup: skipping duplicate write ${call.name}`, 'warn');
        return { call, result: DEDUP_SKIP_RESULT, ok: true };
      }
      if (dedupeKey) executedWriteKeys.add(dedupeKey);
      return { call, result: await dispatchToolCall(call, ctx), ok: true };
    } catch (error) {
      log(`${logPrefix}Error executing ${call.name}: ${error}`, 'error');
      return { call, result: `Error: ${error}`, ok: false };
    }
  }));
}

/** Order-insensitive key of a call batch (repeated-batch loop guard). */
export function batchKeyOf(calls: ChatCall[]): string {
  return calls.map((c) => `${c.name}:${JSON.stringify(c.args)}`).sort().join('|');
}

/** True when search_web already ran SEARCH_WEB_CAP times and is requested again. */
export function searchWebCapReached(executed: ExecutedCall[], calls: ChatCall[]): boolean {
  const searchWebExecuted = executed.filter((fc) => fc.name === 'search_web').length;
  return searchWebExecuted >= SEARCH_WEB_CAP && calls.some((c) => c.name === 'search_web');
}

/**
 * Forced synthesis: one tool-less round (mode NONE, thinking low) on a fork of
 * the transcript, so the synthesis nudge never leaks into ID-correction calls.
 */
export function forceSynthesis(
  model: ChatModel,
  transcript: ChatTranscript,
  system: string,
  tools: GeminiFunctionDeclaration[],
): Promise<ChatRound> {
  const forked = model.fork(transcript);
  model.appendText(forked, 'user', SYNTHESIS_PROMPT);
  return model.generate(forked, {
    system,
    tools,
    phase: 'continuation',
    mode: 'NONE',
    thinkingLevel: 'low',
    maxOutputTokens: 8192,
  });
}
