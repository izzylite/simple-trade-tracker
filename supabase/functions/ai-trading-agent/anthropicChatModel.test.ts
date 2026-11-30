// Run with (cwd supabase/functions): DENO_NO_PACKAGE_JSON=1 deno test --no-lock --no-check
//   --allow-env --allow-read --allow-net=registry.npmjs.org
//   ai-trading-agent/anthropicChatModel.test.ts
/**
 * Claude ChatModel: SSE emission per phase, refusal / max_tokens handling,
 * tool-round transcript shape (every tool_use id answered in ONE user
 * message), fork isolation, request-body invariants, provider switch.
 */

import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
// Static import first: sets SUPABASE_URL / GOOGLE_API_KEY / GEMINI_* env.
import {
  HISTORY, IMAGE_RESULT, IMG_URL, PNG_BYTES, SYSTEM_PROMPT, TOOLS, fakeWriter, withFetch,
} from './goldenHarness.ts';
import {
  __setClientForTests, type ClaudeClientLike, type ClaudeMessage,
} from '../_shared/llm/anthropicClient.ts';
import { claudeMessage, withProvider, type Body } from '../_shared/llm/fakeClaudeClient.ts';
import { ANTHROPIC_MODEL } from '../_shared/llm/config.ts';
import type { MessageParam } from '../_shared/llm/anthropicTranslate.ts';

const { getChatModel, missingChatModelKey } = await import('./chatModel.ts');
const { claudeMessagesOf, createAnthropicChatModel, REFUSAL_TEXT } =
  await import('./anthropicChatModel.ts');
const { forceSynthesis, SYNTHESIS_PROMPT } = await import('./toolLoop.ts');
const { DEDUP_SKIP_RESULT } = await import('./functionCallHelpers.ts');

type ChatModelT = ReturnType<typeof createAnthropicChatModel>;
type Reply = { events?: Array<Record<string, unknown>>; message: ClaudeMessage };
type Block = Record<string, unknown>;

const model: ChatModelT = createAnthropicChatModel();
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';
const USAGE = {
  input_tokens: 50, output_tokens: 30, cache_read_input_tokens: 400,
  cache_creation_input_tokens: 100,
};

const thinkingDelta = (thinking: string) => ({
  type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking },
});
const textDelta = (text: string) => ({
  type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text },
});
const thinkingBlock = (thinking: string) => ({ type: 'thinking', thinking, signature: 'sig' });
const textBlock = (text: string) => ({ type: 'text', text, citations: null });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'tool_use', id, name, input,
});

/** Fake client that replays stream events, then resolves the queued final message. */
function streamingClient(replies: Reply[], bodies: Body[], signals: unknown[] = []) {
  let i = 0;
  const client: ClaudeClientLike = {
    beta: {
      messages: {
        stream(body, options) {
          bodies.push(structuredClone(body) as unknown as Body);
          signals.push(options?.signal);
          const reply = replies[i++];
          if (!reply) throw new Error(`unexpected extra Claude call #${i}`);
          return {
            async *[Symbol.asyncIterator]() {
              for (const e of reply.events ?? []) yield e as never;
            },
            finalMessage: () => Promise.resolve(reply.message),
          };
        },
      },
    },
  };
  return client;
}

async function withClient<T>(replies: Reply[], fn: (bodies: Body[]) => Promise<T>): Promise<T> {
  const bodies: Body[] = [];
  __setClientForTests(streamingClient(replies, bodies));
  try {
    return await fn(bodies);
  } finally {
    __setClientForTests(null);
  }
}

function sseEvents(raw: string[]): Array<{ event: string; data: Record<string, unknown> }> {
  return raw.map((chunk) => {
    const [ev, data] = chunk.trim().split('\n');
    return { event: ev.replace('event: ', ''), data: JSON.parse(data.replace('data: ', '')) };
  });
}

function base(phase: 'initial' | 'continuation') {
  return { system: SYSTEM_PROMPT, tools: TOOLS, phase, maxOutputTokens: 8000 };
}

function assertAlternates(messages: MessageParam[]): void {
  assertEquals(messages[0].role, 'user');
  for (let i = 1; i < messages.length; i++) {
    assert(messages[i].role !== messages[i - 1].role, `roles repeat at index ${i}`);
  }
}

