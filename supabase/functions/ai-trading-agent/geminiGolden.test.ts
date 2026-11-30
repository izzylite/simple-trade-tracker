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
 * That inline logic is copied below as the oracle (geminiChatModel.test.ts
 * proves the ChatModel reproduces it). Harness + fixtures: goldenHarness.ts.
 *
 * globalThis.fetch is stubbed — no network at test time.
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { ParsedFunctionCall } from './functionCallHelpers.ts';
// Static import: sets GEMINI_* env BEFORE the dynamic imports below load agentConfig.ts.
import {
  PARAM_KEY, HISTORY, JSON_RESULT, ERROR_RESULT, IMAGE_RESULT, PARALLEL_CALLS_STREAM,
  SYNTHESIS_PROMPT, SYSTEM_PROMPT, TEXT_ONLY_STREAM, TOOLS, USAGE, assertGolden, fakeWriter,
  imageOrGemini, jsonResponse, queue, sseResponse, withFetch, type Responder,
} from './goldenHarness.ts';

const { callGeminiStreaming } = await import('./geminiStreaming.ts');
const { callGemini, callGeminiWithContents } = await import('./geminiCalls.ts');
const { buildFunctionResponseParts } = await import('./sseHelpers.ts');
const { buildFunctionCallPart } = await import('./functionCallHelpers.ts');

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
