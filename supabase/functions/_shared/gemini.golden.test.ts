// Run with (cwd supabase/functions): deno test --no-lock --no-check --allow-env --allow-read _shared/gemini.golden.test.ts
// Regenerate: UPDATE_GOLDEN=1 deno test --no-lock --no-check --allow-env --allow-read --allow-write _shared/gemini.golden.test.ts
// (--no-lock: root deno.lock pins a stale esm.sh auth-js hash; --no-check: pre-existing
// supabase-js type errors in _shared/prices.ts, serperScrape.ts, supabase.ts, quote.ts.)
/**
 * Characterization (golden) tests for `_shared/gemini.ts callGemini` — the
 * non-streaming Gemini caller behind every batch / one-shot Orion path.
 *
 * Pins the EXACT outgoing request (URL, method, headers with the key value
 * replaced by a placeholder, JSON body byte-for-byte). The provider refactor
 * (.planning/architecture/orion-claude-provider.md, Phase 4) routes these
 * callers through `generateStructuredJson`; with provider=gemini every
 * request here must stay identical.
 *
 * Callers are driven END-TO-END through their real entry points wherever the
 * module allows it, so the goldens capture the callers' real prompts/schemas
 * (not copies that could drift):
 *   - run-orion-task/gemini.ts     generateContent + generateBriefingWithScrape
 *   - custom-tools-register        handleDraftSchema + handleAudit
 *   - suggest-tag-definition       Deno.serve handler (captured via a stub)
 * plus direct param-permutation cases for callGemini's body builder.
 *
 * globalThis.fetch is stubbed — no network at test time.
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

const ENV_KEY = 'golden-env-google-key';
function setEnv() {
  Deno.env.set('GOOGLE_API_KEY', ENV_KEY);
  Deno.env.set('GEMINI_MODEL', 'gemini-golden-model');
  Deno.env.set('SUPABASE_URL', 'https://golden-project.supabase.co');
  Deno.env.set('SUPABASE_ANON_KEY', 'golden-anon-key');
}
setEnv();

const { callGemini } = await import('./gemini.ts');
const { generateContent, generateBriefingWithScrape } = await import('../run-orion-task/gemini.ts');
const { handleDraftSchema } = await import('../custom-tools-register/draft.ts');
const { handleAudit } = await import('../custom-tools-register/audit.ts');

// ---------------------------------------------------------------------------
// Golden harness
// ---------------------------------------------------------------------------
const UPDATE = Deno.env.get('UPDATE_GOLDEN') === '1';
const GOLDEN_DIR = new URL('./__golden__/', import.meta.url);
const GEMINI_PREFIX = 'https://generativelanguage.googleapis.com/';

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
}

function captureHeaders(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  const entries = h instanceof Headers
    ? [...h.entries()]
    : Array.isArray(h) ? h : Object.entries(h);
  for (const [k, v] of entries) {
    out[k] = k.toLowerCase() === 'x-goog-api-key' && v === ENV_KEY ? '<GOOGLE_API_KEY env>' : v;
  }
  return out;
}

async function assertGolden(name: string, actual: Record<string, unknown>) {
  const file = new URL(`${name}.json`, GOLDEN_DIR);
  const serializable = JSON.parse(JSON.stringify(actual, (k, v) => k === 'rawBody' ? undefined : v));
  if (UPDATE) {
    await Deno.mkdir(GOLDEN_DIR, { recursive: true });
    await Deno.writeTextFile(file, JSON.stringify(serializable, null, 2) + '\n');
    return;
  }
  let golden: Record<string, unknown>;
  try {
    golden = JSON.parse(await Deno.readTextFile(file));
  } catch (e) {
    throw new Error(`Golden ${name}.json missing/unreadable (run with UPDATE_GOLDEN=1): ${e}`);
  }
  assertEquals(serializable, golden, `golden mismatch: ${name}`);
  // Byte-for-byte: key ORDER matters (implicit-cache prefix), assertEquals ignores it.
  const reqs = (actual.requests ?? []) as CapturedRequest[];
  const goldenReqs = (golden.requests ?? []) as Array<{ body: unknown }>;
  reqs.forEach((r, i) => {
    assertEquals(r.rawBody, JSON.stringify(goldenReqs[i].body), `${name}: request[${i}] body bytes differ`);
  });
}

type Responder = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

async function withFetch<T>(
  responder: Responder,
  fn: (requests: CapturedRequest[], other: Array<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  setEnv();
  const original = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  const other: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(GEMINI_PREFIX)) {
      const rawBody = String(init?.body ?? '');
      requests.push({
        url,
        method: init?.method ?? 'GET',
        headers: captureHeaders(init?.headers),
        body: JSON.parse(rawBody),
        rawBody,
      });
    } else {
      other.push({ url, method: input instanceof Request ? input.method : init?.method ?? 'GET' });
    }
    return await responder(url, init);
  }) as typeof fetch;
  try {
    return await fn(requests, other);
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
}

function textCandidate(text: string) {
  return {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 50, totalTokenCount: 550 },
  };
}

/** Serves queued Gemini responses in order; non-Gemini URLs go to `other`. */
function queue(geminiResponses: unknown[], other?: Responder): Responder {
  let i = 0;
  return (url, init) => {
    if (!url.startsWith(GEMINI_PREFIX)) {
      if (other) return other(url, init);
      throw new Error(`unexpected fetch ${url}`);
    }
    const next = geminiResponses[i++];
    if (next === undefined) throw new Error(`unexpected extra Gemini fetch #${i}`);
    return jsonResponse(next);
  };
}