/** Every recorded body obeys the claude-sonnet-5-5 request rules. */
function assertRequestRules(bodies: Body[]): void {
  for (const b of bodies) {
    for (const k of ['temperature', 'top_p', 'top_k']) assert(!(k in b), `${k} sent`);
    assertEquals(b.thinking, { type: 'adaptive', display: 'summarized' });
    const choice = b.tool_choice as { type: string } | undefined;
    assert(!choice || choice.type === 'none', `tool_choice ${choice?.type}`);
    const msgs = b.messages as MessageParam[];
    assertEquals(msgs[msgs.length - 1].role, 'user', 'no assistant prefill');
    assertAlternates(msgs);
  }
}

const INITIAL_WITH_CALLS: Reply = {
  events: [thinkingDelta('Plan: '), thinkingDelta('query trades'), textDelta('Let me check.')],
  message: claudeMessage([
    thinkingBlock('Plan: query trades'),
    textBlock('Let me check.'),
    toolUse('toolu_1', 'search_trades', { query: 'EURUSD' }),
  ], 'tool_use', USAGE),
};

Deno.test('anthropic initial: reasoning live, narration → thought_chunk when calls follow',
  async () => {
    await withClient([INITIAL_WITH_CALLS], async (bodies) => {
      const { writer, events } = fakeWriter();
      const t = model.startTranscript(HISTORY, 'Review my EURUSD week');
      const r = await model.generate(t, { ...base('initial'), writer, thinkingLevel: 'high' });
      assertEquals(sseEvents(events), [
        { event: 'reasoning_chunk', data: { text: 'Plan: ' } },
        { event: 'reasoning_chunk', data: { text: 'query trades' } },
        { event: 'thought_chunk', data: { text: 'Let me check.' } },
      ]);
      assertEquals(r.text, 'Let me check.');
      assertEquals(r.calls, [{ name: 'search_trades', args: { query: 'EURUSD' }, id: 'toolu_1' }]);
      assertEquals(r.finishReason, 'TOOL_USE');
      assertEquals(r.emptyBug, undefined);
      assertEquals(r.usage?.promptTokenCount, 550);
      assertEquals(r.usage?.cachedContentTokenCount, 400);
      assertEquals(r.usage?.cacheCreationTokenCount, 100);
      assertEquals(r.raw, INITIAL_WITH_CALLS.message.content);
      assertEquals((bodies[0].output_config as Block).effort, 'high');
      assertEquals((bodies[0].tools as Block[]).map((x) => x.name), TOOLS.map((x) => x.name));
      assert(!('tool_choice' in bodies[0]), 'AUTO omits tool_choice');
      assertRequestRules(bodies);
    });
  });

Deno.test('anthropic initial: text-only answer → one text_chunk at the end', async () => {
  const reply: Reply = {
    events: [thinkingDelta('Hmm'), textDelta('You '), textDelta('won.')],
    message: claudeMessage([thinkingBlock('Hmm'), textBlock('You won.')]),
  };
  await withClient([reply], async () => {
    const { writer, events } = fakeWriter();
    const t = model.startTranscript([], 'hi');
    const r = await model.generate(t, { ...base('initial'), writer });
    assertEquals(sseEvents(events), [
      { event: 'reasoning_chunk', data: { text: 'Hmm' } },
      { event: 'text_chunk', data: { text: 'You won.' } },
    ]);
    assertEquals(r.calls, []);
    assertEquals(r.finishReason, 'STOP');
  });
});

Deno.test('anthropic continuation: text streams live as text_chunk, nothing at the end',
  async () => {
    const reply: Reply = {
      events: [thinkingDelta('ok'), textDelta('A'), textDelta('B')],
      message: claudeMessage([thinkingBlock('ok'), textBlock('AB')]),
    };
    await withClient([reply], async () => {
      const { writer, events } = fakeWriter();
      const t = model.startTranscript([], 'hi');
      const r = await model.generate(t, { ...base('continuation'), writer });
      assertEquals(sseEvents(events), [
        { event: 'reasoning_chunk', data: { text: 'ok' } },
        { event: 'text_chunk', data: { text: 'A' } },
        { event: 'text_chunk', data: { text: 'B' } },
      ]);
      assertEquals(r.text, 'AB');
    });
  });

