/**
 * handleNonStreamingRequest — JSON (non-SSE) chat turn handler.
 *
 * Runs the same function-calling loop as the streaming path but returns a
 * single JSON response once the loop completes. Includes ID validation,
 * embedded-data fetch, security isolation check, and background persist.
 *
 * Note: images are not supported on this path — use streaming mode for
 * image analysis.
 */

import { log, createServiceClient, corsHeaders } from '../_shared/supabase.ts';
import { activeModel } from '../_shared/llm/config.ts';
import { formatResponseWithHtmlAndCitations } from './formatters.ts';
import type { ToolCall } from './types.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import { fetchEmbeddedData, type EmbeddedData } from './embedDataFetcher.ts';
import { appendAssistantMessage, buildGate } from './conversationStore.ts';
import { maybeUpdateEmbedding } from './tools/recall-conversations.ts';
import { rehostChartUrlsInText } from './imageRehost.ts';
import { logTurnAudit } from './billing.ts';
import { scrubWebhookResults, validateUserDataIsolation } from './requestHelpers.ts';
import type { ChatModel, ChatTranscript } from './chatModel.ts';
import { TurnUsage } from './turnUsage.ts';
import { forceSynthesis, type ExecutedCall } from './toolLoop.ts';
import { runBufferedToolLoop } from './bufferedToolLoop.ts';
import { validateAndCorrectIds } from './idCorrection.ts';

export interface NonStreamingParams {
  model: ChatModel;
  systemPrompt: string;
  messageWithReminder: string;
  priorHistory: Array<{ role: string; content: string }>;
  allTools: GeminiFunctionDeclaration[];
  userId: string;
  calendarId: string | undefined;
  conversationId: string;
  supabaseUrl: string;
  projectRef: string;
  supabaseAccessToken: string;
  serviceClientForPersistence: ReturnType<typeof createServiceClient>;
}

const SYNTHESIS_FALLBACK_TEXT =
  'I gathered some data but ran into a temporary issue composing my response. Please try again.';

const jsonHeaders = { ...corsHeaders, 'Content-Type': 'application/json' };

/** Tool loop + forced synthesis. Returns the final text and executed calls. */
async function runLoop(
  p: NonStreamingParams,
  transcript: ChatTranscript,
  usage: TurnUsage,
): Promise<{ finalText: string; functionCalls: ExecutedCall[]; wallClockStartMs: number }> {
  const { model } = p;
  const first = await model.generate(transcript, {
    system: p.systemPrompt, tools: p.allTools, phase: 'initial', maxOutputTokens: 8000,
  });
  usage.recordFirst(first.usage);

  const wallClockStartMs = Date.now();
  const loop = await runBufferedToolLoop({
    model, transcript, system: p.systemPrompt, tools: p.allTools, first, usage,
    exec: {
      userId: p.userId, calendarId: p.calendarId, conversationId: p.conversationId,
      projectRef: p.projectRef, supabaseAccessToken: p.supabaseAccessToken,
    },
    clientForBatch: () => createServiceClient(),
    logPrefix: '[non-streaming] ',
    wallClockStartMs,
  });
  log(`Completed in ${loop.turnCount} turns with ${loop.functionCalls.length} function calls`,
    'info');

  let finalText = loop.finalText;
  if (!finalText) {
    log('No final text generated — forcing synthesis with tool_config=NONE', 'warn');
    try {
      const synth = await forceSynthesis(model, transcript, p.systemPrompt, p.allTools);
      usage.record(synth.usage);
      if (synth.text) {
        finalText = synth.text;
        log(`Forced synthesis succeeded (${finalText.length} chars)`, 'info');
      }
    } catch (synthErr) {
      log(`Forced synthesis failed: ${synthErr}`, 'error');
    }
    if (!finalText) finalText = SYNTHESIS_FALLBACK_TEXT;
  }
  return { finalText, functionCalls: loop.functionCalls, wallClockStartMs };
}

