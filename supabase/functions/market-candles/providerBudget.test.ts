// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env --allow-read \
//     --allow-net=registry.npmjs.org market-candles/providerBudget.test.ts
import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  DEFAULT_PROVIDER_BUDGET_PER_MIN,
  GLOBAL_RATE_LIMIT,
  globalRateLimitFromEnv,
  parseProviderBudget,
  ProviderBudgetExceededError,
  providerBudgetGate,
  USER_FETCH_RATE_LIMIT,
} from './providerBudget.ts';

const ENV = 'MARKET_CANDLES_PROVIDER_BUDGET_PER_MIN';

Deno.test('parseProviderBudget: positive integers only, else the 1200 default', () => {
  assertEquals(DEFAULT_PROVIDER_BUDGET_PER_MIN, 1200);
  assertEquals(parseProviderBudget('50'), 50);
  assertEquals(parseProviderBudget(' 3000 '), 3000);
  const bad = [undefined, '', '0', '-5', '1.5', 'abc', '12abc', '1e3', 'NaN', '99999999999999999'];
  for (const raw of bad) {
    assertEquals(parseProviderBudget(raw), 1200, String(raw));
  }
});

Deno.test('globalRateLimitFromEnv: reads the env var, keeps bucket + window', () => {
  try {
    Deno.env.set(ENV, '40');
    assertEquals(globalRateLimitFromEnv(), { ...GLOBAL_RATE_LIMIT, max: 40 });
    Deno.env.set(ENV, 'junk');
    assertEquals(globalRateLimitFromEnv().max, 1200);
    Deno.env.delete(ENV);
    assertEquals(globalRateLimitFromEnv(), GLOBAL_RATE_LIMIT);
  } finally {
    Deno.env.delete(ENV);
  }
});

type Decision = { allowed: boolean; retry_after_seconds: number };

/** rpc fake: records (bucket, subject, max) and answers per bucket. */
function fakeRpc(answer: (bucket: string) => Decision | Error) {
  const calls: Array<[string, string, number]> = [];
  const client = {
    rpc(_fn: string, args: Record<string, unknown>) {
      const bucket = args.p_bucket as string;
      calls.push([bucket, args.p_subject as string, args.p_max as number]);
      const a = answer(bucket);
      return Promise.resolve(
        a instanceof Error
          ? { data: null, error: { message: a.message } }
          : { data: [a], error: null },
      );
    },
  };
  return { client, calls };
}

const ALLOW: Decision = { allowed: true, retry_after_seconds: 0 };
const GLOBAL = { ...GLOBAL_RATE_LIMIT, max: 77 };

Deno.test('gate: per-user provider bucket first (subject = user), then global', async () => {
  const { client, calls } = fakeRpc(() => ALLOW);
  await providerBudgetGate(client, 'user-1', GLOBAL)();
  assertEquals(calls, [
    [USER_FETCH_RATE_LIMIT.bucket, 'user-1', 10],
    [GLOBAL_RATE_LIMIT.bucket, 'all', 77],
  ]);
  assertEquals(USER_FETCH_RATE_LIMIT.bucket, 'market-candles:user-fetch');
  assertEquals(USER_FETCH_RATE_LIMIT.windowSeconds, 60);
});

Deno.test('gate: per-user provider bucket spent → throws, global never counted', async () => {
  const { client, calls } = fakeRpc((b) =>
    b === USER_FETCH_RATE_LIMIT.bucket ? { allowed: false, retry_after_seconds: 12 } : ALLOW
  );
  const err = await assertRejects(
    () => providerBudgetGate(client, 'user-1', GLOBAL)(),
    ProviderBudgetExceededError,
  );
  assertEquals(err.retryAfterSeconds, 12);
  assertEquals(calls.map(([b]) => b), [USER_FETCH_RATE_LIMIT.bucket]);
});

Deno.test('gate: either limiter RPC failing fails open', async () => {
  for (const failing of [USER_FETCH_RATE_LIMIT.bucket, GLOBAL_RATE_LIMIT.bucket]) {
    const { client, calls } = fakeRpc((b) => (b === failing ? new Error('db down') : ALLOW));
    await providerBudgetGate(client, 'user-1', GLOBAL)();
    assertEquals(calls.length, 2, failing);
  }
});
