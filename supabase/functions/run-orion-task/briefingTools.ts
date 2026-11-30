// Provider-neutral pieces of the market-research briefing flow: the response
// schema, the scrape_url tool declaration, and the plan-and-execute middle
// (cap / drop / run Round-1 tool calls). The Gemini rounds live in gemini.ts,
// the Claude rounds in briefingAnthropic.ts.

import { log } from '../_shared/supabase.ts';
import type { GeminiFunctionDeclaration } from '../_shared/gemini.ts';
import type { ClaudeEffort } from '../_shared/llm/config.ts';

/**
 * Claude effort for every briefing call (Gemini sends no thinking level here).
 * Not 'low' like one-shot extraction: the briefing weighs news vs prices and
 * decides what to scrape.
 */
export const BRIEFING_EFFORT: ClaudeEffort = 'medium';

export const BRIEFING_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    significance: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
    },
    title: { type: 'string' },
    briefing_html: { type: 'string' },
    briefing_plain: { type: 'string' },
  },
  required: ['significance', 'title', 'briefing_html', 'briefing_plain'],
};

// Raised from 3 → 5 when scraping migrated to Tavily Extract: per-call cost
// is negligible against the 10-key pool, and 5 parallel extracts complete
// in normal briefing latency (~1-2s each, all parallel).
export const MAX_SCRAPES_PER_BRIEFING = 5;

// This description is the canonical scrape policy. The system prompt only
// references it ("see scrape_url tool description") to prevent the kind of
// drift that caused the Apr 28 zero-scrape regression — when policy lived
// in two places and the wordings diverged.
export const SCRAPE_TOOL_DECLARATION = {
  name: 'scrape_url',
  description:
    'Fetch the full body text of a news article URL. Snippets give you the headline; ' +
    'the body has the trader\'s-eye details — specific quotes, exact figures, market ' +
    'follow-through.\n' +
    'Call this tool when ANY of:\n' +
    '(a) The snippet describes a major catalyst (central bank decision/speech, head-' +
    'of-state statement, geopolitical shock, surprise data miss/beat) — even if ' +
    'direction is clear from the headline, the body adds context the briefing ' +
    'genuinely needs.\n' +
    '(b) The snippet hints at direction or magnitude but doesn\'t pin it down (e.g. ' +
    '"Fed signals pivot" without dovish/hawkish, "rate cut expected" without bps, ' +
    '"policy shift" without specifics).\n' +
    'Examples:\n' +
    '- "Fed Holds Rates in Split Decision" → SCRAPE (vote split, dot-plot details, ' +
    'Powell language live in body)\n' +
    '- "Trump Sets 48-Hour Iran Deadline" → SCRAPE (timing, demands, response ' +
    'specifics live in body)\n' +
    '- "ECB\'s Lagarde: Inflation persistent but path is clear" → SCRAPE (b — ' +
    'direction unclear from "persistent but clear")\n' +
    '- "DXY edges higher in quiet European session" → SKIP (routine session color, ' +
    'snippet says everything)\n' +
    '- Any headline whose catalyst is already in Previously Reported → SKIP\n' +
    `You may call this in parallel for up to ${MAX_SCRAPES_PER_BRIEFING} URLs in a single turn. ` +
    'Only call for URLs that appear in the "Recent Market News" or "Breaking Content" sections ' +
    'of the user prompt.',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description:
          'The article URL to fetch. Must exactly match a URL from the news list.',
      },
    },
    required: ['url'],
  },
};

// An optional extra tool offered alongside scrape_url in Round 1. The caller
// owns the declaration (what the model sees) and the execute fn (what runs), so
// the briefing flow stays free of market-data / Supabase concerns. `maxCalls`
// caps how many of this tool's calls are honoured per briefing — the bound that
// keeps a model-driven tool from turning the fixed 2-round flow into an open loop.
export interface BriefingExtraTool {
  declaration: GeminiFunctionDeclaration;
  execute: (args: Record<string, unknown>) => Promise<string>;
  maxCalls: number;
}

