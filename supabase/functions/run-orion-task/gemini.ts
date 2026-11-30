import { log } from '../_shared/supabase.ts';
import { callGemini } from '../_shared/gemini.ts';
import { getLlmProvider } from '../_shared/llm/config.ts';
import { generateStructuredJson } from '../_shared/llm/structured.ts';
import { generateBriefingAnthropic } from './briefingAnthropic.ts';
import {
  BRIEFING_EFFORT,
  BRIEFING_RESPONSE_SCHEMA,
  type BriefingExtraTool,
  type BriefingWithScrapeResult,
  type ExecutedCall,
  planAndExecute,
  SCRAPE_TOOL_DECLARATION,
  type Scraper,
  summarizeExecuted,
} from './briefingTools.ts';
import type { GeminiFunctionCall } from '../_shared/gemini.ts';

export type { BriefingExtraTool, BriefingWithScrapeResult } from './briefingTools.ts';

/** Schema-only briefing generation (no tools), on the active provider. */
export async function generateContent(
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  const { text } = await generateStructuredJson({
    system: systemPrompt,
    prompt: userPrompt,
    schema: BRIEFING_RESPONSE_SCHEMA,
    effort: BRIEFING_EFFORT,
  });
  return text;
}

// ============================================================
// Tool-using briefing generator
// ============================================================
//
// Tools: `scrape_url` plus optional caller-supplied extras. Single round:
// the model either answers directly (no tool calls) or calls tools in
// parallel. After results come back, it produces the final JSON briefing
// under the same schema as `generateContent`.
//
// Why a purpose-built loop instead of a generic one: market-research has
// exactly one optional tool, and the flow maps cleanly to parallel
// function-calling — no multi-round reasoning, no tool orchestration. A
// generic loop would add abstraction without buying anything.

/**
 * Run the briefing flow with scrape_url — and optionally extra model-driven
 * tools — available in a single Round-1 batch.
 *
 * `scraper` and each `extraTools[].execute` are injected by the caller so this
 * file stays free of Supabase client and cache concerns. The flow stays a fixed
 * two rounds (decide-and-fetch, then write): every tool call emitted in Round 1
 * runs in parallel, results feed back, Round 2 produces the JSON under schema
 * with tools forced off. Per-tool call caps bound cost and latency; over-cap or
 * unknown calls are dropped (see briefingTools.planAndExecute).
 *
 * Dispatches on ORION_LLM_PROVIDER: anthropic → briefingAnthropic.ts.
 */
export async function generateBriefingWithScrape(
  systemPrompt: string,
  userPrompt: string,
  scraper: Scraper,
  extraTools: BriefingExtraTool[] = []
): Promise<BriefingWithScrapeResult> {
  if (getLlmProvider() === 'anthropic') {
    return await generateBriefingAnthropic(systemPrompt, userPrompt, scraper, extraTools);
  }
  return await generateBriefingGemini(systemPrompt, userPrompt, scraper, extraTools);
}

// Gemini functionResponse parts, in the order the calls were made. Dropped
// calls get no response part (unchanged Gemini behaviour).
function functionResponseParts(executed: ExecutedCall<GeminiFunctionCall>[]) {
  return executed.map((e) => ({
    functionResponse: {
      name: e.call.name,
      response: e.kind === 'scrape'
        ? (e.article
            ? { url: e.article.url, title: e.article.title, text: e.article.text }
            : {
                url: (e.call.args.url as string) ?? '',
                error: 'Scrape failed or returned no content.',
              })
        : { result: e.dataText },
    },
  }));
}

async function generateBriefingGemini(
  systemPrompt: string,
  userPrompt: string,
  scraper: Scraper,
  extraTools: BriefingExtraTool[]
): Promise<BriefingWithScrapeResult> {
  const toolDeclarations = [
    SCRAPE_TOOL_DECLARATION,
    ...extraTools.map((t) => t.declaration),
  ];

  // ---- Round 1: allow tool calls, no response schema yet ----
  // (responseSchema + function_calling are mutually exclusive per Gemini API
  //  — asking for structured JSON while also offering tools 400s.)
  const round1 = await callGemini({
    systemInstruction: systemPrompt,
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    tools: toolDeclarations,
    toolMode: 'AUTO',
  });

  // No tool calls — Gemini answered directly. But round 1 had no response
  // schema, so re-run as a straight JSON generation to get the final briefing
  // shape. Happens when the news/price snapshot is enough to decide alone.
  if (round1.functionCalls.length === 0) {
    log('Market research: no tool calls, going straight to briefing', 'info');
    const json = await generateContent(systemPrompt, userPrompt);
    return { json, scrapedUrls: [], scrapedUrlsFailed: [], extraToolCalls: [] };
  }

  const { executed } = await planAndExecute(round1.functionCalls, scraper, extraTools);

  // ---- Round 2: feed tool results back, enforce JSON schema ----
  // Echo the raw round-1 parts verbatim so Gemini 3.x thoughtSignature
  // (if present) round-trips. Then append a user turn with functionResponse
  // parts in the same order as the calls were made.
  const round2 = await callGemini({
    systemInstruction: systemPrompt,
    contents: [
      { role: 'user', parts: [{ text: userPrompt }] },
      { role: 'model', parts: round1.rawParts },
      { role: 'user', parts: functionResponseParts(executed) },
    ],
    // Keep tools declared so Gemini's model state stays consistent, but force
    // a text response — no more tool calls after the fetch round.
    tools: toolDeclarations,
    toolMode: 'NONE',
    responseSchema: BRIEFING_RESPONSE_SCHEMA,
  });

  return { json: round2.text, ...summarizeExecuted(executed) };
}
