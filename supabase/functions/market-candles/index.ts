/**
 * Market Candles Edge Function
 *
 * Serves OHLC candles for the trade price chart. A thin authenticated wrapper
 * over getMarketHistory with a shared per-UTC-day candle_cache. The primary
 * sources (sources.ts: OANDA's API, then TradingView) are tried first; when none
 * answers, the Twelve Data → Yahoo chain serves the same request.
 *
 * Request:  POST { symbol, interval, from, to }   (see request.ts for the rules)
 * Response: 200 { candles, interval, source }
 *           400 invalid request | 401 no/invalid user | 429 rate limited
 *           502 { error: 'Price data unavailable' } when no provider answered
 *
 * Contract notes:
 *  - `interval` in the response is the interval actually served: a provider
 *    failure on a sub-hour interval is retried ONCE at 1h (e.g. an old index
 *    trade beyond Yahoo's intraday depth) and the client is told.
 *  - An empty `candles` array means the market was closed for the window. It is
 *    a valid answer, never a reason to fall back to another interval.
 *  - Market data is public, so nothing here is user-scoped; the JWT gate and the
 *    per-user rate limit exist to stop the endpoint being a free data proxy.
 *  - Durable buckets: per-user counts EVERY valid request; a per-user provider
 *    bucket and the global bucket guard provider spend only (providerBudget.ts),
 *    so cache hits are free and one noisy account can't 429 everyone's charts.
 */
import {
  corsHeaders,
  createAuthenticatedClient,
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
} from '../_shared/supabase.ts';
import { checkRateLimit, rateLimitedResponse, type RateLimitPolicy } from '../_shared/rateLimit.ts';
import { getMarketHistory } from '../_shared/candleCache.ts';
import {
  globalRateLimitFromEnv,
  ProviderBudgetExceededError,
  OANDA_GLOBAL_RATE_LIMIT,
  OANDA_USER_FETCH_RATE_LIMIT,
  providerBudgetGate,
  TV_GLOBAL_RATE_LIMIT,
  TV_USER_FETCH_RATE_LIMIT,
} from './providerBudget.ts';
import {
  historyWindow,
  loadFromSource,
  oandaDeps,
  type ProviderGate,
  primarySources,
  type SourceGates,
  tradingViewDeps,
} from './sources.ts';

// Test seams, re-exported so tests reach them through the handler's module.
export { oandaDeps, tradingViewDeps };
import {
  type CandleRequest,
  type ChartInterval,
  fallbackInterval,
  parseCandleRequest,
  toChartCandles,
} from './request.ts';

export const USER_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:user',
  windowSeconds: 60,
  max: 60,
};

const UNAVAILABLE = 'Price data unavailable';

type ServiceClient = ReturnType<typeof createServiceClient>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/** The 429 for both buckets: callers only need to know when to retry. */
function limitedResponse(retryAfterSeconds: number): Response {
  const wait = Math.max(1, Math.ceil(retryAfterSeconds));
  return rateLimitedResponse(retryAfterSeconds, `Too many chart requests. Try again in ${wait}s.`);
}

/**
 * Returns a 429 when the user is over their per-user limit, else null. Fails
 * OPEN on a limiter RPC error (logged): callers can't induce it, and a DB blip
 * shouldn't blank every chart.
 */
async function enforceUserRateLimit(admin: ServiceClient, userId: string) {
  try {
    const decision = await checkRateLimit(admin, USER_RATE_LIMIT, userId);
    if (!decision.allowed) {
      log('market-candles rate limited', 'warn', { bucket: USER_RATE_LIMIT.bucket });
      return limitedResponse(decision.retryAfterSeconds);
    }
  } catch (err) {
    log('market-candles rate limit check failed; allowing', 'error', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

function loadHistory(
  admin: ServiceClient,
  r: CandleRequest,
  interval: ChartInterval,
  gate: ProviderGate,
) {
  return getMarketHistory(admin, {
    ...historyWindow(r),
    symbol: r.providerSymbol,
    interval,
    // Counts the provider buckets only when a provider is actually about to be called.
    beforeProviderFetch: gate,
  });
}

function sourceGates(admin: ServiceClient, userId: string): SourceGates {
  return {
    oanda: providerBudgetGate(admin, userId, OANDA_GLOBAL_RATE_LIMIT, OANDA_USER_FETCH_RATE_LIMIT),
    tradingView: providerBudgetGate(admin, userId, TV_GLOBAL_RATE_LIMIT, TV_USER_FETCH_RATE_LIMIT),
  };
}

/**
 * Requested interval first: each primary source in order, then Twelve/Yahoo;
 * when none answers (null), one retry at the fallback interval. A non-null result,
 * including zero candles, is final. A spent Twelve Data budget, per-user or
 * global (thrown by the pre-fetch hook, on either attempt), is a 429, not a
 * 502; a spent OANDA or TradingView budget only skips that source.
 */
async function respondWithCandles(
  admin: ServiceClient,
  userId: string,
  r: CandleRequest,
): Promise<Response> {
  const intervals = [r.interval, fallbackInterval(r.interval)].filter(
    (i): i is ChartInterval => i !== null,
  );
  // Built once per request, so the budget env var is read once per invocation.
  const gate = providerBudgetGate(admin, userId, globalRateLimitFromEnv());
  const sources = primarySources(r, sourceGates(admin, userId));
  try {
    for (const interval of intervals) {
      let result = null;
      for (const src of sources) {
        result = await loadFromSource(admin, r, interval, src);
        if (result) break;
      }
      result ??= await loadHistory(admin, r, interval, gate);
      if (result) {
        return json({ candles: toChartCandles(result.candles), interval, source: result.source });
      }
      log('market-candles provider failure', 'warn', { symbol: r.symbol, interval });
    }
  } catch (err) {
    if (err instanceof ProviderBudgetExceededError) return limitedResponse(err.retryAfterSeconds);
    log('market-candles failed', 'error', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return json({ error: UNAVAILABLE }, 502);
}

Deno.serve(async (req: Request) => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const auth = await createAuthenticatedClient(req);
  if (!auth) return errorResponse('Unauthorized', 401);

  const parsed = parseCandleRequest(await parseJsonBody<unknown>(req));
  if (!parsed.ok) return errorResponse(parsed.error);

  // Counted for every well-formed request, cache hits included. The provider
  // buckets are separate: they only count provider fetches (providerBudget.ts).
  const admin = createServiceClient();
  const limited = await enforceUserRateLimit(admin, auth.user.id);
  if (limited) return limited;

  return await respondWithCandles(admin, auth.user.id, parsed.value);
});