Deno.test('anthropic refusal: fixed reply, no calls, text_reset only if text streamed',
  async () => {
    const refusal = (events: Array<Record<string, unknown>>): Reply => ({
      events,
      message: claudeMessage([textBlock('partial'), toolUse('t9', 'search_web', {})], 'refusal'),
    });
    await withClient([refusal([textDelta('partial')]), refusal([textDelta('partial')])],
      async () => {
        const initial = fakeWriter();
        const t = model.startTranscript([], 'something bad');
        const r1 = await model.generate(t, { ...base('initial'), writer: initial.writer });
        assertEquals(sseEvents(initial.events), [
          { event: 'text_chunk', data: { text: REFUSAL_TEXT } },
        ]);
        assertEquals(r1.text, REFUSAL_TEXT);
        assertEquals(r1.calls, []);
        assertEquals(r1.finishReason, 'REFUSAL');

        const cont = fakeWriter();
        const r2 = await model.generate(t, { ...base('continuation'), writer: cont.writer });
        assertEquals(sseEvents(cont.events), [
          { event: 'text_chunk', data: { text: 'partial' } },
          { event: 'text_reset', data: {} },
          { event: 'text_chunk', data: { text: REFUSAL_TEXT } },
        ]);
        assertEquals(r2.finishReason, 'REFUSAL');
      });
  });

Deno.test('anthropic max_tokens: truncated tool calls are dropped', async () => {
  const reply: Reply = {
    message: claudeMessage([
      textBlock('Partial answer'),
      toolUse('toolu_x', 'search_web', { query: 'ECB' }),
    ], 'max_tokens'),
  };
  await withClient([reply], async () => {
    const { writer, events } = fakeWriter();
    const t = model.startTranscript([], 'hi');
    const r = await model.generate(t, { ...base('initial'), writer });
    assertEquals(r.calls, []);
    assertEquals(r.finishReason, 'MAX_TOKENS');
    assertEquals(sseEvents(events), [{ event: 'text_chunk', data: { text: 'Partial answer' } }]);
  });
});

const PARALLEL_ROUND = claudeMessage([
  thinkingBlock('Four lookups'),
  toolUse('t1', 'search_trades', { query: 'EURUSD' }),
  toolUse('t2', 'search_trades', { query: 'EURUSD' }),
  toolUse('t3', 'analyze_image', { image_url: IMG_URL }),
  toolUse('t4', 'search_web', { query: 'ECB' }),
], 'tool_use');

