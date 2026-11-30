// Run with: deno test --allow-env supabase/functions/_shared/geminiCost.test.ts
//
// Hand-computed expectations. Claude prices ($/MTok): sonnet in 2 / read 0.10 /
// write 2.50 / out 10; opus 4 / 0.20 / 5 / 20. Reference Gemini 2.5 flash:
// in 0.30 / out 2.50. Gemini golden lines were captured from the estimator
// BEFORE Claude support was added (regression guard).

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  estimateTurnCost,
  formatCostLine,
  geminiEquivalentTokens,
  type UsageRound,
} from './geminiCost.ts';

const GEMINI_ROUNDS: UsageRound[] = [
  {
    promptTokenCount: 12000, cachedContentTokenCount: 8000,
    candidatesTokenCount: 150, thoughtsTokenCount: 400,
  },
  {
    promptTokenCount: 15500, cachedContentTokenCount: 12000,
    candidatesTokenCount: 90, thoughtsTokenCount: 200,
  },
  { promptTokenCount: '18000', candidatesTokenCount: '700' },
  { promptTokenCount: 17000, candidatesTokenCount: 30 },
];

// Sonnet round 1: input 1000 + cache read 20000 + cache write 3000 = 24000 prompt.
const SONNET_R1: UsageRound = {
  promptTokenCount: 24000, cachedContentTokenCount: 20000, cacheCreationTokenCount: 3000,
  candidatesTokenCount: 500, thoughtsTokenCount: 0, model: 'claude-sonnet-5-5',
};
// Round 2 (cache warm): reads whole prior prompt, writes 3000 new tool-result
// tokens, 200 uncached trailing input. Prompt 27200, delta 3200.
const SONNET_R2: UsageRound = {
  promptTokenCount: 27200, cachedContentTokenCount: 24000, cacheCreationTokenCount: 3000,
  candidatesTokenCount: 400, thoughtsTokenCount: 0, model: 'claude-sonnet-5-5',
};

Deno.test('Gemini regression: estimateTurnCost/formatCostLine unchanged', () => {
  const golden: Record<string, string> = {
    'gemini-2.5-flash': '[USAGE_DOLLARS] model=gemini-2.5-flash fresh=10000 cached=8000 ' +
      'output=1570 usd=$0.0075 (rates per 1M: in=$0.3 cached=$0.075 out=$2.5)',
    'gemini-3-pro-preview': '[USAGE_DOLLARS] model=gemini-3-pro-preview fresh=10000 ' +
      'cached=8000 output=1570 usd=$0.0303 (rates per 1M: in=$1.5 cached=$0.15 out=$9)',
    'unknown-model': '[USAGE_DOLLARS] model=unknown-model fresh=10000 cached=8000 ' +
      'output=1570 usd=$0.0303 (rates per 1M: in=$1.5 cached=$0.15 out=$9)',
  };
  for (const [model, line] of Object.entries(golden)) {
    const c = estimateTurnCost(GEMINI_ROUNDS, model);
    assertEquals(formatCostLine(c), line);
    assertEquals(c.cacheWriteTokens, 0);
  }
  const flash = estimateTurnCost(GEMINI_ROUNDS, 'gemini-2.5-flash');
  assertEquals(flash.freshInputTokens, 10000);
  assertEquals(flash.cachedInputTokens, 8000);
  assertEquals(flash.outputTokens, 1570);
  assertEquals(flash.usd, 0.0075);
});

Deno.test('Claude: single Sonnet round costed exactly with cache read + write', () => {
  // 1000×2 + 20000×0.10 + 3000×2.50 + 500×10 = 16500 µ$ = $0.0165
  const c = estimateTurnCost([SONNET_R1], 'claude-sonnet-5-5');
  assertEquals(c.freshInputTokens, 1000);
  assertEquals(c.cachedInputTokens, 20000);
  assertEquals(c.cacheWriteTokens, 3000);
  assertEquals(c.outputTokens, 500);
  assertEquals(c.usd, 0.0165);
  assertEquals(
    formatCostLine(c),
    '[USAGE_DOLLARS] model=claude-sonnet-5-5 fresh=1000 cached=20000 cacheWrite=3000 ' +
      'output=500 usd=$0.0165 (rates per 1M: in=$2 cached=$0.1 cacheWrite=$2.5 out=$10)',
  );
});

Deno.test('Claude: each round priced by its own model (server-side fallback)', () => {
  // R2 served by opus: 200×4 + 24000×0.20 + 3000×5 + 400×20 = 28600 µ$.
  const opusR2 = { ...SONNET_R2, model: 'claude-opus-5-5' };
  const c = estimateTurnCost([SONNET_R1, opusR2], 'claude-sonnet-5-5');
  assertEquals(c.usd, 0.0451); // 0.0165 + 0.0286
  assertEquals(c.freshInputTokens, 1200);
  assertEquals(c.cachedInputTokens, 44000);
  assertEquals(c.cacheWriteTokens, 6000);
  assertEquals(c.outputTokens, 900);
});

Deno.test('Claude round without model field falls back to the passed model', () => {
  const { model: _m, ...noModel } = SONNET_R1;
  assertEquals(estimateTurnCost([noModel], 'claude-opus-5-5').usd, 0.033); // 2× sonnet
});

