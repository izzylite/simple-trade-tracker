// Run with: deno test --allow-env supabase/functions/_shared/llm/anthropicClient.test.ts

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import {
  __setClientForTests,
  type ClaudeClientLike,
  type ClaudeMessage,
  type ClaudeRequest,
  streamClaude,
} from "./anthropicClient.ts";
import { ANTHROPIC_MODEL, CLAUDE_MAX_TOKENS } from "./config.ts";

type Captured = { body: Record<string, unknown>; options?: { signal?: AbortSignal } };

const FINAL = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-5',
  content: [{ type: 'text', text: 'Hello', citations: null }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
} as unknown as ClaudeMessage;

const EVENTS = [
  { type: 'message_start' },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'x' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } },
  { type: 'message_stop' },
];

function fakeClient(captured: Captured[], fail?: unknown): ClaudeClientLike {
  return {
    beta: {
      messages: {
        stream(body, options) {
          captured.push({ body: body as unknown as Record<string, unknown>, options });
          return {
            async *[Symbol.asyncIterator]() {
              if (fail) throw fail;
              for (const e of EVENTS) yield e as never;
            },
            finalMessage: () => Promise.resolve(FINAL),
          };
        },
      },
    },
  };
}

const BASE: ClaudeRequest = {
  system: 'You are Orion.',
  messages: [{ role: 'user', content: 'hi' }],
  effort: 'medium',
};

async function run(req: ClaudeRequest, fail?: unknown) {
  const captured: Captured[] = [];
  __setClientForTests(fakeClient(captured, fail));
  try {
    const result = await streamClaude(req);
    return { body: captured[0].body, result };
  } finally {
    __setClientForTests(null);
  }
}

function assertForbiddenAbsent(body: Record<string, unknown>): void {
  for (const k of ['temperature', 'top_p', 'top_k']) assert(!(k in body), `${k} must not be sent`);
  const thinking = body.thinking as Record<string, unknown>;
  assert(thinking.type !== 'disabled', 'thinking disabled must not be sent');
  assert(!('budget_tokens' in thinking), 'budget_tokens must not be sent');
  const choice = body.tool_choice as { type?: string } | undefined;
  assert(choice?.type !== 'any' && choice?.type !== 'tool', 'forced tool_choice not allowed');
}

Deno.test("streamClaude: base request shape", async () => {
  const { body, result } = await run(BASE);
  assertEquals(result, FINAL);
  assertEquals(body.model, ANTHROPIC_MODEL);
  assertEquals(body.max_tokens, CLAUDE_MAX_TOKENS);
  assertEquals(body.system, [
    { type: 'text', text: 'You are Orion.', cache_control: { type: 'ephemeral' } },
  ]);
  assertEquals(body.cache_control, { type: 'ephemeral' });
  assertEquals(body.thinking, { type: 'adaptive', display: 'summarized' });
  assertEquals(body.output_config, { effort: 'medium' });
  assertEquals(body.betas, ['server-side-fallback-2026-07-01']);
  assertEquals(body.fallbacks, 'default');
  assertEquals(body.messages, BASE.messages);
  assert(!('tools' in body), 'empty tools omitted');
  assert(!('tool_choice' in body), 'auto tool_choice omitted');
  assertForbiddenAbsent(body);
});

Deno.test("streamClaude: tools, tool_choice none, json schema, maxTokens", async () => {
  const tool = { name: 't', description: 'd', input_schema: { type: 'object' as const } };
  const schema = { type: 'object', properties: {}, additionalProperties: false, required: [] };
  const { body } = await run({
    ...BASE,
    tools: [tool],
    toolChoice: 'none',
    effort: 'high',
    jsonSchema: schema,
    maxTokens: 1000,
  });
  assertEquals(body.tools, [tool]);
  assertEquals(body.tool_choice, { type: 'none' });
  assertEquals(body.output_config, { effort: 'high', format: { type: 'json_schema', schema } });
  assertEquals(body.max_tokens, 1000);
  assertForbiddenAbsent(body);
});

Deno.test("streamClaude: toolChoice auto and empty tools are omitted", async () => {
  const { body } = await run({ ...BASE, tools: [], toolChoice: 'auto' });
  assert(!('tools' in body));
  assert(!('tool_choice' in body));
});

Deno.test("streamClaude: hooks receive text and thinking deltas; signal forwarded", async () => {
  const captured: Captured[] = [];
  __setClientForTests(fakeClient(captured));
  const text: string[] = [];
  const thinking: string[] = [];
  const signal = new AbortController().signal;
  try {
    await streamClaude(BASE, {
      onText: (d) => text.push(d),
      onThinking: (d) => thinking.push(d),
    }, signal);
  } finally {
    __setClientForTests(null);
  }
  assertEquals(text, ['Hel', 'lo']);
  assertEquals(thinking, ['Plan']);
  assertEquals(captured[0].options?.signal, signal);
});

Deno.test("streamClaude: SDK API errors are wrapped with status, body and cause", async () => {
  const body = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  const sdkErr = Anthropic.APIError.generate(529, body, undefined, new Headers());
  const err = await assertRejects(() => run(BASE, sdkErr));
  assertInstanceOf(err, Error);
  assertEquals(err.message, `Anthropic API error: 529 - ${JSON.stringify(body)}`);
  assertEquals(err.cause, sdkErr);
});

Deno.test("streamClaude: non-SDK errors pass through unchanged", async () => {
  const plain = new TypeError('bug');
  const err = await assertRejects(() => run(BASE, plain));
  assertEquals(err, plain);
});

Deno.test("streamClaude: missing ANTHROPIC_API_KEY throws a clear error", async () => {
  const prev = Deno.env.get('ANTHROPIC_API_KEY');
  Deno.env.delete('ANTHROPIC_API_KEY');
  __setClientForTests(null);
  try {
    const err = await assertRejects(() => streamClaude(BASE));
    assertInstanceOf(err, Error);
    assert(err.message.includes('ANTHROPIC_API_KEY'));
  } finally {
    if (prev !== undefined) Deno.env.set('ANTHROPIC_API_KEY', prev);
  }
});

Deno.test("streamClaude: system array → one cached block per part, empties dropped", async () => {
  const { body } = await run({ ...BASE, system: ['STATIC', '', 'PER-USER'] });
  assertEquals(body.system, [
    { type: 'text', text: 'STATIC', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'PER-USER', cache_control: { type: 'ephemeral' } },
  ]);
});

Deno.test("streamClaude: more than 2 system blocks is refused (breakpoint budget)", async () => {
  await assertRejects(() => run({ ...BASE, system: ['a', 'b', 'c'] }), Error, 'at most 2');
});
