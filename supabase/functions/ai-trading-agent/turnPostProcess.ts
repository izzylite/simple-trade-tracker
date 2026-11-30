/**
 * turnPostProcess — post-loop processing shared by the streaming chat handler.
 *
 * After the function-calling loop produces `finalText`:
 *   1. ID validation feedback loop (streaming variant — can call the model for
 *      corrections, streaming results to the writer)
 *   2. Calendar tag-chip injection
 *   3. HTML formatting + citation extraction
 *   4. Embedded data fetch + SSE emit
 *   5. Assistant-message persist (via EdgeRuntime.waitUntil)
 *   6. `done` SSE event
 */

import { log, createServiceClient } from '../_shared/supabase.ts';
import { activeModel } from '../_shared/llm/config.ts';
import { formatResponseWithHtmlAndCitations } from './formatters.ts';
import type { ToolCall } from './types.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import { fetchEmbeddedData, type EmbeddedData } from './embedDataFetcher.ts';
import {
  appendAssistantMessage,
  buildGate,
  type ConversationGate,
} from './conversationStore.ts';
import { maybeUpdateEmbedding } from './tools/recall-conversations.ts';
import { rehostChartUrlsInText } from './imageRehost.ts';
import type { ThinkingLevel } from './agentConfig.ts';
import { logTurnAudit } from './billing.ts';
import { scrubWebhookResults } from './requestHelpers.ts';
import { sendSSE } from './sseHelpers.ts';
import type { ChatModel, ChatTranscript } from './chatModel.ts';
import type { TurnUsage } from './turnUsage.ts';
import type { ExecutedCall } from './toolLoop.ts';
import { validateAndCorrectIds } from './idCorrection.ts';

export interface TurnPostProcessParams {
  model: ChatModel;
  systemPrompt: string;
  supabaseUrl: string;
  userId: string;
  conversationId: string | undefined;
  calendarTags: string[] | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  allTools: GeminiFunctionDeclaration[];
  transcript: ChatTranscript;
  writer: WritableStreamDefaultWriter;
  finalText: string;
  functionCalls: ExecutedCall[];
  usage: TurnUsage;
  wallClockStartMs: number;
  turnCount: number;
}

/** Wrap every calendar tag name (outside existing tags/chips) in <tag-chip>. */
function injectTagChips(text: string, calendarTags: string[]): string {
  const sortedTags = [...calendarTags].sort((a, b) => b.length - a.length);
  const escapedTags = sortedTags.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const injectPattern = new RegExp(
    `(<tag-chip>[\\s\\S]*?<\\/tag-chip>|<[^>]+>)|(${escapedTags.join('|')})`,
    'g'
  );
  const out = text.replace(
    injectPattern,
    (_match, htmlPart, tagName) =>
      htmlPart !== undefined ? _match : `<tag-chip>${tagName}</tag-chip>`
  );
  log(`Tag-chip injection complete for ${sortedTags.length} calendar tags`, 'info');
  return out;
}

async function emitEmbeddedData(p: TurnPostProcessParams, text: string, serviceKey: string) {
  const embeddedData: EmbeddedData = await fetchEmbeddedData(
    text, p.supabaseUrl, serviceKey, p.userId
  );
  const nonEmpty = (m: Map<string, unknown>) =>
    m.size > 0 ? Object.fromEntries(m) : undefined;
  const embeddedTrades = nonEmpty(embeddedData.trades);
  const embeddedEvents = nonEmpty(embeddedData.events);
  const embeddedNotes = nonEmpty(embeddedData.notes);
  if (embeddedTrades || embeddedEvents || embeddedNotes) {
    await sendSSE(p.writer, 'embedded_data', { embeddedTrades, embeddedEvents, embeddedNotes });
  }
}

