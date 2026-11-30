/**
 * reminderAgentLoop — runs the non-streaming function-calling loop for a
 * reminder fire.
 *
 * Accepts a ChatModel + pre-built tools + conversation history, executes up
 * to 15 turns, and returns { finalText, functionCalls, firstRoundUsage,
 * lastUsageMetadata, roundUsages } so the caller (reminderHandler) can append
 * the result and update the reminder row.
 */

import { log } from '../_shared/supabase.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import type { ChatModel } from './chatModel.ts';
import { TurnUsage } from './turnUsage.ts';
import { forceSynthesis, type ExecutedCall } from './toolLoop.ts';
import { runBufferedToolLoop } from './bufferedToolLoop.ts';

export interface ReminderAgentLoopParams {
  model: ChatModel;
  systemPrompt: string;
  userTurnMessage: string;
  conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  allTools: GeminiFunctionDeclaration[];
  userId: string;
  calendarId: string | undefined;
  conversationId: string;
  projectRef: string;
  supabaseAccessToken: string;
  serviceClient: ReturnType<typeof import('../_shared/supabase.ts').createServiceClient>;
}

export interface ReminderAgentLoopResult {
  finalText: string;
  functionCalls: ExecutedCall[];
  firstRoundUsage: Record<string, unknown> | undefined;
  lastUsageMetadata: Record<string, unknown> | undefined;
  roundUsages: Array<Record<string, unknown>>;
}

const REMINDER_FALLBACK_TEXT =
  'I attempted to follow up on the reminder but ran into a temporary issue composing my response.';

export async function reminderAgentLoop(
  p: ReminderAgentLoopParams,
): Promise<ReminderAgentLoopResult> {
  const { model } = p;
  const usage = new TurnUsage(p.userId);
  const transcript = model.startTranscript(p.conversationHistory, p.userTurnMessage);
  const first = await model.generate(transcript, {
    system: p.systemPrompt, tools: p.allTools, phase: 'initial', maxOutputTokens: 8000,
  });
  usage.recordFirst(first.usage);

  const loop = await runBufferedToolLoop({
    model, transcript, system: p.systemPrompt, tools: p.allTools, first, usage,
    exec: {
      userId: p.userId, calendarId: p.calendarId, conversationId: p.conversationId,
      projectRef: p.projectRef, supabaseAccessToken: p.supabaseAccessToken,
    },
    clientForBatch: () => p.serviceClient,
    logPrefix: '[reminder] ',
    wallClockStartMs: Date.now(),
  });
  let finalText = loop.finalText;

  if (!finalText) {
    log('[reminder] No final text — forcing synthesis with tool_config=NONE', 'warn');
    try {
      const synth = await forceSynthesis(model, transcript, p.systemPrompt, p.allTools);
      usage.record(synth.usage);
      if (synth.text) finalText = synth.text;
    } catch (synthErr) {
      log(`[reminder] Forced synthesis failed: ${synthErr}`, 'error');
    }
    if (!finalText) finalText = REMINDER_FALLBACK_TEXT;
  }

  return {
    finalText,
    functionCalls: loop.functionCalls,
    firstRoundUsage: usage.firstRoundUsage,
    lastUsageMetadata: usage.lastUsageMetadata,
    roundUsages: usage.roundUsages,
  };
}
