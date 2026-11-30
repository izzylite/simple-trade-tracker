// Run with (cwd supabase/functions): deno test --no-lock --no-check --allow-env --allow-read ai-trading-agent/geminiGolden.test.ts
// Regenerate: UPDATE_GOLDEN=1 deno test --no-lock --no-check --allow-env --allow-read --allow-write ai-trading-agent/geminiGolden.test.ts
// (--no-lock: root deno.lock pins a stale esm.sh auth-js hash; --no-check: pre-existing
// supabase-js type errors in _shared/prices.ts, serperScrape.ts, supabase.ts, quote.ts.)
/**
 * Characterization (golden) tests for every Gemini call path in the chat
 * agent. They pin the EXACT outgoing HTTP request — URL, method, headers (key
 * value replaced by a placeholder naming its source) and the JSON body, byte
 * for byte — plus the SSE events each streaming path emits. The provider
 * refactor (see .planning/architecture/orion-claude-provider.md) must keep
 * every Gemini request identical, so a diff here is a regression unless it
 * was intended (then regenerate with UPDATE_GOLDEN=1 and review the diff).
 *
 * Also pins the tool-round `contents` shape the handlers build inline
 * (streamingHandler / nonStreamingHandler / reminderAgentLoop): model
 * rawParts echo (or buildFunctionCallPart fallback) + buildFunctionResponseParts.
 * That inline logic is copied below as the oracle.
 *
 * globalThis.fetch is stubbed — no network at test time.
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { GeminiFunctionDeclaration } from './tools/types.ts';
import type { ParsedFunctionCall } from './functionCallHelpers.ts';

// ---------------------------------------------------------------------------
// Env — agentConfig.ts reads these at MODULE LOAD, so set before import.
// Production defaults: code_execution off, no seed, preflight off.
// ---------------------------------------------------------------------------
const PARAM_KEY = 'golden-param-api-key';
const ENV_KEY = 'golden-env-google-key';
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

const { callGeminiStreaming } = await import('./geminiStreaming.ts');
const { callGemini, callGeminiWithContents } = await import('./geminiCalls.ts');
const { buildFunctionResponseParts } = await import('./sseHelpers.ts');
const { buildFunctionCallPart } = await import('./functionCallHelpers.ts');

// ---------------------------------------------------------------------------
// Golden harness
// ---------------------------------------------------------------------------
const UPDATE = Deno.env.get('UPDATE_GOLDEN') === '1';
const GOLDEN_DIR = new URL('./__golden__/', import.meta.url);

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  /** Exact serialized body — compared byte-for-byte against the golden. */
  rawBody: string;
}

function redactKey(value: string): string {
  if (value === PARAM_KEY) return '<apiKey param>';
  if (value === ENV_KEY) return '<GOOGLE_API_KEY env>';
  return value;
}

function captureHeaders(h: HeadersInit | undefined): Record<string, string> {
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

async function assertGolden(name: string, actual: Record<string, unknown>) {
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

type Responder = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

/** Install a recording fetch stub for the duration of `fn`. */
async function withFetch<T>(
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

function sseResponse(chunks: unknown[]): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
}

function fakeWriter() {
  const events: string[] = [];
  const writer = {
    write: (chunk: string) => { events.push(chunk); return Promise.resolve(); },
    close: () => Promise.resolve(),
  } as unknown as WritableStreamDefaultWriter;
  return { writer, events };
}

/** Responder that serves queued responses in order (one per Gemini call). */
function queue(...responses: Array<() => Response>): Responder {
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
const SYSTEM_PROMPT =
  'You are Orion, an AI trading assistant.\n## Rules\n- Use tools for data — never guess.\n' +
  '- Quote figures exactly ("1.2345", 50%).';

const TOOLS: GeminiFunctionDeclaration[] = [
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

const HISTORY = [
  { role: 'user', content: 'How did I do on EURUSD last week?' },
  { role: 'assistant', content: 'You took 4 EURUSD trades: 3 wins, 1 loss (+2.1R).' },
  { role: 'system', content: 'non-user roles map to model' },
];

const USAGE = {
  promptTokenCount: 1200,
  cachedContentTokenCount: 800,
  candidatesTokenCount: 60,
  thoughtsTokenCount: 40,
  totalTokenCount: 1300,
};

const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0,
  0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const IMG_URL = 'https://golden-project.supabase.co/storage/v1/object/public/trade-images/chart.png';

// Canned Gemini response pieces ------------------------------------------------
const TEXT_ONLY_STREAM = [
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Weighing the week…', thought: true }] } }] },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Last week you were ' }] } }] },
  {
    candidates: [{ content: { role: 'model', parts: [{ text: 'net positive.', thoughtSignature: 'sig-text' }] }, finishReason: 'STOP' }],
    usageMetadata: USAGE,
  },
];