const BRIEFING_JSON = JSON.stringify({
  significance: 'medium',
  title: 'EURUSD steady ahead of ECB',
  briefing_html: '<p>Quiet.</p>',
  briefing_plain: 'Quiet.',
});

// ---------------------------------------------------------------------------
// Direct callGemini param permutations (body builder)
// ---------------------------------------------------------------------------
const TOOL_DECL = {
  name: 'get_quote',
  description: 'Latest price for a symbol.',
  parameters: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] },
};
const USER_CONTENTS = [{ role: 'user' as const, parts: [{ text: 'Price of EURUSD?' }] }];

Deno.test('golden: callGemini — minimal params (all defaults)', async () => {
  await withFetch(queue([textCandidate('hi')]), async (requests) => {
    await callGemini({ contents: USER_CONTENTS });
    await assertGolden('callGemini_minimal_defaults', { requests });
  });
});

Deno.test('golden: callGemini — every param set (ANY mode, temp, model, thinking)', async () => {
  await withFetch(queue([textCandidate('hi')]), async (requests) => {
    await callGemini({
      systemInstruction: 'System.',
      contents: USER_CONTENTS,
      tools: [TOOL_DECL],
      toolMode: 'ANY',
      temperature: 0.2,
      maxOutputTokens: 1000,
      thinkingLevel: 'minimal',
      model: 'gemini-override-model',
    });
    await assertGolden('callGemini_all_params', { requests });
  });
});

Deno.test('golden: callGemini — tools + responseSchema + NONE, empty tools omitted', async () => {
  await withFetch(queue([textCandidate('{}'), textCandidate('{}')]), async (requests) => {
    await callGemini({
      systemInstruction: 'System.',
      contents: USER_CONTENTS,
      tools: [TOOL_DECL],
      toolMode: 'NONE',
      responseSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
    });
    await callGemini({ systemInstruction: 'System.', contents: USER_CONTENTS, tools: [], thinkingLevel: 'high' });
    await assertGolden('callGemini_schema_none_and_empty_tools', { requests });
  });
});

// ---------------------------------------------------------------------------
// run-orion-task/gemini.ts (market_research briefing)
// ---------------------------------------------------------------------------
const BRIEF_SYSTEM = 'You write hourly market briefings for a trader.';
const BRIEF_USER = 'Recent Market News:\n- https://news.example.com/ecb — ECB holds rates\n' +
  '- https://news.example.com/fed — Fed signals pivot';

Deno.test('golden: run-orion-task generateContent (schema-only)', async () => {
  await withFetch(queue([textCandidate(BRIEFING_JSON)]), async (requests) => {
    await generateContent(BRIEF_SYSTEM, BRIEF_USER);
    await assertGolden('runOrionTask_generateContent', { requests });
  });
});

Deno.test('golden: run-orion-task generateBriefingWithScrape — no tool calls → generateContent', async () => {
  await withFetch(queue([textCandidate('no tools needed'), textCandidate(BRIEFING_JSON)]), async (requests) => {
    await generateBriefingWithScrape(BRIEF_SYSTEM, BRIEF_USER, () => Promise.resolve(null));
    await assertGolden('runOrionTask_briefing_no_tools', { requests });
  });
});

Deno.test('golden: run-orion-task generateBriefingWithScrape — round 1 tools → round 2 schema+NONE', async () => {
  const round1 = {
    candidates: [{
      content: {
        role: 'model',
        parts: [
          { text: 'Deciding what to fetch.', thought: true },
          { functionCall: { id: 'r1', name: 'scrape_url', args: { url: 'https://news.example.com/ecb' } }, thoughtSignature: 'sig-r1' },
          { functionCall: { id: 'r2', name: 'get_quote', args: { symbol: 'EURUSD' } } },
          { functionCall: { id: 'r3', name: 'get_quote', args: { symbol: 'GBPUSD' } } }, // over maxCalls → dropped
          { functionCall: { id: 'r4', name: 'scrape_url', args: { url: 'https://news.example.com/fed' } } }, // scrape fails
          { functionCall: { id: 'r5', name: 'unknown_tool', args: {} } }, // unknown → dropped
        ],
      },
      finishReason: 'STOP',
    }],
  };
  const scraper = (url: string) =>
    Promise.resolve(
      url.endsWith('/ecb')
        ? { url, title: 'ECB holds rates', text: 'The ECB left rates unchanged at 2.0%.' }
        : null,
    );
  const extraTools = [{
    declaration: TOOL_DECL,
    execute: (args: Record<string, unknown>) => Promise.resolve(`${args.symbol} 1.0850`),
    maxCalls: 1,
  }];
  await withFetch(queue([round1, textCandidate(BRIEFING_JSON)]), async (requests) => {
    await generateBriefingWithScrape(BRIEF_SYSTEM, BRIEF_USER, scraper, extraTools);
    await assertGolden('runOrionTask_briefing_with_tools', { requests });
  });
});

