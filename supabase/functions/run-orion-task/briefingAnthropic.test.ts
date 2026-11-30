// Run (cwd supabase/functions):
// DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//   --allow-net=registry.npmjs.org run-orion-task/briefingAnthropic.test.ts
import {
  assert,
  assertEquals,
  assertRejects,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { __setClientForTests, type ClaudeMessage } from '../_shared/llm/anthropicClient.ts';
import {
  type Body,
  claudeMessage,
  fakeClaudeClient,
  withProvider,
} from '../_shared/llm/fakeClaudeClient.ts';
import { generateBriefingWithScrape } from './gemini.ts';
import type { BriefingExtraTool } from './briefingTools.ts';

const SYSTEM = 'You write hourly market briefings.';
const USER = 'Recent Market News:\n- https://news.example.com/ecb — ECB holds';
const BRIEFING_JSON =
  '{"significance":"medium","title":"T","briefing_html":"<p>x</p>","briefing_plain":"x"}';

const quoteTool: BriefingExtraTool = {
  declaration: {
    name: 'get_quote',
    description: 'Latest price.',
    parameters: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
    },
  },
  execute: (args) => Promise.resolve(`${args.symbol} 1.0850`),
  maxCalls: 1,
};
const brokenTool: BriefingExtraTool = {
  declaration: {
    name: 'get_calendar',
    description: 'Events.',
    parameters: { type: 'object', properties: {} },
  },
  execute: () => Promise.reject(new Error('upstream 500')),
  maxCalls: 2,
};

const scraper = (url: string) =>
  Promise.resolve(
    url.endsWith('/ecb') ? { url, title: 'ECB holds', text: 'Rates unchanged at 2.0%.' } : null,
  );

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return { type: 'tool_use', id, name, input };
}

const ROUND1_CONTENT = [
  { type: 'thinking', thinking: 'Need the ECB body and a quote.', signature: 'sig-1' },
  { type: 'text', text: 'Fetching.' },
  toolUse('t1', 'scrape_url', { url: 'https://news.example.com/ecb' }),
  toolUse('t2', 'get_quote', { symbol: 'EURUSD' }),
  toolUse('t3', 'get_quote', { symbol: 'GBPUSD' }), // over maxCalls → dropped
  toolUse('t4', 'scrape_url', { url: 'https://news.example.com/fed' }), // scrape fails
  toolUse('t5', 'unknown_tool', {}), // unknown → dropped
  toolUse('t6', 'get_calendar', {}), // tool throws
];

async function runBriefing(replies: ClaudeMessage[], extraTools = [quoteTool, brokenTool]) {
  const bodies: Body[] = [];
  __setClientForTests(fakeClaudeClient(replies, bodies));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error('Gemini must not be called'))) as typeof fetch;
  try {
    const result = await withProvider(
      'anthropic',
      () => generateBriefingWithScrape(SYSTEM, USER, scraper, extraTools),
    );
    return { result, bodies };
  } finally {
    globalThis.fetch = originalFetch;
    __setClientForTests(null);
  }
}

function assertNoForbiddenParams(body: Body): void {
  for (const k of ['temperature', 'top_p', 'top_k']) assert(!(k in body), `${k} must not be sent`);
  const choice = body.tool_choice as { type?: string } | undefined;
  assert(choice?.type !== 'any' && choice?.type !== 'tool', 'forced tool_choice not allowed');
}

type ResultBlock = { type: string; tool_use_id: string; content: unknown; is_error?: boolean };