const PARALLEL_CALLS_STREAM = [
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

// ---------------------------------------------------------------------------
// callGeminiStreaming (initial streaming turn)
// ---------------------------------------------------------------------------
Deno.test('golden: callGeminiStreaming — text only, default thinking level', async () => {
  const { writer, events } = fakeWriter();
  await withFetch(queue(() => sseResponse(TEXT_ONLY_STREAM)), async (requests) => {
    await callGeminiStreaming(PARAM_KEY, SYSTEM_PROMPT, 'And this week?', HISTORY, TOOLS, writer);
    await assertGolden('streaming_initial_text_only', { requests, sseEvents: events });
  });
});

Deno.test('golden: callGeminiStreaming — images + thinkingLevel high + parallel calls', async () => {
  const { writer, events } = fakeWriter();
  const images = [
    { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png' },
    { url: 'https://example.com/not-a-data-url.png', mimeType: 'image/png' },
    { url: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==', mimeType: 'image/jpeg' },
  ];
  await withFetch(queue(() => sseResponse(PARALLEL_CALLS_STREAM)), async (requests) => {
    await callGeminiStreaming(
      PARAM_KEY, SYSTEM_PROMPT, 'What do you see on these charts?', HISTORY, TOOLS, writer, images, 'high',
    );
    await assertGolden('streaming_initial_images_high', { requests, sseEvents: events });
  });
});

Deno.test('golden: callGeminiStreaming — no tools, no history, thinkingLevel low', async () => {
  const { writer, events } = fakeWriter();
  await withFetch(queue(() => sseResponse(TEXT_ONLY_STREAM)), async (requests) => {
    await callGeminiStreaming(PARAM_KEY, SYSTEM_PROMPT, 'hi', [], [], writer, [], 'low');
    await assertGolden('streaming_initial_no_tools_low', { requests, sseEvents: events });
  });
});

// ---------------------------------------------------------------------------
// callGemini (non-streaming initial — nonStreamingHandler + reminderAgentLoop)
// ---------------------------------------------------------------------------
Deno.test('golden: callGemini (non-streaming initial) — with tools + history', async () => {
  const resp = {
    candidates: [{
      content: {
        role: 'model',
        parts: [{ functionCall: { id: 'call-9', name: 'search_trades', args: { query: 'losses' } }, thoughtSignature: 'sig-N' }],
      },
      finishReason: 'STOP',
    }],
    usageMetadata: USAGE,
  };
  await withFetch(queue(() => jsonResponse(resp)), async (requests) => {
    await callGemini(PARAM_KEY, SYSTEM_PROMPT, '[Reminder] Review my losses', HISTORY, TOOLS);
    await assertGolden('nonstreaming_initial_tools', { requests });
  });
});

Deno.test('golden: callGemini (non-streaming initial) — no tools', async () => {
  const resp = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
  await withFetch(queue(() => jsonResponse(resp)), async (requests) => {
    await callGemini(PARAM_KEY, SYSTEM_PROMPT, 'hello', [], []);
    await assertGolden('nonstreaming_initial_no_tools', { requests });
  });
});

// ---------------------------------------------------------------------------
// callGeminiWithContents — both branches
// ---------------------------------------------------------------------------
const CONTINUATION_CONTENTS = [
  { role: 'user', parts: [{ text: 'How did I do this week?' }] },
  {
    role: 'model',
    parts: [
      { text: 'thinking', thought: true },
      { functionCall: { id: 'c1', name: 'search_trades', args: { query: 'this week' } }, thoughtSignature: 'sig-1' },
    ],
  },
  { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'search_trades', response: { result: '{"trades":[]}' } } }] },
];

Deno.test('golden: callGeminiWithContents streaming — streamingHandler continuation opts', async () => {
  const { writer, events } = fakeWriter();
  await withFetch(queue(() => sseResponse(TEXT_ONLY_STREAM)), async (requests) => {
    await callGeminiWithContents(PARAM_KEY, CONTINUATION_CONTENTS, TOOLS, {
      streaming: true, writer, maxOutputTokens: 8000, systemInstruction: SYSTEM_PROMPT, thinkingLevel: 'high',
    });
    await assertGolden('withContents_streaming_continuation', { requests, sseEvents: events });
  });
});

