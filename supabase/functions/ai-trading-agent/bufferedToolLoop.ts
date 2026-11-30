/**
 * Buffered (non-SSE) function-calling loop shared by the non-streaming chat
 * path and reminder fires: execute the requested tools, append the round,
 * continue until the model answers in text or a guard trips.
 */

import { log, createServiceClient } from '../_shared/supabase.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import type { ChatModel, ChatRound, ChatTranscript } from './chatModel.ts';
import type { TurnUsage } from './turnUsage.ts';
import {
  MAX_TOOL_TURNS,
  batchKeyOf,
  executeToolCalls,
  searchWebCapReached,
  type ExecutedCall,
  type ToolExecContext,
} from './toolLoop.ts';

export interface BufferedLoopParams {
  model: ChatModel;
  transcript: ChatTranscript;
  system: string;
  tools: GeminiFunctionDeclaration[];
  /** Result of the initial round. */
  first: ChatRound;
  usage: TurnUsage;
  /** Tool context minus the Supabase client, which is supplied per batch. */
  exec: Omit<ToolExecContext, 'supabaseClient'>;
  /** Client for each tool batch (non-streaming makes a fresh one per batch). */
  clientForBatch: () => ReturnType<typeof createServiceClient>;
  /** Log prefix, e.g. '[non-streaming] ' or '[reminder] '. */
  logPrefix: string;
  wallClockStartMs: number;
}

export interface BufferedLoopResult {
  finalText: string;
  functionCalls: ExecutedCall[];
  turnCount: number;
}

/** Returns a reason to stop before executing `round`'s calls, or null to proceed. */
function guardStop(
  p: BufferedLoopParams,
  round: ChatRound,
  turnCount: number,
  executed: ExecutedCall[],
  lastBatchKey: string,
): { msg: string; level: 'warn' | 'info' } | null {
  const elapsed = Date.now() - p.wallClockStartMs;
  if (elapsed > p.model.wallClockBudgetMs) {
    return {
      msg: `Wall-clock budget exhausted (${elapsed}ms) after ${turnCount} turns — breaking loop`,
      level: 'warn',
    };
  }
  if (round.calls.length > 0 && batchKeyOf(round.calls) === lastBatchKey) {
    return { msg: 'Repeated function batch detected — breaking loop', level: 'warn' };
  }
  if (round.calls.length > 0 && searchWebCapReached(executed, round.calls)) {
    return { msg: 'search_web rate limit (3/turn) reached — breaking loop', level: 'info' };
  }
  return null;
}

export async function runBufferedToolLoop(p: BufferedLoopParams): Promise<BufferedLoopResult> {
  const functionCalls: ExecutedCall[] = [];
  const executedWriteKeys = new Set<string>();
  let round = p.first;
  let finalText = '';
  let turnCount = 0;
  let lastBatchKey = '';

  while (turnCount < MAX_TOOL_TURNS) {
    turnCount++;
    const stop = guardStop(p, round, turnCount, functionCalls, lastBatchKey);
    if (stop) {
      log(`${p.logPrefix}${stop.msg}`, stop.level);
      break;
    }
    if (round.calls.length === 0) {
      if (round.text) finalText = round.text;
      break;
    }
    lastBatchKey = batchKeyOf(round.calls);

    log(`${p.logPrefix}Executing ${round.calls.length} function(s)`, 'info');
    const ctx = { ...p.exec, supabaseClient: p.clientForBatch() };
    const results = await executeToolCalls(round.calls, ctx, executedWriteKeys, p.logPrefix);
    for (const { call, result } of results) {
      functionCalls.push({ name: call.name, args: call.args, result });
    }
    await p.model.appendToolRound(p.transcript, round, results);

    round = await p.model.generate(p.transcript, {
      system: p.system,
      tools: p.tools,
      phase: 'continuation',
      maxOutputTokens: 8000,
    });
    p.usage.record(round.usage);
  }
  return { finalText, functionCalls, turnCount };
}
