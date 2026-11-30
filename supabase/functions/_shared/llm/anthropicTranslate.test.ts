// Run with: deno test --allow-env supabase/functions/_shared/llm/anthropicTranslate.test.ts

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type ContentBlock,
  type ClaudeUsage,
  extractCalls,
  extractText,
  historyToMessages,
  normalizeStop,
  normalizeUsage,
  toClaudeTools,
  toolResultMessage,
  toStrictJsonSchema,
} from "./anthropicTranslate.ts";

const PNG = 'data:image/png;base64,AAAA';
const JPEG = 'data:image/jpeg;base64,BBBB';

Deno.test("toClaudeTools: parameters become input_schema, order kept", () => {
  const params = {
    type: 'object' as const,
    properties: { q: { type: 'string' } },
    required: ['q'],
  };
  const tools = toClaudeTools([
    { name: 'a', description: 'A', parameters: params },
    { name: 'b', description: 'B', parameters: { type: 'object', properties: {} } },
  ]);
  assertEquals(tools.map((t) => t.name), ['a', 'b']);
  assertEquals(tools[0], { name: 'a', description: 'A', input_schema: params });
});

Deno.test("historyToMessages: plain history + message", () => {
  const msgs = historyToMessages(
    [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    'how?',
  );
  assertEquals(msgs, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'how?' },
  ]);
});

Deno.test("historyToMessages: merges consecutive same-role turns", () => {
  const msgs = historyToMessages(
    [
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' },
      { role: 'assistant', content: 'c' },
      { role: 'assistant', content: 'd' },
      { role: 'user', content: 'e' },
    ],
    'f',
  );
  assertEquals(msgs, [
    { role: 'user', content: 'a\n\nb' },
    { role: 'assistant', content: 'c\n\nd' },
    { role: 'user', content: 'e\n\nf' },
  ]);
});

Deno.test("historyToMessages: stub user turn when history starts with assistant", () => {
  const msgs = historyToMessages([{ role: 'assistant', content: 'reminder fired' }], 'ok');
  assertEquals(msgs.length, 3);
  assertEquals(msgs[0].role, 'user');
  assertEquals(typeof msgs[0].content === 'string' && msgs[0].content.length > 0, true);
  assertEquals(msgs[1], { role: 'assistant', content: 'reminder fired' });
});

Deno.test("historyToMessages: empty user text → (empty); empty assistant dropped", () => {
  const msgs = historyToMessages(
    [{ role: 'user', content: '' }, { role: 'assistant', content: '  ' }],
    '',
  );
  assertEquals(msgs, [{ role: 'user', content: '(empty)' }]);
});

Deno.test("historyToMessages: images first, empty text → [image], bad types skipped", () => {
  const msgs = historyToMessages([], '', [PNG, 'data:image/bmp;base64,CCCC', 'nope', JPEG]);
  assertEquals(msgs, [{
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
      { type: 'text', text: '[image]' },
    ],
  }]);
});

Deno.test("historyToMessages: only unsupported images → plain string content", () => {
  const msgs = historyToMessages([], 'look', ['data:image/svg+xml;base64,AAAA']);
  assertEquals(msgs, [{ role: 'user', content: 'look' }]);
});

Deno.test("toolResultMessage: one user message, all results, is_error + image", () => {
  const msg = toolResultMessage([
    { id: 't1', name: 'a', result: '{"ok":1}', ok: true },
    { id: 't2', name: 'b', result: 'boom', ok: false },
    {
      id: 't3',
      name: 'c',
      result: 'chart',
      ok: true,
      image: { mediaType: 'image/png', base64: 'ZZ' },
    },
  ]);
  assertEquals(msg, {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 't1', content: '{"ok":1}' },
      { type: 'tool_result', tool_use_id: 't2', content: 'boom', is_error: true },
      {
        type: 'tool_result',
        tool_use_id: 't3',
        content: [
          { type: 'text', text: 'chart' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'ZZ' } },
        ],
      },
    ],
  });
});

const CONTENT = [
  { type: 'thinking', thinking: 'hmm', signature: 's' },
  { type: 'text', text: 'Hello ', citations: null },
  { type: 'tool_use', id: 'tu1', name: 'search', input: { q: 'EURUSD' } },
  { type: 'text', text: 'world', citations: null },
  { type: 'tool_use', id: 'tu2', name: 'noargs', input: null },
] as unknown as ContentBlock[];

