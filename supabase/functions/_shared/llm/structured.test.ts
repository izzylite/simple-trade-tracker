// Run (cwd supabase/functions):
// DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//   --allow-net=registry.npmjs.org _shared/llm/structured.test.ts
import {
  assert,
  assertEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { __setClientForTests } from './anthropicClient.ts';
import { generateStructuredJson, type StructuredJsonParams } from './structured.ts';
import { type Body, claudeMessage, fakeClaudeClient, withProvider } from './fakeClaudeClient.ts';
import type { ClaudeMessage } from './anthropicClient.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['pass', 'fail'] },
    items: {
      type: 'array',
      items: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    },
  },
  required: ['status', 'items'],
};

const PARAMS: StructuredJsonParams = {
  system: 'You audit things.',
  prompt: 'Audit this.',
  schema: SCHEMA,
  maxOutputTokens: 2048,
};

async function runClaude(params: StructuredJsonParams, reply: ClaudeMessage) {
  const bodies: Body[] = [];
  __setClientForTests(fakeClaudeClient([reply], bodies));
  try {
    const result = await withProvider('anthropic', () => generateStructuredJson(params));
    return { result, body: bodies[0] };
  } finally {
    __setClientForTests(null);
  }
}

Deno.test('structured (anthropic): strict schema, tool_choice none, low effort', async () => {
  const reply = claudeMessage([
    { type: 'thinking', thinking: 'hmm', signature: 's' },
    { type: 'text', text: '{"status":"pass",' },
    { type: 'text', text: '"items":[]}' },
  ]);
  const { result, body } = await runClaude(PARAMS, reply);

  assertEquals(result.text, '{"status":"pass","items":[]}');
  assertEquals(body.messages, [{ role: 'user', content: 'Audit this.' }]);
  assertEquals(body.tool_choice, { type: 'none' });
  assert(!('tools' in body), 'no tools on a structured call');
  for (const k of ['temperature', 'top_p', 'top_k']) assert(!(k in body), `${k} must not be sent`);

  const oc = body.output_config as { effort: string; format: { type: string; schema: Body } };
  assertEquals(oc.effort, 'low');
  assertEquals(oc.format.type, 'json_schema');
  assertEquals(oc.format.schema.additionalProperties, false);
  const items = (oc.format.schema.properties as Body).items as { items: Body };
  assertEquals(items.items.additionalProperties, false, 'nested objects made strict too');
  assert(!('additionalProperties' in SCHEMA), 'caller schema not mutated');
  // Gemini maxOutputTokens is NOT applied to Claude (adaptive thinking counts against it).
  assertEquals(body.max_tokens, 32000);
});

Deno.test('structured (anthropic): effort override + normalised usage', async () => {
  const reply = claudeMessage([{ type: 'text', text: '{}' }], 'end_turn', {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 7,
  });
  const { result, body } = await runClaude({ ...PARAMS, effort: 'medium' }, reply);
  assertEquals((body.output_config as Body).effort, 'medium');
  assertEquals(result.usage, {
    promptTokenCount: 117,
    cachedContentTokenCount: 100,
    candidatesTokenCount: 5,
    thoughtsTokenCount: 0,
    totalTokenCount: 122,
    cacheCreationTokenCount: 7,
    model: 'claude-sonnet-5-5',
  });
});

Deno.test('structured (anthropic): refusal throws a clear error', async () => {
  const reply = claudeMessage([{ type: 'text', text: '' }], 'refusal');
  const err = await assertRejects(() => runClaude(PARAMS, reply));
  assert((err as Error).message.includes('refused'), (err as Error).message);
});

Deno.test('structured (anthropic): max_tokens truncation throws', async () => {
  const reply = claudeMessage([{ type: 'text', text: '{"status":' }], 'max_tokens');
  const err = await assertRejects(() => runClaude(PARAMS, reply));
  assert((err as Error).message.includes('max_tokens'), (err as Error).message);
});

Deno.test('structured (gemini): passes caller params to callGemini', async () => {
  const original = globalThis.fetch;
  const prevKey = Deno.env.get('GOOGLE_API_KEY');
  Deno.env.set('GOOGLE_API_KEY', 'test-key');
  let sent: Body | undefined;
  const usage = { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 };
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    const parts = [{ text: '{"status":"pass","items":[]}' }];
    return Promise.resolve(new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: usage,
    })));
  }) as typeof fetch;
  try {
    const result = await withProvider('gemini', () => generateStructuredJson(PARAMS));
    assertEquals(result, { text: '{"status":"pass","items":[]}', usage });
    assertEquals(sent?.systemInstruction, { parts: [{ text: 'You audit things.' }] });
    assertEquals(sent?.contents, [{ role: 'user', parts: [{ text: 'Audit this.' }] }]);
    const gen = sent?.generationConfig as Body;
    assertEquals(gen.responseSchema, SCHEMA, 'Gemini gets the schema untouched');
    assertEquals(gen.maxOutputTokens, 2048);
  } finally {
    globalThis.fetch = original;
    if (prevKey === undefined) Deno.env.delete('GOOGLE_API_KEY');
    else Deno.env.set('GOOGLE_API_KEY', prevKey);
  }
});
