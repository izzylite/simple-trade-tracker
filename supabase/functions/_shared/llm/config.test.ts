// Run with: deno test --allow-env supabase/functions/_shared/llm/config.test.ts

import { assertEquals, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  activeModel,
  ANTHROPIC_MODEL,
  CLAUDE_MAX_TOKENS,
  effortFor,
  getLlmProvider,
} from "./config.ts";

function withProvider(value: string | undefined, fn: () => void): void {
  const prev = Deno.env.get('ORION_LLM_PROVIDER');
  if (value === undefined) Deno.env.delete('ORION_LLM_PROVIDER');
  else Deno.env.set('ORION_LLM_PROVIDER', value);
  try {
    fn();
  } finally {
    if (prev === undefined) Deno.env.delete('ORION_LLM_PROVIDER');
    else Deno.env.set('ORION_LLM_PROVIDER', prev);
  }
}

Deno.test("getLlmProvider: defaults to gemini when unset", () => {
  withProvider(undefined, () => assertEquals(getLlmProvider(), 'gemini'));
});

Deno.test("getLlmProvider: reads env at call time", () => {
  withProvider('anthropic', () => assertEquals(getLlmProvider(), 'anthropic'));
  withProvider('gemini', () => assertEquals(getLlmProvider(), 'gemini'));
  withProvider(' Anthropic ', () => assertEquals(getLlmProvider(), 'anthropic'));
});

Deno.test("getLlmProvider: unknown value throws", () => {
  withProvider('openai', () => {
    assertThrows(() => getLlmProvider(), Error, 'ORION_LLM_PROVIDER');
  });
});

Deno.test("ANTHROPIC_MODEL: defaults to claude-sonnet-5-5", () => {
  assertEquals(ANTHROPIC_MODEL, Deno.env.get('ANTHROPIC_MODEL') ?? 'claude-sonnet-5-5');
});

Deno.test("activeModel: follows provider", () => {
  const gemini = Deno.env.get('GEMINI_MODEL') ?? 'gemini-2.5-flash';
  withProvider('gemini', () => assertEquals(activeModel(), gemini));
  withProvider('anthropic', () => assertEquals(activeModel(), ANTHROPIC_MODEL));
});

Deno.test("effortFor: maps thinking levels", () => {
  assertEquals(effortFor(), 'medium');
  assertEquals(effortFor('minimal'), 'low');
  assertEquals(effortFor('low'), 'low');
  assertEquals(effortFor('medium'), 'medium');
  assertEquals(effortFor('high'), 'high');
});

Deno.test("CLAUDE_MAX_TOKENS is 32000", () => {
  assertEquals(CLAUDE_MAX_TOKENS, 32000);
});