Deno.test("extractCalls: tool_use blocks → calls", () => {
  assertEquals(extractCalls(CONTENT), [
    { id: 'tu1', name: 'search', args: { q: 'EURUSD' } },
    { id: 'tu2', name: 'noargs', args: {} },
  ]);
});

Deno.test("extractText: concatenates text blocks only", () => {
  assertEquals(extractText(CONTENT), 'Hello world');
  assertEquals(extractText([]), '');
});

Deno.test("toStrictJsonSchema: nested objects + array items, deep copy", () => {
  const input = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      meta: { type: 'object', properties: { n: { type: 'number' } } },
      list: {
        type: 'array',
        items: { type: 'object', properties: { tag: { type: 'string', enum: ['a'] } } },
      },
      choice: { anyOf: [{ type: 'object', properties: { x: { type: 'string' } } }] },
    },
    required: ['title'],
  };
  const snapshot = structuredClone(input);
  const out = toStrictJsonSchema(input);
  assertEquals(input, snapshot);
  assertEquals(out, {
    type: 'object',
    properties: {
      title: { type: 'string' },
      meta: {
        type: 'object',
        properties: { n: { type: 'number' } },
        additionalProperties: false,
        required: ['n'],
      },
      list: {
        type: 'array',
        items: {
          type: 'object',
          properties: { tag: { type: 'string', enum: ['a'] } },
          additionalProperties: false,
          required: ['tag'],
        },
      },
      choice: {
        anyOf: [{
          type: 'object',
          properties: { x: { type: 'string' } },
          additionalProperties: false,
          required: ['x'],
        }],
      },
    },
    required: ['title'],
    additionalProperties: false,
  });
});

Deno.test("toStrictJsonSchema: property named like a keyword is not mangled", () => {
  const out = toStrictJsonSchema({
    type: 'object',
    properties: { properties: { type: 'string' }, type: { type: 'string' } },
  });
  assertEquals(out.properties, { properties: { type: 'string' }, type: { type: 'string' } });
  assertEquals(out.required, ['properties', 'type']);
});

Deno.test("toStrictJsonSchema: overrides additionalProperties true", () => {
  const out = toStrictJsonSchema({ type: 'object', properties: {}, additionalProperties: true });
  assertEquals(out, { type: 'object', properties: {}, additionalProperties: false, required: [] });
});

Deno.test("normalizeUsage: Gemini-shaped totals", () => {
  const usage = {
    input_tokens: 100,
    output_tokens: 40,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 200,
  } as unknown as ClaudeUsage;
  assertEquals(normalizeUsage(usage, 'claude-sonnet-5-5'), {
    promptTokenCount: 1300,
    cachedContentTokenCount: 1000,
    candidatesTokenCount: 40,
    thoughtsTokenCount: 0,
    totalTokenCount: 1340,
    cacheCreationTokenCount: 200,
    model: 'claude-sonnet-5-5',
  });
});

Deno.test("normalizeUsage: null cache fields → 0", () => {
  const usage = {
    input_tokens: 5,
    output_tokens: 1,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
  } as unknown as ClaudeUsage;
  const n = normalizeUsage(usage, 'm');
  assertEquals([n.promptTokenCount, n.cachedContentTokenCount, n.cacheCreationTokenCount], [
    5,
    0,
    0,
  ]);
});

Deno.test("normalizeStop: maps stop reasons", () => {
  assertEquals(normalizeStop('end_turn'), 'STOP');
  assertEquals(normalizeStop('stop_sequence'), 'STOP');
  assertEquals(normalizeStop('max_tokens'), 'MAX_TOKENS');
  assertEquals(normalizeStop('model_context_window_exceeded'), 'MAX_TOKENS');
  assertEquals(normalizeStop('refusal'), 'REFUSAL');
  assertEquals(normalizeStop('tool_use'), 'TOOL_USE');
  assertEquals(normalizeStop('pause_turn'), 'PAUSE_TURN');
  assertEquals(normalizeStop(null), 'UNKNOWN');
});
