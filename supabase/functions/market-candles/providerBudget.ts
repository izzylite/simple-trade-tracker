/**
 * Provider-spend budgets for market-candles.
 *
 * Both buckets are counted only when getMarketHistory is about to call a
 * provider (a cache miss or a stale "today" row), via CandleHistoryRequest.
 * beforeProviderFetch. Requests answered entirely from candle_cache never touch
 * them, so a popular chart cannot exhaust the budget, and the hot counter rows
 * see one write per provider call instead of one per chart open.
 *
 *  - Per-user provider bucket (checked first): one account can't burn the
 *    shared budget by paging uncached windows. 10 provider calls / 60 s.
 *  - Global bucket: caps total provider spend. Max is env-configurable via
 *    MARKET_CANDLES_PROVIDER_BUDGET_PER_MIN (default 1200 / 60 s).
 *
 * TradingView (TV_*) and OANDA (OANDA_*) have their own pairs of buckets: they
 * cost no Twelve credits, but an uncapped stream of calls would get our egress
 * IPs blocked (TradingView) or the shared API token throttled (OANDA).
 *
 * The per-request user bucket (index.ts) is separate and counts every request.
 */
import { log } from '../_shared/supabase.ts';
import { checkRateLimit, type RateLimitPolicy } from '../_shared/rateLimit.ts';

export const DEFAULT_PROVIDER_BUDGET_PER_MIN = 1200;
const BUDGET_ENV = 'MARKET_CANDLES_PROVIDER_BUDGET_PER_MIN';

/** Global bucket at its default max; see globalRateLimitFromEnv for the live one. */
export const GLOBAL_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:all',
  windowSeconds: 60,
  max: DEFAULT_PROVIDER_BUDGET_PER_MIN,
};

export const USER_FETCH_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:user-fetch',
  windowSeconds: 60,
  max: 10,
};

/** TradingView sockets per user: generous, one chart open is a handful of windows. */
export const TV_USER_FETCH_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:tv-user-fetch',
  windowSeconds: 60,
  max: 20,
};

/** TradingView sockets across all users: keeps our egress well under a blocking rate. */
export const TV_GLOBAL_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:tv-all',
  windowSeconds: 60,
  max: 300,
};

/** OANDA API calls per user (official API, ~120 req/s per token on OANDA's side). */
export const OANDA_USER_FETCH_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:oanda-user-fetch',
  windowSeconds: 60,
  max: 30,
};

/** OANDA API calls across all users: one token is shared, so stay far below its limit. */
export const OANDA_GLOBAL_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:oanda-all',
  windowSeconds: 60,
  max: 1200,
};

/** A positive integer (surrounding whitespace allowed); anything else → default. */
export function parseProviderBudget(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? '';
  if (!/^\d+$/.test(trimmed)) return DEFAULT_PROVIDER_BUDGET_PER_MIN;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_PROVIDER_BUDGET_PER_MIN;
}

/** The global policy with its max read from the environment (call once per request). */
export function globalRateLimitFromEnv(): RateLimitPolicy {
  return { ...GLOBAL_RATE_LIMIT, max: parseProviderBudget(Deno.env.get(BUDGET_ENV)) };
}

/** Thrown from the pre-fetch hook when a provider budget is spent. */
export class ProviderBudgetExceededError extends Error {
  retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Provider budget exhausted');
    this.name = 'ProviderBudgetExceededError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type RateLimitClient = Parameters<typeof checkRateLimit>[0];

/**
 * Count one call against `policy`; throw ProviderBudgetExceededError when it is
 * spent. Fails OPEN on a limiter RPC error (logged): callers can't induce it,
 * and a DB blip shouldn't blank every chart.
 */
async function spendOrThrow(admin: RateLimitClient, policy: RateLimitPolicy, subject: string) {
  let decision;
  try {
    decision = await checkRateLimit(admin, policy, subject);
  } catch (err) {
    log('market-candles provider budget check failed; allowing', 'error', {
      bucket: policy.bucket,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (!decision.allowed) {
    log('market-candles rate limited', 'warn', { bucket: policy.bucket });
    throw new ProviderBudgetExceededError(decision.retryAfterSeconds);
  }
}

/**
 * Hook for CandleHistoryRequest.beforeProviderFetch: count one provider call
 * against the caller's per-user bucket, then the global one. A spent per-user
 * bucket throws before the global bucket is counted. Defaults are the Twelve
 * Data buckets; pass the TV_* pair for TradingView.
 */
export function providerBudgetGate(
  admin: RateLimitClient,
  userId: string,
  globalPolicy: RateLimitPolicy,
  userPolicy: RateLimitPolicy = USER_FETCH_RATE_LIMIT,
): () => Promise<void> {
  return async () => {
    await spendOrThrow(admin, userPolicy, userId);
    await spendOrThrow(admin, globalPolicy, 'all');
  };
}
