/**
 * Regression tests for buildFunctionResponseParts (Gemini functionResponse
 * builder) and loadInjectedImage (provider-neutral image loader).
 *
 * globalThis.fetch is stubbed per test — no network.
 *
 * Run with: deno test --allow-env ai-trading-agent/sseHelpers.test.ts
 */

import {
  assertEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { buildFunctionResponseParts, loadInjectedImage } from './sseHelpers.ts';

const IMG_URL = 'https://proj.supabase.co/storage/v1/object/public/trade-images/a.png';
const MARKER_RESULT =
  `[IMAGE_ANALYSIS:${IMG_URL}]\nIMAGE LOADED SUCCESSFULLY\nFocus: overview\n`;
const CLEAN_TEXT = 'IMAGE LOADED SUCCESSFULLY\nFocus: overview';
// 1x1 transparent PNG
const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0,
  0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';

type FetchStub = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface FetchCall {
  url: string;
  init?: RequestInit;
}

async function withFetch<T>(stub: FetchStub, fn: (calls: FetchCall[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return stub(input, init);
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function fnResponse(result: string, id?: string) {
  const fr: Record<string, unknown> = { name: 'analyze_image', response: { result } };
  if (id) fr.id = id;
  return { functionResponse: fr };
}

const pngResponse = (headers: Record<string, string> = { 'content-type': 'image/png' }) =>
  () => Promise.resolve(new Response(PNG_BYTES, { status: 200, headers }));

// ---------------------------------------------------------------------------
// (a) plain JSON result / (b) error result — no fetch, text passthrough
// ---------------------------------------------------------------------------

Deno.test('plain JSON result → single functionResponse with id', async () => {
  const json = JSON.stringify({ trades: [{ id: 't1', pnl: 12.5 }], count: 1 });
  await withFetch(() => Promise.reject(new Error('fetch must not be called')), async (calls) => {
    const parts = await buildFunctionResponseParts('search_trades', json, 'call-1');
    assertEquals(parts, [
      { functionResponse: { name: 'search_trades', response: { result: json }, id: 'call-1' } },
    ]);
    assertEquals(calls.length, 0);
  });
});

Deno.test('plain result without callId → no id key', async () => {
  const parts = await buildFunctionResponseParts('get_quote', '{"price":1.1}');
  assertEquals(parts, [
    { functionResponse: { name: 'get_quote', response: { result: '{"price":1.1}' } } },
  ]);
});

Deno.test('error result string → passthrough unchanged', async () => {
  const err = 'Error executing tool: relation "trades" does not exist';
  const parts = await buildFunctionResponseParts('execute_sql', err, 'c2');
  assertEquals(parts, [
    { functionResponse: { name: 'execute_sql', response: { result: err }, id: 'c2' } },
  ]);
});

Deno.test('non-https marker is not treated as an image marker', async () => {
  const text = '[IMAGE_ANALYSIS:ftp://x.supabase.co/a.png] hi';
  const parts = await buildFunctionResponseParts('analyze_image', text);
  assertEquals(parts, [fnResponse(text)]);
});

// ---------------------------------------------------------------------------
// (c) image marker — successful injection
// ---------------------------------------------------------------------------

Deno.test('image marker → inline_data then cleaned functionResponse', async () => {
  await withFetch(pngResponse(), async (calls) => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT, 'img-1');
    assertEquals(parts, [
      { inline_data: { mime_type: 'image/png', data: PNG_B64 } },
      fnResponse(CLEAN_TEXT, 'img-1'),
    ]);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].url, IMG_URL);
    assertEquals(calls[0].init?.redirect, 'manual');
    assertEquals(calls[0].init?.signal instanceof AbortSignal, true);
  });
});

Deno.test('image marker → content-type params stripped', async () => {
  await withFetch(pngResponse({ 'content-type': 'image/jpeg; charset=binary' }), async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts, [
      { inline_data: { mime_type: 'image/jpeg', data: PNG_B64 } },
      fnResponse(CLEAN_TEXT),
    ]);
  });
});

Deno.test('image marker → missing content-type defaults to image/png', async () => {
  const stub = () => Promise.resolve(new Response(new Blob([PNG_BYTES]), { status: 200 }));
  await withFetch(stub, async () => {
    // Blob without type → no content-type header on the Response.
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts, [
      { inline_data: { mime_type: 'image/png', data: PNG_B64 } },
      fnResponse(CLEAN_TEXT),
    ]);
  });
});

// ---------------------------------------------------------------------------
// (d) failure modes
// ---------------------------------------------------------------------------

Deno.test('disallowed host → unsupported-URL message, no fetch', async () => {
  const text = '[IMAGE_ANALYSIS:https://evil.example.com/a.png]\nIMAGE LOADED SUCCESSFULLY';
  await withFetch(() => Promise.reject(new Error('no')), async (calls) => {
    const parts = await buildFunctionResponseParts('analyze_image', text, 'x');
    assertEquals(parts, [
      fnResponse(
        'Image could not be loaded (unsupported URL). ' +
          'Please describe the trade based on available context.',
        'x',
      ),
    ]);
    assertEquals(calls.length, 0);
  });
});

Deno.test('http (non-https) supabase host → unsupported-URL message', async () => {
  const text = '[IMAGE_ANALYSIS:http://proj.supabase.co/a.png]\nbody';
  const parts = await buildFunctionResponseParts('analyze_image', text);
  assertEquals(parts, [
    fnResponse(
      'Image could not be loaded (unsupported URL). ' +
        'Please describe the trade based on available context.',
    ),
  ]);
});