Deno.test('briefing (anthropic): every tool_use answered once in ONE message', async () => {
  const { result, bodies } = await runBriefing([
    claudeMessage(ROUND1_CONTENT, 'tool_use'),
    claudeMessage([{ type: 'text', text: BRIEFING_JSON }]),
  ]);
  assertEquals(bodies.length, 2);
  const [r1, r2] = bodies;

  // Round 1: tools offered, tool_choice auto (omitted), no structured output yet.
  assertEquals((r1.tools as Array<{ name: string }>).map((t) => t.name), [
    'scrape_url',
    'get_quote',
    'get_calendar',
  ]);
  assert(!('tool_choice' in r1));
  assertEquals(r1.output_config, { effort: 'medium' });
  assertEquals(r1.messages, [{ role: 'user', content: USER }]);
  assertNoForbiddenParams(r1);

  // Round 2: user, assistant echoed unchanged, then exactly one tool_result message.
  const msgs = r2.messages as Array<{ role: string; content: unknown }>;
  assertEquals(msgs.length, 3);
  assertEquals(msgs[0], { role: 'user', content: USER });
  assertEquals(msgs[1], { role: 'assistant', content: ROUND1_CONTENT });
  assertEquals(msgs[2].role, 'user');
  const blocks = msgs[2].content as ResultBlock[];
  assert(blocks.every((b) => b.type === 'tool_result'));
  assertEquals(blocks.map((b) => b.tool_use_id), ['t1', 't2', 't3', 't4', 't5', 't6']);
  const errs = Object.fromEntries(blocks.map((b) => [b.tool_use_id, b.is_error === true]));
  assertEquals(errs, { t1: false, t2: false, t3: true, t4: true, t5: true, t6: true });
  const content = Object.fromEntries(blocks.map((b) => [b.tool_use_id, String(b.content)]));
  assert(content.t1.includes('Rates unchanged at 2.0%.'));
  assertEquals(content.t2, 'EURUSD 1.0850');
  assert(content.t3.includes('limit of 1 get_quote'), content.t3);
  assert(content.t4.includes('https://news.example.com/fed'), content.t4);
  assert(content.t5.includes('unknown tool'), content.t5);
  assert(content.t6.includes('upstream 500'), content.t6);

  // Round 2 forces the answer: tools still declared, tool_choice none, JSON schema.
  assertEquals(r2.tools, r1.tools);
  assertEquals(r2.tool_choice, { type: 'none' });
  const oc = r2.output_config as { effort: string; format: { type: string; schema: Body } };
  assertEquals(oc.effort, 'medium');
  assertEquals(oc.format.type, 'json_schema');
  assertEquals(oc.format.schema.additionalProperties, false);
  assertNoForbiddenParams(r2);

  assertEquals(result, {
    json: BRIEFING_JSON,
    scrapedUrls: ['https://news.example.com/ecb'],
    scrapedUrlsFailed: ['https://news.example.com/fed'],
    extraToolCalls: [
      { name: 'get_quote', args: { symbol: 'EURUSD' } },
      { name: 'get_calendar', args: {} },
    ],
  });
});

Deno.test('briefing (anthropic): no tool calls → schema-only structured call', async () => {
  const { result, bodies } = await runBriefing([
    claudeMessage([{ type: 'text', text: 'Nothing to fetch.' }]),
    claudeMessage([{ type: 'text', text: BRIEFING_JSON }]),
  ]);
  assertEquals(bodies.length, 2);
  const r2 = bodies[1];
  assert(!('tools' in r2), 'schema-only call has no tools');
  assertEquals(r2.tool_choice, { type: 'none' });
  assertEquals(r2.messages, [{ role: 'user', content: USER }]);
  const oc = r2.output_config as { effort: string; format: { type: string } };
  assertEquals(oc.effort, 'medium');
  assertEquals(oc.format.type, 'json_schema');
  assertNoForbiddenParams(r2);
  assertEquals(result, {
    json: BRIEFING_JSON,
    scrapedUrls: [],
    scrapedUrlsFailed: [],
    extraToolCalls: [],
  });
});

Deno.test('briefing (anthropic): refusal in round 1 throws, no round 2', async () => {
  const bodies: Body[] = [];
  __setClientForTests(fakeClaudeClient([claudeMessage([], 'refusal')], bodies));
  try {
    const err = await assertRejects(() =>
      withProvider('anthropic', () => generateBriefingWithScrape(SYSTEM, USER, scraper))
    );
    assert((err as Error).message.includes('refused'), (err as Error).message);
    assertEquals(bodies.length, 1);
  } finally {
    __setClientForTests(null);
  }
});

Deno.test('briefing (anthropic): refusal in round 2 throws', async () => {
  const err = await assertRejects(() =>
    runBriefing([
      claudeMessage(ROUND1_CONTENT.slice(0, 3), 'tool_use'),
      claudeMessage([], 'refusal'),
    ])
  );
  assert((err as Error).message.includes('round 2'), (err as Error).message);
});
