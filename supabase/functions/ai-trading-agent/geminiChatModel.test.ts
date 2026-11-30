// Run with (cwd supabase/functions): DENO_NO_PACKAGE_JSON=1 deno test --no-lock --no-check
//   --allow-env --allow-read ai-trading-agent/geminiChatModel.test.ts
/**
 * Proves the Gemini ChatModel is a zero-diff wrapper: driving it the way the
 * refactored handlers do produces the SAME request bodies / SSE events /
 * transcript as the pre-refactor goldens in __golden__/ (pinned by
 * geminiGolden.test.ts against the raw callers). Never regenerate goldens
 * from this file — a mismatch here means the ChatModel changed behaviour.
 */

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
// Static import: sets GEMINI_* env BEFORE the dynamic imports below load agentConfig.ts.
import {
  PARAM_KEY, HISTORY, JSON_RESULT, ERROR_RESULT, IMAGE_RESULT, PARALLEL_CALLS_STREAM,
  SYNTHESIS_PROMPT, SYSTEM_PROMPT, TEXT_ONLY_STREAM, TOOLS, USAGE, GOLDEN_DIR, assertGolden,
  fakeWriter, imageOrGemini, jsonResponse, queue, sseResponse, withFetch, type CapturedRequest,
} from './goldenHarness.ts';

const { getChatModel } = await import('./chatModel.ts');
const { geminiContentsOf } = await import('./geminiChatModel.ts');
const { forceSynthesis, SYNTHESIS_PROMPT: LOOP_SYNTHESIS_PROMPT } = await import('./toolLoop.ts');

const model = getChatModel(PARAM_KEY);

const CONTINUATION_WITH_CALL = [{
  candidates: [{
    content: {
      role: 'model',
      parts: [{
        functionCall: { id: 'call-4', name: 'search_web', args: { query: 'ECB' } },
        thoughtSignature: 'sig-B',
      }],
    },
  }],
}];
const SYNTHESIS_RESP = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'Final.' }] }, finishReason: 'STOP' }],
};

/** Golden request body with `contents` removed, serialized (key order kept). */
async function goldenBodyWithoutContents(name: string, index = 0): Promise<string> {
  const golden = JSON.parse(await Deno.readTextFile(new URL(`${name}.json`, GOLDEN_DIR)));
  const body = { ...golden.requests[index].body };
  delete body.contents;
  return JSON.stringify(body);
}

function bodyWithoutContents(req: CapturedRequest): string {
  const body = { ...(req.body as Record<string, unknown>) };
  delete body.contents;
  return JSON.stringify(body);
}

Deno.test('chatModel: getChatModel → Gemini, MODEL, 130s wall clock', () => {
  assertEquals(model.provider, 'gemini');
  assertEquals(model.model, 'gemini-golden-model');
  assertEquals(model.wallClockBudgetMs, 130_000);
  assertEquals(LOOP_SYNTHESIS_PROMPT, SYNTHESIS_PROMPT);
});

Deno.test('chatModel golden: streaming tool loop + synthesis', async () => {
  const { writer, events } = fakeWriter();
  await withFetch(
    imageOrGemini([
      () => sseResponse(PARALLEL_CALLS_STREAM),
      () => sseResponse(CONTINUATION_WITH_CALL),
      () => jsonResponse(SYNTHESIS_RESP),
    ]),
    async (requests, otherFetches) => {
      const t = model.startTranscript(HISTORY, 'Review my EURUSD week');
      const base = {
        system: SYSTEM_PROMPT, tools: TOOLS, maxOutputTokens: 8000,
        thinkingLevel: 'medium' as const, writer,
      };
      const first = await model.generate(t, { ...base, phase: 'initial' });
      assertEquals(first.calls.length, 3);
      await model.appendToolRound(t, first, [
        { call: first.calls[0], result: JSON_RESULT, ok: true },
        { call: first.calls[1], result: ERROR_RESULT, ok: false },
        { call: first.calls[2], result: IMAGE_RESULT, ok: true },
      ]);

      const second = await model.generate(t, { ...base, phase: 'continuation' });
      // Fallback path: no raw parts → buildFunctionCallPart reconstruction.
      await model.appendToolRound(t, { ...second, raw: [] }, [
        { call: second.calls[0], result: JSON_RESULT, ok: true },
      ]);

      const synth = await forceSynthesis(model, t, SYSTEM_PROMPT, TOOLS);
      assertEquals(synth.text, 'Final.');

      // finalContents excludes the synthesis nudge → proves fork() isolation.
      await assertGolden('handler_tool_loop', {
        requests, otherFetches, sseEvents: events, finalContents: geminiContentsOf(t),
      });
    },
  );
});