/** Persist the assistant reply in the background (survives the response). */
async function persistReply(
  p: NonStreamingParams,
  content: string,
  functionCalls: ExecutedCall[],
  nextTurnEstimate: number,
): Promise<void> {
  const assistantRecord = {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    timestamp: new Date().toISOString(),
    status: 'received',
    toolCalls: functionCalls.map(fc => ({ name: fc.name, label: fc.name })),
  };
  const client = p.serviceClientForPersistence;
  const persistTask = (async () => {
    const rehostCtx = {
      userId: p.userId, conversationId: p.conversationId, messageId: assistantRecord.id,
    };
    const rehostedContent = await rehostChartUrlsInText(client, rehostCtx, content);
    const assistantPersist = await appendAssistantMessage(client, {
      conversationId: p.conversationId,
      userId: p.userId,
      assistantMessage: { ...assistantRecord, content: rehostedContent },
      promptTokenCount: nextTurnEstimate > 0 ? nextTurnEstimate : undefined,
    });
    if (!assistantPersist.ok && !assistantPersist.deleted) {
      log('Assistant message persist failed (non-streaming)', 'error', {
        conversationId: p.conversationId, error: assistantPersist.error,
      });
    }
    if (assistantPersist.ok && !assistantPersist.deleted) {
      await maybeUpdateEmbedding(client, p.conversationId, p.userId);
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

async function fetchEmbedded(text: string, p: NonStreamingParams, serviceKey: string) {
  log('Fetching embedded data for inline references', 'info');
  const embeddedData: EmbeddedData = await fetchEmbeddedData(
    text, p.supabaseUrl, serviceKey, p.userId
  );
  log(`Fetched ${embeddedData.trades.size} embedded trades, ${embeddedData.events.size} ` +
    `events, ${embeddedData.notes.size} notes`, 'info');
  const nonEmpty = (m: Map<string, unknown>) =>
    m.size > 0 ? Object.fromEntries(m) : undefined;
  return {
    embeddedTrades: nonEmpty(embeddedData.trades),
    embeddedEvents: nonEmpty(embeddedData.events),
    embeddedNotes: nonEmpty(embeddedData.notes),
  };
}

function isolationFailureResponse(): Response {
  return new Response(
    JSON.stringify({
      success: false,
      message: 'Security validation failed',
      metadata: { functionCalls: [], model: activeModel(), timestamp: new Date().toISOString() },
      error: 'Data leak detected',
    }),
    { status: 403, headers: jsonHeaders }
  );
}

export async function handleNonStreamingRequest(p: NonStreamingParams): Promise<Response> {
  const usage = new TurnUsage(p.userId);
  const transcript = p.model.startTranscript(p.priorHistory, p.messageWithReminder);
  const { finalText, functionCalls, wallClockStartMs } = await runLoop(p, transcript, usage);
  const initialUsage = usage.firstRoundUsage;

  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not configured');

  const cleanedFinalText = await validateAndCorrectIds({
    model: p.model, transcript, system: p.systemPrompt, tools: p.allTools,
    text: finalText, userId: p.userId, supabaseUrl: p.supabaseUrl, serviceKey,
    usage, wallClockStartMs,
  });

  const { messageHtml, citations } = formatResponseWithHtmlAndCitations(
    cleanedFinalText, functionCalls as ToolCall[]
  );
  const embedded = await fetchEmbedded(cleanedFinalText, p, serviceKey);
  const nextTurnEstimate = usage.nextTurnEstimate();
  const gate = p.conversationId ? buildGate(nextTurnEstimate) : undefined;

  const formattedResponse = {
    success: !!cleanedFinalText,
    message: cleanedFinalText,
    messageHtml,
    gate,
    citations,
    ...embedded,
    metadata: {
      functionCalls: scrubWebhookResults(functionCalls),
      model: activeModel(),
      timestamp: new Date().toISOString(),
      usage: initialUsage,
    }
  };

  // Security validation
  const isolationCheck = validateUserDataIsolation(formattedResponse, p.userId);
  if (!isolationCheck.valid) {
    log(`Security violation: ${isolationCheck.reason}`, 'error');
    return isolationFailureResponse();
  }
  log('Response validated - security check passed', 'info');

  logTurnAudit(
    p.conversationId, functionCalls, usage.firstRoundUsage, usage.lastUsageMetadata,
    usage.roundUsages,
  );
  await persistReply(p, cleanedFinalText, functionCalls, nextTurnEstimate);

  return new Response(JSON.stringify(formattedResponse), { status: 200, headers: jsonHeaders });
}