Deno.test('golden: callGeminiWithContents streaming — all defaults, no system, no writer', async () => {
  await withFetch(queue(() => sseResponse(PARALLEL_CALLS_STREAM)), async (requests) => {
    await callGeminiWithContents(PARAM_KEY, CONTINUATION_CONTENTS, TOOLS, { streaming: true });
    await assertGolden('withContents_streaming_defaults', { requests });
  });
});

Deno.test('golden: callGeminiWithContents non-streaming — nonStreaming/reminder continuation opts', async () => {
  const resp = { candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }], usageMetadata: USAGE };
  await withFetch(queue(() => jsonResponse(resp)), async (requests) => {
    await callGeminiWithContents(PARAM_KEY, CONTINUATION_CONTENTS, TOOLS, {
      streaming: false, maxOutputTokens: 8000, systemInstruction: SYSTEM_PROMPT,
    });
    await assertGolden('withContents_nonstreaming_continuation', { requests });
  });
});

Deno.test('golden: callGeminiWithContents non-streaming — forced synthesis (mode NONE)', async () => {
  const resp = { candidates: [{ content: { role: 'model', parts: [{ text: 'Summary.' }] }, finishReason: 'STOP' }] };
  await withFetch(queue(() => jsonResponse(resp)), async (requests) => {
    await callGeminiWithContents(
      PARAM_KEY,
      [...CONTINUATION_CONTENTS, { role: 'user', parts: [{ text: SYNTHESIS_PROMPT }] }],
      TOOLS,
      { streaming: false, maxOutputTokens: 8192, mode: 'NONE', thinkingLevel: 'low', systemInstruction: SYSTEM_PROMPT },
    );
    await assertGolden('withContents_nonstreaming_synthesis_none', { requests });
  });
});

Deno.test('golden: callGeminiWithContents non-streaming — no tools, defaults', async () => {
  const resp = { candidates: [{ content: { role: 'model', parts: [{ text: 'x' }] } }] };
  await withFetch(queue(() => jsonResponse(resp)), async (requests) => {
    await callGeminiWithContents(PARAM_KEY, CONTINUATION_CONTENTS, [], { streaming: false });
    await assertGolden('withContents_nonstreaming_no_tools_defaults', { requests });
  });
});

// ---------------------------------------------------------------------------
// Handler tool-round oracle (copied from streamingHandler / nonStreamingHandler
// / reminderAgentLoop — identical in all three).
// ---------------------------------------------------------------------------
const SYNTHESIS_PROMPT =
  'Please now summarise everything you found and give your final answer. Do not call any more tools.';

type Contents = Array<{ role: string; parts: Array<Record<string, unknown>> }>;

function buildInitialContents(history: Array<{ role: string; content: string }>, message: string): Contents {
  return [
    ...history.map((msg) => ({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }] as Array<Record<string, unknown>>,
    })),
    { role: 'user', parts: [{ text: message }] },
  ];
}

async function appendToolRound(
  contents: Contents,
  result: { functionCalls: ParsedFunctionCall[]; rawParts?: Array<Record<string, unknown>> },
  execResults: Array<{ call: ParsedFunctionCall; result: string }>,
): Promise<void> {
  const userParts: Array<Record<string, unknown>> = [];
  for (const { call, result: funcResult } of execResults) {
    const responseParts = await buildFunctionResponseParts(call.name, funcResult, call.id);
    userParts.push(...responseParts);
  }
  const modelParts = result.rawParts && result.rawParts.length > 0
    ? result.rawParts
    : result.functionCalls.map(buildFunctionCallPart);
  contents.push({ role: 'model', parts: modelParts });
  contents.push({ role: 'user', parts: userParts });
}

const JSON_RESULT = JSON.stringify({ trades: [{ id: 't1', symbol: 'EURUSD', pnl: 120.5 }], total: 1 });
const ERROR_RESULT = `Error: ${new Error('MCP tool search_web timed out')}`;
const IMAGE_RESULT = `[IMAGE_ANALYSIS:${IMG_URL}]\nIMAGE LOADED SUCCESSFULLY\nFocus: overview\n`;

function imageOrGemini(geminiResponses: Array<() => Response>): Responder {
  const gemini = queue(...geminiResponses);
  return (url, init) => {
    if (url === IMG_URL) {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png; charset=binary' } });
    }
    return gemini(url, init);
  };
}