Deno.test('geminiEquivalentTokens: first round bills every component at its weight', () => {
  // delta = whole prompt. (1000×2 + 20000×0.10 + 3000×2.5)/0.30 + 500×10/2.5
  //   = 11500/0.3 + 2000 = 40333.33 → 40334
  assertEquals(geminiEquivalentTokens(SONNET_R1, 24000, 'gemini-2.5-flash'), 40334);
});

Deno.test('geminiEquivalentTokens: multi-round delta, warm cache', () => {
  // delta 3200 → newWrite 3000, newFresh 200, reSent 24000 (= cache read).
  // (200×2 + 24000×0.10 + 3000×2.5)/0.30 + 400×10/2.5 = 34333.33 + 1600 → 35934
  assertEquals(geminiEquivalentTokens(SONNET_R2, 27200 - 24000, 'gemini-2.5-flash'), 35934);
});

Deno.test('geminiEquivalentTokens: cache miss does not re-bill prefix at full price', () => {
  // All 27200 tokens came back as plain input. Only the 3200 delta is billed at
  // the input weight; the 24000 re-sent prefix at the cache-read weight.
  // (3200×2 + 24000×0.10)/0.30 + 1600 = 29333.33 + 1600 → 30934
  const miss: UsageRound = {
    promptTokenCount: 27200, cachedContentTokenCount: 0, cacheCreationTokenCount: 0,
    candidatesTokenCount: 400, model: 'claude-sonnet-5-5',
  };
  assertEquals(geminiEquivalentTokens(miss, 3200, 'gemini-2.5-flash'), 30934);
});

Deno.test('geminiEquivalentTokens: mid-turn cache re-write caps write at the delta', () => {
  // Whole prompt re-written (e.g. TTL lapse): newWrite 3200, reSent 24000.
  // (3200×2.5 + 24000×0.10)/0.30 + 1600 = 34666.67 + 1600 → 36267
  const rewrite: UsageRound = {
    promptTokenCount: 27200, cachedContentTokenCount: 0, cacheCreationTokenCount: 27200,
    candidatesTokenCount: 400, model: 'claude-sonnet-5-5',
  };
  assertEquals(geminiEquivalentTokens(rewrite, 3200, 'gemini-2.5-flash'), 36267);
});

Deno.test('geminiEquivalentTokens: zero delta bills prefix at read weight + output', () => {
  // (27200 prompt all re-sent: 24000 read + 3000 write + 200 input) × 0.10/0.30
  //   = 9066.67 + 1600 → 10667
  assertEquals(geminiEquivalentTokens(SONNET_R2, 0, 'gemini-2.5-flash'), 10667);
});

Deno.test('geminiEquivalentTokens: float noise does not bump exact integers', () => {
  // 3 × 2 / 0.3 = 20.000000000000004 in IEEE754; must bill 20.
  const u: UsageRound = {
    promptTokenCount: 3, cachedContentTokenCount: 0, cacheCreationTokenCount: 0,
    candidatesTokenCount: 0, model: 'claude-sonnet-5-5',
  };
  assertEquals(geminiEquivalentTokens(u, 3, 'gemini-2.5-flash'), 20);
});

Deno.test('geminiEquivalentTokens: unknown reference Gemini model uses default row', () => {
  // Default row in 1.50 / out 9: 11500/1.5 + 5000/9 = 7666.67 + 555.56 → 8223
  assertEquals(geminiEquivalentTokens(SONNET_R1, 24000, 'gemini-nope'), 8223);
});

Deno.test('unknown Claude model → Sonnet row, warned once; dated id → base row', () => {
  const warn = console.warn;
  let warnings = 0;
  console.warn = () => { warnings++; };
  try {
    const unknown = { ...SONNET_R1, model: 'claude-mystery-9' };
    assertEquals(geminiEquivalentTokens(unknown, 24000, 'gemini-2.5-flash'), 40334);
    assertEquals(estimateTurnCost([unknown], 'claude-mystery-9').usd, 0.0165);
    assertEquals(warnings, 1);
    const dated = { ...SONNET_R1, model: 'claude-opus-5-5-20261001' };
    assertEquals(estimateTurnCost([dated], 'x').usd, 0.033);
    assertEquals(warnings, 1);
  } finally {
    console.warn = warn;
  }
});

Deno.test('GEMINI_PRICE_OVERRIDE applies to Claude rows', () => {
  Deno.env.set(
    'GEMINI_PRICE_OVERRIDE',
    JSON.stringify({ 'claude-sonnet-5-5': { input: 4, cached: 0.2, cacheWrite: 5, output: 20 } }),
  );
  try {
    // (1000×4 + 20000×0.2 + 3000×5)/0.30 + 500×20/2.5 = 76666.67 + 4000 → 80667
    assertEquals(geminiEquivalentTokens(SONNET_R1, 24000, 'gemini-2.5-flash'), 80667);
    assertEquals(estimateTurnCost([SONNET_R1], 'claude-sonnet-5-5').usd, 0.033);
  } finally {
    Deno.env.delete('GEMINI_PRICE_OVERRIDE');
  }
});
