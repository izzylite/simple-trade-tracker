/**
 * Reference-ID validation feedback loop shared by the streaming and
 * non-streaming chat paths.
 *
 * If the final answer cites <trade-ref>/<event-ref>/<note-ref> ids that don't
 * belong to the user, ask the model once to correct them; if they are still
 * invalid (or the wall clock is spent) strip the offending tags instead.
 */

import { log } from '../_shared/supabase.ts';
import type { ThinkingLevel } from '../_shared/llm/config.ts';
import { validateReferenceIds, hasReferenceTags } from './idValidator.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import type { ChatModel, ChatTranscript } from './chatModel.ts';
import type { TurnUsage } from './turnUsage.ts';
import { sendSSE } from './sseHelpers.ts';

const MAX_VALIDATION_RETRIES = 2;

export interface IdCorrectionParams {
  model: ChatModel;
  transcript: ChatTranscript;
  system: string;
  tools: GeminiFunctionDeclaration[];
  text: string;
  userId: string;
  supabaseUrl: string;
  serviceKey: string;
  usage: TurnUsage;
  wallClockStartMs: number;
  /** Streaming path: correction streams to the client, with a notice first. */
  writer?: WritableStreamDefaultWriter;
  thinkingLevel?: ThinkingLevel;
}

type InvalidIds = { trades: string[]; events: string[]; notes: string[] };

/** Remove every ref tag whose id was reported invalid. */
export function stripInvalidRefs(text: string, invalid: InvalidIds): string {
  let out = text;
  const strip = (tag: string, id: string) => {
    out = out.replace(new RegExp(`<${tag}\\s+id="${id}"\\s*/?>(</${tag}>)?`, 'gi'), '');
  };
  for (const id of invalid.trades) strip('trade-ref', id);
  for (const id of invalid.events) strip('event-ref', id);
  for (const id of invalid.notes) strip('note-ref', id);
  return out;
}

/** One correction round. Returns the corrected text, or null if the call failed. */
async function requestCorrection(
  p: IdCorrectionParams,
  current: string,
  correctionPrompt: string,
): Promise<string | null> {
  p.model.appendText(p.transcript, 'assistant', current);
  p.model.appendText(p.transcript, 'user', correctionPrompt);
  if (p.writer) {
    await sendSSE(p.writer, 'text_chunk', { text: '\n\n[Correcting response...]\n\n' });
  }
  try {
    const corr = await p.model.generate(p.transcript, {
      system: p.system,
      tools: p.tools,
      phase: 'continuation',
      maxOutputTokens: 8000,
      writer: p.writer,
      thinkingLevel: p.thinkingLevel,
    });
    p.usage.record(corr.usage);
    return corr.text;
  } catch (error) {
    log(`Correction call failed (${p.model.provider}): ${error}`, 'error');
    return null;
  }
}

/** Validate reference ids in `p.text`; returns the (possibly corrected/stripped) text. */
export async function validateAndCorrectIds(p: IdCorrectionParams): Promise<string> {
  let cleaned = p.text || '';
  let retries = 0;
  while (hasReferenceTags(cleaned) && retries < MAX_VALIDATION_RETRIES) {
    log(`Validating reference IDs (attempt ${retries + 1}/${MAX_VALIDATION_RETRIES})...`, 'info');
    const v = await validateReferenceIds(cleaned, p.supabaseUrl, p.serviceKey, p.userId);
    if (v.isValid) {
      log('ID Validation: All reference IDs are valid', 'info');
      break;
    }
    retries++;
    log(`ID Validation: Found ${v.invalidCount} invalid refs (trades: ` +
      `${v.invalidIds.trades.length}, events: ${v.invalidIds.events.length}, ` +
      `notes: ${v.invalidIds.notes.length})`, 'warn');

    const overBudget = Date.now() - p.wallClockStartMs > p.model.wallClockBudgetMs;
    if (retries >= MAX_VALIDATION_RETRIES || overBudget) {
      log(overBudget
        ? 'Wall-clock budget exhausted during ID validation - stripping invalid refs'
        : 'Max validation retries reached - proceeding with partial response', 'warn');
      cleaned = stripInvalidRefs(cleaned, v.invalidIds);
      break;
    }
    if (v.correctionPrompt) {
      log('Sending correction prompt to AI for ID fix...', 'info');
      const corrected = await requestCorrection(p, cleaned, v.correctionPrompt);
      if (corrected === null) break;
      cleaned = corrected;
      log(`Received corrected response (${corrected.length} chars)`, 'info');
    }
  }
  return cleaned;
}