export interface BriefingWithScrapeResult {
  json: string;
  scrapedUrls: string[];
  scrapedUrlsFailed: string[];
  /** Extra-tool calls the model actually made (for tools-used metadata + audit). */
  extraToolCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

export type Article = { url: string; title: string; text: string };
export type Scraper = (url: string) => Promise<Article | null>;

/** Provider-neutral Round-1 call (Gemini functionCall / Claude tool_use). */
export interface BriefingCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

/** A call that ran. `ok:false` = scrape returned nothing / extra tool failed or timed out. */
export type ExecutedCall<C extends BriefingCall> =
  | { kind: 'scrape'; call: C; article: Article | null; ok: boolean }
  | { kind: 'extra'; call: C; tool: BriefingExtraTool; dataText: string; ok: boolean };

/** A call that was not run (over its per-tool cap, or an unknown tool). */
export interface DroppedCall<C extends BriefingCall> {
  call: C;
  reason: string;
}

type Planned<C extends BriefingCall> =
  | { kind: 'scrape'; call: C }
  | { kind: 'extra'; call: C; tool: BriefingExtraTool };

// Hard ceiling on each extra tool call's wall time. Twelve Data / Yahoo can
// hang (HTTP-200-on-error, no-data quirks); without this a single stuck lookup
// stalls the whole briefing and trips the edge function's ~10s-hang → 502.
// On timeout we feed an error string back so the model omits that number rather
// than waiting or hallucinating it.
const EXTRA_TOOL_TIMEOUT_MS = 8000;

function withTimeout(p: Promise<string>, ms: number, fallback: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([
    p.then((v) => { clearTimeout(timer); return v; },
           (e) => { clearTimeout(timer); throw e; }),
    timeout,
  ]);
}

// Partition the model's calls by tool, capping each per-tool, while preserving
// emission order — Gemini function responses must come back in the order the
// calls were made or its tool-result matching drifts.
function planCalls<C extends BriefingCall>(calls: C[], extraTools: BriefingExtraTool[]) {
  const extraByName = new Map(extraTools.map((t) => [t.declaration.name, t]));
  const perToolCount = new Map<string, number>();
  const planned: Planned<C>[] = [];
  const dropped: DroppedCall<C>[] = [];
  for (const call of calls) {
    const used = perToolCount.get(call.name) ?? 0;
    const isScrape = call.name === 'scrape_url';
    const tool = isScrape ? undefined : extraByName.get(call.name);
    const cap = isScrape ? MAX_SCRAPES_PER_BRIEFING : tool?.maxCalls;
    if (cap === undefined) {
      dropped.push({ call, reason: `Not executed: unknown tool "${call.name}".` });
    } else if (used >= cap) {
      dropped.push({
        call,
        reason: `Not executed: per-briefing limit of ${cap} ${call.name} calls reached.`,
      });
    } else {
      perToolCount.set(call.name, used + 1);
      planned.push(isScrape ? { kind: 'scrape', call } : { kind: 'extra', call, tool: tool! });
    }
  }
  return { planned, dropped };
}

async function runExtra(
  call: BriefingCall,
  tool: BriefingExtraTool,
): Promise<{ dataText: string; ok: boolean }> {
  const timeoutText =
    `${call.name} timed out after ${EXTRA_TOOL_TIMEOUT_MS}ms — omit this data from the briefing.`;
  try {
    const dataText = await withTimeout(tool.execute(call.args), EXTRA_TOOL_TIMEOUT_MS, timeoutText);
    return { dataText, ok: dataText !== timeoutText };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { dataText: `${call.name} failed: ${msg} — omit this data.`, ok: false };
  }
}

async function runPlanned<C extends BriefingCall>(
  p: Planned<C>,
  scraper: Scraper,
): Promise<ExecutedCall<C>> {
  if (p.kind === 'scrape') {
    const scrapeUrl = (p.call.args.url as string) ?? '';
    const article = scrapeUrl ? await scraper(scrapeUrl) : null;
    return { kind: 'scrape', call: p.call, article, ok: article !== null };
  }
  return { kind: 'extra', call: p.call, tool: p.tool, ...(await runExtra(p.call, p.tool)) };
}

/**
 * Decide which Round-1 calls run (per-tool caps; over-cap and unknown calls are
 * dropped), then execute them in parallel. Failures are still reported back so
 * the model knows the call was tried — hiding them invites hallucinated
 * "per the article…" / fabricated price levels for data it never received.
 * `executed` preserves emission order.
 */
export async function planAndExecute<C extends BriefingCall>(
  calls: C[],
  scraper: Scraper,
  extraTools: BriefingExtraTool[],
): Promise<{ executed: ExecutedCall<C>[]; dropped: DroppedCall<C>[] }> {
  const { planned, dropped } = planCalls(calls, extraTools);
  log('Market research: executing tool calls', 'info', {
    requested: calls.length,
    executing: planned.length,
    scrapes: planned.filter((p) => p.kind === 'scrape').length,
    extra: planned.filter((p) => p.kind === 'extra').length,
  });
  const executed = await Promise.all(planned.map((p) => runPlanned(p, scraper)));
  return { executed, dropped };
}

/** Scrape / extra-tool attribution for the result metadata (+ failed-scrape warning). */
export function summarizeExecuted<C extends BriefingCall>(
  executed: ExecutedCall<C>[],
): Omit<BriefingWithScrapeResult, 'json'> {
  const scrapedUrls: string[] = [];
  const scrapedUrlsFailed: string[] = [];
  const extraToolCalls: BriefingWithScrapeResult['extraToolCalls'] = [];
  for (const e of executed) {
    if (e.kind === 'extra') extraToolCalls.push({ name: e.call.name, args: e.call.args });
    else if (e.article) scrapedUrls.push(e.article.url);
    else scrapedUrlsFailed.push((e.call.args.url as string) ?? '(missing)');
  }
  // Silently dropping failures hides quality degradation: a briefing generated
  // after 3/3 scrapes failed is materially worse than 3/3 succeeded.
  if (scrapedUrlsFailed.length > 0) {
    log('Market research: scrape failures', 'warn', {
      failed: scrapedUrlsFailed.length,
      succeeded: scrapedUrls.length,
      urls: scrapedUrlsFailed,
    });
  }
  return { scrapedUrls, scrapedUrlsFailed, extraToolCalls };
}
