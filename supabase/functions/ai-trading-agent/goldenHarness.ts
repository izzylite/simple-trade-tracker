/**
 * Shared harness + fixtures for the Gemini golden (characterization) tests:
 * geminiGolden.test.ts (raw callers) and geminiChatModel.test.ts (ChatModel).
 *
 * IMPORTING THIS MODULE SETS ENV — agentConfig.ts reads GEMINI_* at module
 * load, so import it statically BEFORE dynamically importing any module that
 * pulls in agentConfig.ts.
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { GeminiFunctionDeclaration } from './tools/types.ts';

// ---------------------------------------------------------------------------
// Env — agentConfig.ts reads these at MODULE LOAD, so set before import.
// Production defaults: code_execution off, no seed, preflight off.
// ---------------------------------------------------------------------------
export const PARAM_KEY = 'golden-param-api-key';
export const ENV_KEY = 'golden-env-google-key';
Deno.env.set('GEMINI_MODEL', 'gemini-golden-model');
Deno.env.set('GEMINI_THINKING_LEVEL', 'medium');
Deno.env.set('GOOGLE_API_KEY', ENV_KEY);
Deno.env.set('SUPABASE_URL', 'https://golden-project.supabase.co');
for (const k of [
  'GEMINI_MEDIA_RESOLUTION',
  'GEMINI_SEED',
  'GEMINI_ENABLE_CODE_EXECUTION',
  'GEMINI_PREFLIGHT_KB',
]) Deno.env.delete(k);

// ---------------------------------------------------------------------------
// Golden harness
// ---------------------------------------------------------------------------
export const UPDATE = Deno.env.get('UPDATE_GOLDEN') === '1';
export const GOLDEN_DIR = new URL('./__golden__/', import.meta.url);

export interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  /** Exact serialized body — compared byte-for-byte against the golden. */
  rawBody: string;
}

export function redactKey(value: string): string {
  if (value === PARAM_KEY) return '<apiKey param>';
  if (value === ENV_KEY) return '<GOOGLE_API_KEY env>';
  return value;
}

export function captureHeaders(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  const entries = h instanceof Headers
    ? [...h.entries()]
    : Array.isArray(h) ? h : Object.entries(h);
  for (const [k, v] of entries) {
    out[k] = k.toLowerCase() === 'x-goog-api-key' ? redactKey(v) : v;
  }
  return out;
}

export async function assertGolden(name: string, actual: Record<string, unknown>) {
  const file = new URL(`${name}.json`, GOLDEN_DIR);
  // Golden stores the parsed body; rawBody is reconstructed via
  // JSON.stringify(body), which round-trips key order exactly.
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

export type Responder = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

/** Install a recording fetch stub for the duration of `fn`. */
export async function withFetch<T>(
  responder: Responder,
  fn: (requests: CapturedRequest[], other: Array<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  const other: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const rawBody = String(init?.body ?? '');
      requests.push({
        url,
        method: init?.method ?? 'GET',
        headers: captureHeaders(init?.headers),
        body: JSON.parse(rawBody),
        rawBody,
      });
    } else {
      other.push({ url, redirect: init?.redirect ?? null, hasSignal: !!init?.signal });
    }
    return await responder(url, init);
  }) as typeof fetch;
  try {
    return await fn(requests, other);
  } finally {
    globalThis.fetch = original;
  }
}

export function sseResponse(chunks: unknown[]): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
}

export function fakeWriter() {
  const events: string[] = [];
  const writer = {
    write: (chunk: string) => { events.push(chunk); return Promise.resolve(); },
    close: () => Promise.resolve(),
  } as unknown as WritableStreamDefaultWriter;
  return { writer, events };
}

/** Responder that serves queued responses in order (one per Gemini call). */
export function queue(...responses: Array<() => Response>): Responder {
  let i = 0;
  return () => {
    const next = responses[i++];
    if (!next) throw new Error(`unexpected extra fetch #${i}`);
    return next();
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
export const SYSTEM_PROMPT =
  'You are Orion, an AI trading assistant.\n## Rules\n- Use tools for data — never guess.\n' +
  '- Quote figures exactly ("1.2345", 50%).';

export const TOOLS: GeminiFunctionDeclaration[] = [
  {
    name: 'search_trades',
    description: 'Search the user\'s trades by date range, tags, or outcome.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free-text query' },
        outcome: { type: 'string', enum: ['win', 'loss', 'breakeven'] },
        limit: { type: 'integer', description: 'Max rows' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_web',
    description: 'Search the web for market news.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    name: 'analyze_image',
    description: 'Load a trade chart image for visual analysis.',
    parameters: {
      type: 'object',
      properties: { image_url: { type: 'string' }, focus: { type: 'string' } },
      required: ['image_url'],
    },
  },
];

export const HISTORY = [
  { role: 'user', content: 'How did I do on EURUSD last week?' },
  { role: 'assistant', content: 'You took 4 EURUSD trades: 3 wins, 1 loss (+2.1R).' },
  { role: 'system', content: 'non-user roles map to model' },
];

export const USAGE = {
  promptTokenCount: 1200,
  cachedContentTokenCount: 800,
  candidatesTokenCount: 60,
  thoughtsTokenCount: 40,
  totalTokenCount: 1300,
};

export const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0,
  0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
export const IMG_URL = 'https://golden-project.supabase.co/storage/v1/object/public/trade-images/chart.png';

// Canned Gemini response pieces ------------------------------------------------
export const TEXT_ONLY_STREAM = [
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Weighing the week…', thought: true }] } }] },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Last week you were ' }] } }] },
  {
    candidates: [{ content: { role: 'model', parts: [{ text: 'net positive.', thoughtSignature: 'sig-text' }] }, finishReason: 'STOP' }],
    usageMetadata: USAGE,
  },
];

export const PARALLEL_CALLS_STREAM = [
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Checking trades and news.' }] } }] },
  {
    candidates: [{
      content: {
        role: 'model',
        parts: [
          { functionCall: { id: 'call-1', name: 'search_trades', args: { query: 'EURUSD last week', limit: 10 } }, thoughtSignature: 'sig-A' },
          { functionCall: { id: 'call-2', name: 'search_web', args: { query: 'EURUSD news' } } },
          { functionCall: { id: 'call-3', name: 'analyze_image', args: { image_url: IMG_URL } } },
        ],
      },
      finishReason: 'STOP',
    }],
    usageMetadata: USAGE,
  },
];


export const SYNTHESIS_PROMPT =
  'Please now summarise everything you found and give your final answer. Do not call any more tools.';

export const JSON_RESULT = JSON.stringify({ trades: [{ id: 't1', symbol: 'EURUSD', pnl: 120.5 }], total: 1 });
export const ERROR_RESULT = `Error: ${new Error('MCP tool search_web timed out')}`;
export const IMAGE_RESULT = `[IMAGE_ANALYSIS:${IMG_URL}]\nIMAGE LOADED SUCCESSFULLY\nFocus: overview\n`;

export function imageOrGemini(geminiResponses: Array<() => Response>): Responder {
  const gemini = queue(...geminiResponses);
  return (url, init) => {
    if (url === IMG_URL) {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png; charset=binary' } });
    }
    return gemini(url, init);
  };
}