Deno.test('fetch throws → "could not be loaded" + cleaned text', async () => {
  await withFetch(() => Promise.reject(new TypeError('fetch failed')), async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts, [fnResponse(`Image could not be loaded. ${CLEAN_TEXT}`)]);
  });
});

Deno.test('non-ok status (404) → "could not be loaded" + cleaned text', async () => {
  const stub = () => Promise.resolve(new Response('nope', { status: 404 }));
  await withFetch(stub, async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT, 'q');
    assertEquals(parts, [fnResponse(`Image could not be loaded. ${CLEAN_TEXT}`, 'q')]);
  });
});

Deno.test('3xx redirect (manual) → treated as failure', async () => {
  const stub = () =>
    Promise.resolve(
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
    );
  await withFetch(stub, async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts, [fnResponse(`Image could not be loaded. ${CLEAN_TEXT}`)]);
  });
});

const TOO_LARGE =
  'Image could not be loaded (file too large). ' +
  'Please describe the trade based on available context.';

Deno.test('oversize via Content-Length → too-large message', async () => {
  const headers = { 'content-type': 'image/png', 'content-length': String(11 * 1024 * 1024) };
  await withFetch(pngResponse(headers), async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts, [fnResponse(TOO_LARGE)]);
  });
});

Deno.test('oversize via actual body → too-large message', async () => {
  const big = new Uint8Array(10 * 1024 * 1024 + 1);
  const stub = () =>
    Promise.resolve(new Response(big, { status: 200, headers: { 'content-type': 'image/png' } }));
  await withFetch(stub, async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts, [fnResponse(TOO_LARGE)]);
  });
});

Deno.test('exactly 10 MB body is accepted', async () => {
  const exact = new Uint8Array(10 * 1024 * 1024);
  const stub = () =>
    Promise.resolve(new Response(exact, { status: 200, headers: { 'content-type': 'image/png' } }));
  await withFetch(stub, async () => {
    const parts = await buildFunctionResponseParts('analyze_image', MARKER_RESULT);
    assertEquals(parts.length, 2);
    assertEquals((parts[0].inline_data as { mime_type: string }).mime_type, 'image/png');
    assertEquals(parts[1], fnResponse(CLEAN_TEXT));
  });
});

// ---------------------------------------------------------------------------
// loadInjectedImage — provider-neutral options (used by the Claude adapter)
// ---------------------------------------------------------------------------

const CLAUDE_MIMES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;

Deno.test('loadInjectedImage: no marker → text unchanged, no fetch', async () => {
  await withFetch(() => Promise.reject(new Error('no')), async (calls) => {
    assertEquals(await loadInjectedImage('  {"a":1}\n'), { text: '  {"a":1}\n' });
    assertEquals(calls.length, 0);
  });
});

Deno.test('loadInjectedImage: success → cleaned text + image', async () => {
  await withFetch(pngResponse(), async () => {
    assertEquals(await loadInjectedImage(MARKER_RESULT), {
      text: CLEAN_TEXT,
      image: { mimeType: 'image/png', base64: PNG_B64 },
    });
  });
});

Deno.test('loadInjectedImage: custom maxBytes rejects body above cap', async () => {
  await withFetch(pngResponse(), async () => {
    const out = await loadInjectedImage(MARKER_RESULT, { maxBytes: PNG_BYTES.length - 1 });
    assertEquals(out, { text: TOO_LARGE });
  });
});

Deno.test('loadInjectedImage: custom maxBytes rejects on Content-Length', async () => {
  const headers = { 'content-type': 'image/png', 'content-length': '4000000' };
  await withFetch(pngResponse(headers), async () => {
    const out = await loadInjectedImage(MARKER_RESULT, { maxBytes: 3_750_000 });
    assertEquals(out, { text: TOO_LARGE });
  });
});

Deno.test('loadInjectedImage: allowedMimeTypes rejects other types', async () => {
  await withFetch(pngResponse({ 'content-type': 'image/svg+xml' }), async () => {
    const out = await loadInjectedImage(MARKER_RESULT, { allowedMimeTypes: CLAUDE_MIMES });
    assertEquals(out, {
      text: 'Image could not be loaded (unsupported image format). ' +
        'Please describe the trade based on available context.',
    });
  });
});

Deno.test('loadInjectedImage: allowedMimeTypes matches case-insensitively', async () => {
  await withFetch(pngResponse({ 'content-type': 'IMAGE/WEBP; q=1' }), async () => {
    const out = await loadInjectedImage(MARKER_RESULT, { allowedMimeTypes: CLAUDE_MIMES });
    assertEquals(out.image?.mimeType, 'image/webp');
    assertEquals(out.text, CLEAN_TEXT);
  });
});

Deno.test('loadInjectedImage: without allowedMimeTypes any type passes', async () => {
  await withFetch(pngResponse({ 'content-type': 'image/svg+xml' }), async () => {
    const out = await loadInjectedImage(MARKER_RESULT);
    assertEquals(out.image?.mimeType, 'image/svg+xml');
  });
});

Deno.test('loadInjectedImage: invalid maxBytes fails fast', async () => {
  await assertRejects(() => loadInjectedImage('x', { maxBytes: 0 }), Error, 'invalid maxBytes');
});
