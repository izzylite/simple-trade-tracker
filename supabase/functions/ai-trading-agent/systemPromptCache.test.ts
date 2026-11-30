// Run with: deno test --allow-env supabase/functions/ai-trading-agent/systemPromptCache.test.ts
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { buildSecureSystemPrompt, splitSystemPromptForCache } from './systemPrompt.ts';

Deno.test('split: static prefix identical across users; parts rejoin to the original', () => {
  const a = buildSecureSystemPrompt('uid-QX7Z-a', 'cal-QX7Z');
  const b = buildSecureSystemPrompt('uid-QX7Z-b');
  const [staticA, dynA] = splitSystemPromptForCache(a);
  const [staticB, dynB] = splitSystemPromptForCache(b);
  assertEquals(staticA, staticB, 'shared cache prefix must not vary per user');
  assert(dynA.includes('uid-QX7Z-a') && !staticA.includes('uid-QX7Z'));
  assertEquals(`${staticA}\n${dynA}`, a);
  assertEquals(`${staticB}\n${dynB}`, b);
});

Deno.test('split: foreign prompts stay whole', () => {
  assertEquals(splitSystemPromptForCache('Reply with JSON.'), ['Reply with JSON.']);
});