// ---------------------------------------------------------------------------
// custom-tools-register draft_schema + audit
// ---------------------------------------------------------------------------
Deno.test('golden: custom-tools-register handleDraftSchema', async () => {
  const envelope = JSON.stringify({
    name: 'get_squeeze_signal',
    description: 'Returns the squeeze state for a symbol and timeframe. Do not call for news.',
    args_schema_json: '{"type":"object","properties":{"symbol":{"type":"string"}},"required":["symbol"]}',
    sample_args_json: '{"symbol":"ES"}',
  });
  await withFetch(queue([textCandidate(envelope)]), async (requests) => {
    const res = await handleDraftSchema({
      description: 'Returns my squeeze indicator signal for a symbol and timeframe.',
      webhook_url: 'https://hooks.example.com/squeeze',
    });
    assertEquals(res.status, 200);
    await assertGolden('customTools_draft', { requests });
  });
});

Deno.test('golden: custom-tools-register handleAudit', async () => {
  const audit = JSON.stringify({ status: 'pass', warnings: [], blockers: [] });
  await withFetch(queue([textCandidate(audit)]), async (requests) => {
    const res = await handleAudit({
      name: 'get_squeeze_signal',
      description: 'Returns the squeeze state for a symbol. Do not call for news.',
      args_schema: {
        type: 'object',
        properties: { symbol: { type: 'string', description: 'Ticker' } },
        required: ['symbol'],
      },
    });
    assertEquals(res.status, 200);
    await assertGolden('customTools_audit', { requests });
  });
});

// ---------------------------------------------------------------------------
// suggest-tag-definition — module calls Deno.serve at load, so capture the
// handler by stubbing Deno.serve (configurable getter) around the import.
// ---------------------------------------------------------------------------
async function loadSuggestTagHandler(): Promise<(req: Request) => Promise<Response>> {
  const desc = Object.getOwnPropertyDescriptor(Deno, 'serve')!;
  let handler: ((req: Request) => Promise<Response>) | undefined;
  Object.defineProperty(Deno, 'serve', {
    configurable: true,
    value: (h: (req: Request) => Promise<Response>) => {
      handler = h;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    },
  });
  try {
    await import('../suggest-tag-definition/index.ts');
  } finally {
    Object.defineProperty(Deno, 'serve', desc);
  }
  if (!handler) throw new Error('suggest-tag-definition did not register a Deno.serve handler');
  return handler;
}

Deno.test({
  name: 'golden: suggest-tag-definition handler',
  // supabase-js client internals may leave timers/resources; irrelevant here.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const handler = await loadSuggestTagHandler();
    const suggestions = JSON.stringify({
      suggestions: [{ tag: 'Setup:Order Block', definition: 'A zone where...' }],
    });
    const authResponder: Responder = (url) => {
      if (url.endsWith('/auth/v1/user')) {
        return jsonResponse({
          id: 'user-1',
          aud: 'authenticated',
          role: 'authenticated',
          email: 'trader@example.com',
          app_metadata: {},
          user_metadata: {},
          created_at: '2026-01-01T00:00:00Z',
        });
      }
      // Per-user rate limit (added 2026-11-30) — not part of the Gemini request.
      if (url.endsWith('/rest/v1/rpc/check_and_bump_rate_limit')) {
        return jsonResponse([{ allowed: true, retry_after_seconds: 0 }]);
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    await withFetch(queue([textCandidate(suggestions)], authResponder), async (requests, allOther) => {
      const res = await handler(
        new Request('https://golden-project.supabase.co/functions/v1/suggest-tag-definition', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-jwt', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tags: ['Setup:Order Block', 'Mistake:FOMO entry'],
            examples: [
              { tag: 'Setup:FVG', definition: 'A three-candle imbalance. Example: gap left by an impulsive move.' },
              { tag: 'bad', definition: 42 },
            ],
          }),
        }),
      );
      assertEquals(res.status, 200);
      const isRateLimit = (f: unknown) => JSON.stringify(f).includes('check_and_bump_rate_limit');
      assertEquals(allOther.filter(isRateLimit).length, 1, 'rate limit checked once');
      const otherFetches = allOther.filter((f: unknown) => !isRateLimit(f));
      await assertGolden('suggestTagDefinition', { requests, otherFetches });
    });
  },
});