Deno.test('golden: handler tool loop — streaming initial → tool round → continuation → synthesis', async () => {
  const { writer, events } = fakeWriter();
  const continuationWithCalls = [{
    candidates: [{
      content: {
        role: 'model',
        parts: [{ functionCall: { id: 'call-4', name: 'search_web', args: { query: 'ECB' } }, thoughtSignature: 'sig-B' }],
      },
    }],
  }];
  const synthesis = { candidates: [{ content: { role: 'model', parts: [{ text: 'Final.' }] }, finishReason: 'STOP' }] };

  await withFetch(
    imageOrGemini([
      () => sseResponse(PARALLEL_CALLS_STREAM),
      () => sseResponse(continuationWithCalls),
      () => jsonResponse(synthesis),
    ]),
    async (requests, otherFetches) => {
      const message = 'Review my EURUSD week';
      const first = await callGeminiStreaming(PARAM_KEY, SYSTEM_PROMPT, message, HISTORY, TOOLS, writer, undefined, 'medium');
      const calls = first.functionCalls ?? (first.functionCall ? [first.functionCall] : []);
      assertEquals(calls.length, 3);

      const contents = buildInitialContents(HISTORY, message);
      await appendToolRound(contents, { functionCalls: calls, rawParts: first.rawParts }, [
        { call: calls[0], result: JSON_RESULT },
        { call: calls[1], result: ERROR_RESULT },
        { call: calls[2], result: IMAGE_RESULT },
      ]);

      const second = await callGeminiWithContents(PARAM_KEY, contents, TOOLS, {
        streaming: true, writer, maxOutputTokens: 8000, systemInstruction: SYSTEM_PROMPT, thinkingLevel: 'medium',
      });
      // Fallback path: no rawParts → buildFunctionCallPart reconstruction.
      await appendToolRound(contents, { functionCalls: [second.functionCall!], rawParts: [] }, [
        { call: second.functionCall!, result: JSON_RESULT },
      ]);

      await callGeminiWithContents(
        PARAM_KEY,
        [...contents, { role: 'user', parts: [{ text: SYNTHESIS_PROMPT }] }],
        TOOLS,
        { streaming: false, maxOutputTokens: 8192, mode: 'NONE', thinkingLevel: 'low', systemInstruction: SYSTEM_PROMPT },
      );

      await assertGolden('handler_tool_loop', { requests, otherFetches, sseEvents: events, finalContents: contents });
    },
  );
});

// ---------------------------------------------------------------------------
// buildFunctionResponseParts — every branch
// ---------------------------------------------------------------------------
async function goldenParts(
  name: string,
  toolName: string,
  result: string,
  callId: string | undefined,
  responder: Responder,
) {
  await withFetch(responder, async (_requests, otherFetches) => {
    const parts = await buildFunctionResponseParts(toolName, result, callId);
    await assertGolden(name, { parts, otherFetches });
  });
}

const noFetch: Responder = (url) => { throw new Error(`unexpected fetch ${url}`); };

Deno.test('golden: buildFunctionResponseParts — plain JSON result with id', async () => {
  await goldenParts('fnResponse_json', 'search_trades', JSON_RESULT, 'call-1', noFetch);
});

Deno.test('golden: buildFunctionResponseParts — error result without id', async () => {
  await goldenParts('fnResponse_error', 'search_web', ERROR_RESULT, undefined, noFetch);
});

Deno.test('golden: buildFunctionResponseParts — IMAGE_ANALYSIS marker, fetch ok', async () => {
  await goldenParts('fnResponse_image_ok', 'analyze_image', IMAGE_RESULT, 'call-3', imageOrGemini([]));
});

Deno.test('golden: buildFunctionResponseParts — IMAGE_ANALYSIS marker, fetch 404', async () => {
  await goldenParts('fnResponse_image_404', 'analyze_image', IMAGE_RESULT, 'call-3', () => new Response('nope', { status: 404 }));
});

Deno.test('golden: buildFunctionResponseParts — IMAGE_ANALYSIS marker, host not allowlisted', async () => {
  await goldenParts(
    'fnResponse_image_blocked',
    'analyze_image',
    '[IMAGE_ANALYSIS:https://evil.example.com/x.png]\nIMAGE LOADED SUCCESSFULLY\n',
    'call-3',
    noFetch,
  );
});