/** Persist the assistant reply in the background (survives the response). */
async function persistReply(
  p: TurnPostProcessParams,
  conversationId: string,
  content: string,
  messageHtml: string | undefined,
  citations: unknown[] | undefined,
  nextTurnEstimate: number,
): Promise<void> {
  const assistantRecord = {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    timestamp: new Date().toISOString(),
    status: 'received',
    messageHtml: messageHtml ?? undefined,
    citations: citations ?? undefined,
    toolCalls: p.functionCalls && p.functionCalls.length > 0
      ? p.functionCalls.map(fc => ({ name: fc.name, label: fc.name }))
      : undefined,
  };
  const persistTask = (async () => {
    const persistClient = createServiceClient();
    const rehostCtx = { userId: p.userId, conversationId, messageId: assistantRecord.id };
    const [rehostedContent, rehostedHtml] = await Promise.all([
      rehostChartUrlsInText(persistClient, rehostCtx, assistantRecord.content),
      rehostChartUrlsInText(persistClient, rehostCtx, assistantRecord.messageHtml),
    ]);
    const assistantPersist = await appendAssistantMessage(persistClient, {
      conversationId,
      userId: p.userId,
      assistantMessage: {
        ...assistantRecord,
        content: rehostedContent,
        messageHtml: rehostedHtml || undefined,
      },
      promptTokenCount: nextTurnEstimate > 0 ? nextTurnEstimate : undefined,
    });
    if (!assistantPersist.ok && !assistantPersist.deleted) {
      log('Assistant message persist failed (streaming)', 'error', {
        conversationId,
        error: assistantPersist.error,
      });
    }
    if (assistantPersist.ok && !assistantPersist.deleted) {
      await maybeUpdateEmbedding(persistClient, conversationId, p.userId);
    }
  })();
  const er = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } })
    .EdgeRuntime;
  if (er?.waitUntil) {
    er.waitUntil(persistTask);
  } else {
    await persistTask;
  }
}

async function emitDone(
  p: TurnPostProcessParams,
  text: string,
  messageHtml: string | undefined,
  nextTurnEstimate: number,
): Promise<void> {
  const gateForDone: ConversationGate | undefined = p.conversationId
    ? buildGate(nextTurnEstimate)
    : undefined;
  await sendSSE(p.writer, 'done', {
    success: !!text,
    messageHtml,
    gate: gateForDone,
    metadata: {
      functionCalls: scrubWebhookResults(p.functionCalls),
      model: activeModel(),
      timestamp: new Date().toISOString(),
      turnCount: p.turnCount,
    }
  });
}

export async function turnPostProcess(p: TurnPostProcessParams): Promise<void> {
  // ---- ID Validation Feedback Loop ----
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  let cleanedFinalText = p.finalText || '';
  if (serviceKey) {
    cleanedFinalText = await validateAndCorrectIds({
      model: p.model, transcript: p.transcript, system: p.systemPrompt, tools: p.allTools,
      text: cleanedFinalText, userId: p.userId, supabaseUrl: p.supabaseUrl, serviceKey,
      usage: p.usage, wallClockStartMs: p.wallClockStartMs,
      writer: p.writer, thinkingLevel: p.thinkingLevel,
    });
  }

  // ---- Calendar tag-chip injection ----
  if (p.calendarTags && p.calendarTags.length > 0) {
    cleanedFinalText = injectTagChips(cleanedFinalText, p.calendarTags);
  }

  // ---- Format response with HTML and citations ----
  const { messageHtml, citations } = formatResponseWithHtmlAndCitations(
    cleanedFinalText,
    p.functionCalls as ToolCall[]
  );
  if (citations.length > 0) {
    await sendSSE(p.writer, 'citation', { citations });
  }

  // ---- Fetch embedded data ----
  if (serviceKey) await emitEmbeddedData(p, cleanedFinalText, serviceKey);

  // ---- Persist the assistant reply at turn end ----
  let nextTurnEstimate = 0;
  if (p.conversationId) {
    nextTurnEstimate = p.usage.nextTurnEstimate();
    await persistReply(
      p, p.conversationId, cleanedFinalText, messageHtml, citations, nextTurnEstimate,
    );
  }

  // ---- Per-turn token-cost audit ----
  logTurnAudit(
    p.conversationId, p.functionCalls, p.usage.firstRoundUsage, p.usage.lastUsageMetadata,
    p.usage.roundUsages,
  );

  // ---- Send done event ----
  await emitDone(p, cleanedFinalText, messageHtml, nextTurnEstimate);
}
