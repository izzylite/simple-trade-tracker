/**
 * Global provider-spend budget for market-candles.
 *
 * The bucket is counted only when getMarketHistory is about to call a provider
 * (a cache miss or a stale "today" row), via CandleHistoryRequest.
 * beforeProviderFetch. Requests answered entirely from candle_cache never touch
 * it, so a popular chart cannot exhaust the budget, and the hot counter row sees
 * one write per provider call instead of one per chart open.
 *
 * The per-user bucket (index.ts) is separate and counts every request.
 */
import { log } from '../_shared/supabase.ts';
import { checkRateLimit, type RateLimitPolicy } from '../_shared/rateLimit.ts';

export const GLOBAL_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:all',
  windowSeconds: 60,
  max: 1200,
};

/** Thrown from the pre-fetch hook when the global provider budget is spent. */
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
 * Hook for CandleHistoryRequest.beforeProviderFetch: count one provider call
 * against the global bucket and throw ProviderBudgetExceededError when it is
 * spent. Fails OPEN on a limiter RPC error (logged): callers can't induce it,
 * and a DB blip shouldn't blank every chart.
 */
export function providerBudgetGate(admin: RateLimitClient): () => Promise<void> {
  return async () => {
    let decision;
    try {
      decision = await checkRateLimit(admin, GLOBAL_RATE_LIMIT, 'all');
    } catch (err) {
      log('market-candles global rate limit check failed; allowing', 'error', {
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!decision.allowed) throw new ProviderBudgetExceededError(decision.retryAfterSeconds);
  };
}