function imageFetch(): (url: string) => Response {
  return (url) => {
    if (url === IMG_URL) {
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

/** Drive initial round → tool round (t2 deduped w/o result, t4 skipped). */
async function runToolRound(m: ChatModelT) {
  const t = m.startTranscript(HISTORY, 'Review EURUSD', [{ url: PNG_DATA_URL, mimeType: 'png' }]);
  const first = await m.generate(t, base('initial'));
  await withFetch(imageFetch(), () => m.appendToolRound(t, first, [
    { call: first.calls[0], result: '{"trades":1}', ok: true },
    { call: first.calls[2], result: IMAGE_RESULT, ok: true },
  ]));
  return t;
}

Deno.test('anthropic appendToolRound: ONE user message answers every tool_use id', async () => {
  await withClient([{ message: PARALLEL_ROUND }], async () => {
    const t = await runToolRound(model);
    const msgs = claudeMessagesOf(t);
    assertAlternates(msgs);
    const assistant = msgs[msgs.length - 2];
    assertEquals(assistant, { role: 'assistant', content: PARALLEL_ROUND.content as never });
    const results = msgs[msgs.length - 1].content as unknown as Block[];
    assertEquals(msgs[msgs.length - 1].role, 'user');
    assertEquals(results.map((b) => b.tool_use_id), ['t1', 't2', 't3', 't4']);
    assertEquals(results[0], { type: 'tool_result', tool_use_id: 't1', content: '{"trades":1}' });
    // t2: identical args to t1 → reuses t1's result.
    assertEquals(results[1].content, '{"trades":1}');
    assertEquals(results[1].is_error, undefined);
    // t3: marker stripped, image attached inside the tool_result.
    const t3 = results[2].content as unknown as Block[];
    assertEquals(t3[0], { type: 'text', text: 'IMAGE LOADED SUCCESSFULLY\nFocus: overview' });
    assertEquals((t3[1].source as Block).media_type, 'image/png');
    // t4: never executed → is_error.
    assertEquals(results[3].is_error, true);
    assert(String(results[3].content).startsWith('Error: this tool call was not executed'));
  });
});

Deno.test('anthropic appendToolRound: deduped write keeps loop result + error flag', async () => {
  const round = claudeMessage([
    toolUse('w1', 'manage_note', { action: 'create', title: 'x' }),
    toolUse('w2', 'manage_note', { action: 'create', title: 'x' }),
    toolUse('e1', 'search_web', { query: 'ECB' }),
  ], 'tool_use');
  await withClient([{ message: round }], async () => {
    const t = model.startTranscript([], 'save it');
    const r = await model.generate(t, base('initial'));
    await model.appendToolRound(t, r, [
      { call: r.calls[0], result: 'created', ok: true },
      { call: r.calls[1], result: DEDUP_SKIP_RESULT, ok: true },
      { call: r.calls[2], result: 'Error: timeout', ok: false },
    ]);
    const msgs = claudeMessagesOf(t);
    const results = msgs[msgs.length - 1].content as unknown as Block[];
    assertEquals(results.map((b) => [b.tool_use_id, b.content, b.is_error]), [
      ['w1', 'created', undefined],
      ['w2', DEDUP_SKIP_RESULT, undefined],
      ['e1', 'Error: timeout', true],
    ]);
  });
});

Deno.test('anthropic forced synthesis: fork + NONE leaves the original untouched', async () => {
  const synth: Reply = { message: claudeMessage([textBlock('Final summary.')]) };
  await withClient([{ message: PARALLEL_ROUND }, synth], async (bodies) => {
    const t = await runToolRound(model);
    const before = structuredClone(claudeMessagesOf(t));
    const r = await forceSynthesis(model, t, SYSTEM_PROMPT, TOOLS);
    assertEquals(r.text, 'Final summary.');
    assertEquals(claudeMessagesOf(t), before);

    const body = bodies[1];
    assertEquals(body.tool_choice, { type: 'none' });
    assertEquals((body.output_config as Block).effort, 'low');
    const msgs = body.messages as MessageParam[];
    assertEquals(msgs.length, before.length, 'nudge merged into the tool_result message');
    const last = msgs[msgs.length - 1].content as unknown as Block[];
    assertEquals(last.slice(0, 4).map((b) => b.type), Array(4).fill('tool_result'));
    assertEquals(last[4], { type: 'text', text: SYNTHESIS_PROMPT });
    // Images stay in the current user message on every round.
    const current = msgs[msgs.length - 3].content as unknown as Block[];
    assertEquals(current[0].type, 'image');
    assertRequestRules(bodies);
  });
});

Deno.test('anthropic ID-correction path: assistant + user text keep alternation', async () => {
  const answer: Reply = { message: claudeMessage([textBlock('See <trade-ref id="x"/>')]) };
  const fixed: Reply = { message: claudeMessage([textBlock('Fixed.')]) };
  await withClient([{ message: PARALLEL_ROUND }, answer, fixed], async (bodies) => {
    const t = await runToolRound(model);
    const r = await model.generate(t, base('continuation'));
    model.appendText(t, 'assistant', r.text);
    model.appendText(t, 'user', 'Fix the invalid ids.');
    await model.generate(t, base('continuation'));
    const msgs = bodies[2].messages as MessageParam[];
    assertEquals(msgs.slice(-2), [
      { role: 'assistant', content: 'See <trade-ref id="x"/>' },
      { role: 'user', content: 'Fix the invalid ids.' },
    ]);
    assertRequestRules(bodies);
  });
});

Deno.test('anthropic appendText: same-role merge, empty assistant skipped', () => {
  const t = model.startTranscript([], 'first');
  model.appendText(t, 'assistant', '  ');
  model.appendText(t, 'user', 'second');
  assertEquals(claudeMessagesOf(t), [{
    role: 'user',
    content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] as never,
  }]);
});

Deno.test('anthropic generate: rejects an assistant-final transcript (no prefill)', async () => {
  const t = model.startTranscript([], 'q');
  model.appendText(t, 'assistant', 'a');
  await assertRejects(() => model.generate(t, base('continuation')), Error, 'end with a user');
});

Deno.test('anthropic generate: no writer emits nothing; tools omitted when empty', async () => {
  const bodies: Body[] = [];
  const signals: unknown[] = [];
  __setClientForTests(streamingClient([{
    events: [thinkingDelta('x'), textDelta('y')],
    message: claudeMessage([textBlock('y')]),
  }], bodies, signals));
  try {
    const t = model.startTranscript([], 'q');
    const r = await model.generate(t, { ...base('continuation'), tools: [], mode: 'NONE' });
    assertEquals(r.text, 'y');
    assert(!('tools' in bodies[0]) && !('tool_choice' in bodies[0]));
    assert(signals[0] instanceof AbortSignal, 'abort signal on every call');
  } finally {
    __setClientForTests(null);
  }
});

/** Client whose stream rejects; `abortFirst` simulates our own wall-clock timeout. */
async function generateWithFailingStream(abortFirst: boolean, err: Error) {
  const realTimeout = AbortSignal.timeout;
  if (abortFirst) AbortSignal.timeout = () => AbortSignal.abort();
  __setClientForTests({
    beta: { messages: { stream() { throw err; } } },
  } as unknown as ClaudeClientLike);
  try {
    return await model.generate(model.startTranscript([], 'q'), base('continuation'));
  } finally {
    AbortSignal.timeout = realTimeout;
    __setClientForTests(null);
  }
}

Deno.test('anthropic generate: own timeout → empty TIMEOUT round, not a thrown error', async () => {
  const r = await generateWithFailingStream(true, new Error('Request was aborted.'));
  assertEquals(r, { text: '', calls: [], finishReason: 'TIMEOUT', raw: [] });
});

Deno.test('anthropic generate: genuine API errors still throw', async () => {
  await assertRejects(
    () => generateWithFailingStream(false, new Error('Anthropic API error: 529 - overloaded')),
    Error,
    '529',
  );
});

Deno.test('getChatModel: switches on ORION_LLM_PROVIDER', async () => {
  await withProvider('anthropic', () => {
    const m = getChatModel('google-key');
    assertEquals(
      [m.provider, m.model, m.wallClockBudgetMs],
      ['anthropic', ANTHROPIC_MODEL, 110_000],
    );
    return Promise.resolve();
  });
  await withProvider('gemini', () => {
    assertEquals(getChatModel('google-key').provider, 'gemini');
    return Promise.resolve();
  });
  await withProvider('openai', () => {
    let threw = false;
    try {
      getChatModel('google-key');
    } catch {
      threw = true;
    }
    assert(threw, 'unknown provider must throw');
    return Promise.resolve();
  });
});

Deno.test('missingChatModelKey: ANTHROPIC_API_KEY only required for anthropic', async () => {
  const prev = Deno.env.get('ANTHROPIC_API_KEY');
  Deno.env.delete('ANTHROPIC_API_KEY');
  try {
    await withProvider('gemini', () => Promise.resolve(assertEquals(missingChatModelKey(), null)));
    await withProvider('anthropic', () =>
      Promise.resolve(assertEquals(missingChatModelKey(), 'ANTHROPIC_API_KEY')));
    Deno.env.set('ANTHROPIC_API_KEY', 'k');
    await withProvider('anthropic', () =>
      Promise.resolve(assertEquals(missingChatModelKey(), null)));
    const google = Deno.env.get('GOOGLE_API_KEY')!;
    Deno.env.delete('GOOGLE_API_KEY');
    await withProvider('anthropic', () =>
      Promise.resolve(assertEquals(missingChatModelKey(), 'GOOGLE_API_KEY')));
    Deno.env.set('GOOGLE_API_KEY', google);
  } finally {
    if (prev === undefined) Deno.env.delete('ANTHROPIC_API_KEY');
    else Deno.env.set('ANTHROPIC_API_KEY', prev);
  }
});

Deno.test('anthropic caching: history breakpoint on the last stored message only', async () => {
  const bodies: Body[] = [];
  __setClientForTests(streamingClient([{ message: claudeMessage([textBlock('ok')]) }], bodies));
  try {
    const t = model.startTranscript(
      [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }], 'now',
    );
    await model.generate(t, base('continuation'));
    const msgs = bodies[0].messages as MessageParam[];
    const marked = msgs.flatMap((m, i) =>
      (typeof m.content === 'string' ? [] : m.content ?? [])
        .filter((b) => 'cache_control' in b && b.cache_control).map(() => i));
    assertEquals(marked, [msgs.length - 2], 'exactly one breakpoint, on the last history message');
    assertEquals(msgs[msgs.length - 2].role, 'assistant');
  } finally {
    __setClientForTests(null);
  }
});

Deno.test('anthropic caching: no history → no message breakpoint', async () => {
  const bodies: Body[] = [];
  __setClientForTests(streamingClient([{ message: claudeMessage([textBlock('ok')]) }], bodies));
  try {
    await model.generate(model.startTranscript([], 'first'), base('continuation'));
    const raw = JSON.stringify(bodies[0].messages);
    assert(!raw.includes('cache_control'), 'single new message carries no breakpoint');
  } finally {
    __setClientForTests(null);
  }
});