Deno.test('chatModel golden: streaming initial with images + thinking high', async () => {
  const { writer, events } = fakeWriter();
  const images = [
    { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png' },
    { url: 'https://example.com/not-a-data-url.png', mimeType: 'image/png' },
    { url: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==', mimeType: 'image/jpeg' },
  ];
  await withFetch(queue(() => sseResponse(PARALLEL_CALLS_STREAM)), async (requests) => {
    const t = model.startTranscript(HISTORY, 'What do you see on these charts?', images);
    await model.generate(t, {
      system: SYSTEM_PROMPT, tools: TOOLS, phase: 'initial', maxOutputTokens: 8000,
      thinkingLevel: 'high', writer,
    });
    await assertGolden('streaming_initial_images_high', { requests, sseEvents: events });
    // Images ride only on the initial request; the continuation transcript is text-only.
    const contents = geminiContentsOf(t);
    assertEquals(contents[contents.length - 1], {
      role: 'user', parts: [{ text: 'What do you see on these charts?' }],
    });
  });
});

Deno.test('chatModel golden: non-streaming initial → tool round → continuation', async () => {
  const initialResp = {
    candidates: [{
      content: {
        role: 'model',
        parts: [{
          functionCall: { id: 'call-9', name: 'search_trades', args: { query: 'losses' } },
          thoughtSignature: 'sig-N',
        }],
      },
      finishReason: 'STOP',
    }],
    usageMetadata: USAGE,
  };
  const doneResp = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
    usageMetadata: USAGE,
  };
  const responder = queue(() => jsonResponse(initialResp), () => jsonResponse(doneResp));
  await withFetch(responder, async (requests) => {
    const t = model.startTranscript(HISTORY, '[Reminder] Review my losses');
    const opts = { system: SYSTEM_PROMPT, tools: TOOLS, maxOutputTokens: 8000 };
    const first = await model.generate(t, { ...opts, phase: 'initial' });
    assertEquals(first.calls.map((c) => c.id), ['call-9']);
    assertEquals(first.usage, USAGE);
    await assertGolden('nonstreaming_initial_tools', { requests: requests.slice(0, 1) });

    await model.appendToolRound(t, first, [
      { call: first.calls[0], result: JSON_RESULT, ok: true },
    ]);
    const second = await model.generate(t, { ...opts, phase: 'continuation' });
    assertEquals(second.text, 'Done.');
    assertEquals(second.calls, []);
    // Same endpoint + every body field except the (scenario-specific) contents.
    assertEquals(requests[1].url, requests[0].url);
    assertEquals(
      bodyWithoutContents(requests[1]),
      await goldenBodyWithoutContents('withContents_nonstreaming_continuation'),
    );
  });
});

Deno.test('chatModel: streaming continuation (thinking high) = golden body fields', async () => {
  const { writer, events } = fakeWriter();
  await withFetch(queue(() => sseResponse(TEXT_ONLY_STREAM)), async (requests) => {
    const t = model.startTranscript([], 'How did I do this week?');
    await model.generate(t, {
      system: SYSTEM_PROMPT, tools: TOOLS, phase: 'continuation', maxOutputTokens: 8000,
      thinkingLevel: 'high', writer,
    });
    assertEquals(
      bodyWithoutContents(requests[0]),
      await goldenBodyWithoutContents('withContents_streaming_continuation'),
    );
    const golden = JSON.parse(await Deno.readTextFile(
      new URL('withContents_streaming_continuation.json', GOLDEN_DIR),
    ));
    assertEquals(requests[0].url, golden.requests[0].url);
    assertEquals(events, golden.sseEvents);
  });
});

Deno.test('chatModel: ID-correction appendText shape + forced synthesis body', async () => {
  await withFetch(queue(() => jsonResponse(SYNTHESIS_RESP)), async (requests) => {
    const t = model.startTranscript([], 'q');
    model.appendText(t, 'assistant', 'draft <trade-ref id="x"/>');
    model.appendText(t, 'user', 'fix ids');
    assertEquals(geminiContentsOf(t).slice(1), [
      { role: 'model', parts: [{ text: 'draft <trade-ref id="x"/>' }] },
      { role: 'user', parts: [{ text: 'fix ids' }] },
    ]);
    await forceSynthesis(model, t, SYSTEM_PROMPT, TOOLS);
    assertEquals(geminiContentsOf(t).length, 3);
    const sent = requests[0].body as { contents: unknown[] };
    assertEquals(sent.contents[sent.contents.length - 1], {
      role: 'user', parts: [{ text: SYNTHESIS_PROMPT }],
    });
    assertEquals(
      bodyWithoutContents(requests[0]),
      await goldenBodyWithoutContents('withContents_nonstreaming_synthesis_none'),
    );
  });
});

Deno.test('chatModel: Gemini empty-STOP bug surfaces as emptyBug', async () => {
  const { writer } = fakeWriter();
  const empty = [{ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] }];
  await withFetch(queue(() => sseResponse(empty)), async () => {
    const t = model.startTranscript([], 'hi');
    const round = await model.generate(t, {
      system: SYSTEM_PROMPT, tools: TOOLS, phase: 'initial', maxOutputTokens: 8000, writer,
    });
    assert(round.emptyBug);
    assertEquals(round.text, '');
    assertEquals(round.calls, []);
  });
});
