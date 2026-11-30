// Run with: deno test --allow-env --allow-net supabase/functions/ai-trading-agent/billing.test.ts
//
// incrementOrionTokens and EdgeRuntime are stubbed — nothing touches the DB.
// Hand-computed Claude numbers assume the default reference model
// gemini-2.5-flash (in 0.30 / out 2.50); see _shared/geminiCost.test.ts.

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  billOrionTokensForRound,
  computeRoundBilling,
  logTurnAudit,
  setIncrementOrionTokensForTests,
} from './billing.ts';
import { MODEL } from './agentConfig.ts';

const CLAUDE_R1 = {
  promptTokenCount: 24000, cachedContentTokenCount: 20000, cacheCreationTokenCount: 3000,
  candidatesTokenCount: 500, thoughtsTokenCount: 0, model: 'claude-sonnet-5-5',
};
const CLAUDE_R2 = {
  promptTokenCount: 27200, cachedContentTokenCount: 24000, cacheCreationTokenCount: 3000,
  candidatesTokenCount: 400, thoughtsTokenCount: 0, model: 'claude-sonnet-5-5',
};

/** Stub EdgeRuntime + the meter writer; returns the tokens each round billed. */
async function captureBilling(run: () => void): Promise<number[]> {
  const calls: number[] = [];
  const pending: Promise<unknown>[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  const prevRuntime = g.EdgeRuntime;
  g.EdgeRuntime = { waitUntil: (p: Promise<unknown>) => pending.push(p) };
  setIncrementOrionTokensForTests((_userId, tokens) => {
    calls.push(tokens);
    return Promise.resolve({ consumed: 1, budget: 100, periodEnd: '2026-12-01' });
  });
  const info = console.info;
  console.info = () => {};
  try {
    run();
    await Promise.all(pending);
  } finally {
    console.info = info;
    setIncrementOrionTokensForTests();
    g.EdgeRuntime = prevRuntime;
  }
  return calls;
}

// Hand-computed numbers below pin the reference model explicitly: MODEL is read
// once at module load, and other test files in the same process may set
// GEMINI_MODEL first.
const REF = 'gemini-2.5-flash';

Deno.test('Gemini rounds: raw delta billing unchanged', () => {
  const r1 = { promptTokenCount: 12000, candidatesTokenCount: 150, thoughtsTokenCount: 400 };
  assertEquals(computeRoundBilling(r1), { rawTokens: 12550, billedTokens: 12550 });
  const r2 = { promptTokenCount: 15500, candidatesTokenCount: 90, thoughtsTokenCount: 200 };
  assertEquals(computeRoundBilling(r2, 12000), { rawTokens: 3790, billedTokens: 3790 });
  // Shrinking prompt (synthesis) bills output only; NaN-ish fields coerce to 0.
  const r3 = { promptTokenCount: 9000, candidatesTokenCount: '70', thoughtsTokenCount: 'x' };
  assertEquals(computeRoundBilling(r3, 15500), { rawTokens: 70, billedTokens: 70 });
  // A model field that isn't Claude never triggers weighting.
  assertEquals(
    computeRoundBilling({ ...r1, model: 'gemini-3-pro-preview' }),
    { rawTokens: 12550, billedTokens: 12550 },
  );
});

Deno.test('Claude rounds: Gemini-equivalent weighting with delta', () => {
  assertEquals(computeRoundBilling(CLAUDE_R1, 0, REF), {
    rawTokens: 24500, billedTokens: 40334, claudeModel: 'claude-sonnet-5-5',
  });
  assertEquals(computeRoundBilling(CLAUDE_R2, 24000, REF), {
    rawTokens: 3600, billedTokens: 35934, claudeModel: 'claude-sonnet-5-5',
  });
});

Deno.test('billOrionTokensForRound: Gemini meter writes identical to raw counts', async () => {
  const calls = await captureBilling(() => {
    billOrionTokensForRound('u1', {
      promptTokenCount: 12000, candidatesTokenCount: 150, thoughtsTokenCount: 400,
    });
    billOrionTokensForRound('u1', {
      promptTokenCount: 15500, candidatesTokenCount: 90, thoughtsTokenCount: 200,
    }, 12000);
    billOrionTokensForRound('u1', undefined);
    billOrionTokensForRound('u1', { promptTokenCount: 100 }, 500); // nothing to bill
  });
  assertEquals(calls, [12550, 3790]);
});

Deno.test('billOrionTokensForRound: Claude multi-round bills weighted counts', async () => {
  const calls = await captureBilling(() => {
    billOrionTokensForRound('u1', CLAUDE_R1);
    billOrionTokensForRound('u1', CLAUDE_R2, 24000);
  });
  // The meter uses the loaded reference model (MODEL) — must match the pure calc.
  assertEquals(calls, [
    computeRoundBilling(CLAUDE_R1, 0).billedTokens,
    computeRoundBilling(CLAUDE_R2, 24000).billedTokens,
  ]);
  if (MODEL === REF) assertEquals(calls, [40334, 35934]);
});

Deno.test('logTurnAudit: cost model follows usage.model for Claude, MODEL for Gemini', () => {
  const lines: string[] = [];
  const info = console.info;
  console.info = (msg: string) => { lines.push(msg); };
  try {
    logTurnAudit('c1', [], CLAUDE_R1, CLAUDE_R1, [CLAUDE_R1]);
    logTurnAudit('c2', [], { promptTokenCount: 10 }, { promptTokenCount: 10 }, [
      { promptTokenCount: 10, candidatesTokenCount: 5 },
    ]);
  } finally {
    console.info = info;
  }
  const costLines = lines.filter((l) => l.includes('[USAGE_DOLLARS]'));
  assertEquals(costLines.length, 2);
  assertEquals(costLines[0].includes('model=claude-sonnet-5-5 fresh=1000 cached=20000 ' +
    'cacheWrite=3000 output=500 usd=$0.0165'), true);
  assertEquals(costLines[1].includes(`model=${MODEL} fresh=10 cached=0 output=5`), true);
});
