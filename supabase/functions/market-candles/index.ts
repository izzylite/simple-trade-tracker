/**
 * Market Candles Edge Function
 *
 * Serves OHLC candles for the trade price chart. A thin authenticated wrapper
 * over getMarketHistory with a shared per-UTC-day candle_cache. TradingView
 * (OANDA/Coinbase feeds, _shared/tradingview.ts) is the primary source; when it
 * has no answer the Twelve Data → Yahoo chain serves the same request.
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
import {
  type CandleHistoryRequest,
  getMarketHistory,
  msToApiDate,
  parseDateMs,
} from '../_shared/candleCache.ts';
import { fetchTradingViewCandles, type TradingViewDeps } from '../_shared/tradingview.ts';
import {
  globalRateLimitFromEnv,
  ProviderBudgetExceededError,
  providerBudgetGate,
  TV_GLOBAL_RATE_LIMIT,
  TV_USER_FETCH_RATE_LIMIT,
} from './providerBudget.ts';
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

/** Shared "today" cache TTL: concurrent viewers of a live chart share one fetch. */
const TODAY_TTL_SECONDS = 60;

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

type ProviderGate = () => Promise<void>;

/** Test seam: index.test.ts swaps in a fake TradingView socket. */
export const tradingViewDeps: TradingViewDeps = {};

/** The cache's provider fetch, answered by TradingView for `tvSymbol`. */
function tradingViewFetcher(tvSymbol: string, gate: ProviderGate) {
  return async (q: CandleHistoryRequest) => {
    if (!q.startDate || !q.endDate) return null;
    const candles = await fetchTradingViewCandles(
      tvSymbol,
      q.interval,
      parseDateMs(q.startDate),
      parseDateMs(q.endDate),
      { ...tradingViewDeps, beforeConnect: gate },
    );
    return candles === null ? null : { candles, source: 'tradingview' as const };
  };
}

/**
 * TradingView, cached under its own symbol key so its rows never mix with
 * Twelve/Yahoo ones. Each socket open counts against the TV_* buckets (never
 * Twelve Data's; windows TradingView can't serve open none). A spent
 * TradingView budget is not an error: the request moves on to the
 * (separately budgeted) fallback chain.
 */
async function loadTradingView(
  admin: ServiceClient,
  r: CandleRequest,
  interval: ChartInterval,
  gate: ProviderGate,
) {
  if (!r.tvSymbol) return null;
  let result;
  try {
    result = await getMarketHistory(admin, {
      ...historyWindow(r),
      symbol: r.tvSymbol,
      interval,
      fetchCandles: tradingViewFetcher(r.tvSymbol, gate),
    });
  } catch (err) {
    if (!(err instanceof ProviderBudgetExceededError)) throw err;
    result = null;
  }
  if (!result) {
    log('market-candles tradingview unavailable', 'warn', { symbol: r.symbol, interval });
  }
  return result;
}

/** The window and cache options shared by every source. */
function historyWindow(r: CandleRequest) {
  return {
    startDate: msToApiDate(r.fromMs),
    endDate: msToApiDate(r.toMs),
    // Twelve returns bar times in this zone; toChartCandles reads them as UTC.
    timezone: 'UTC',
    // Required by the type; the wrapper re-derives Yahoo's window from the dates above.
    period1: Math.floor(r.fromMs / 1000),
    period2: Math.floor(r.toMs / 1000),
    todayTtlSeconds: TODAY_TTL_SECONDS,
  };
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

/**
 * Requested interval first, TradingView then Twelve/Yahoo; when both have no
 * answer (null), one retry at the fallback interval. A non-null result,
 * including zero candles, is final. A spent Twelve Data budget, per-user or
 * global (thrown by the pre-fetch hook, on either attempt), is a 429, not a
 * 502; a spent TradingView budget only skips TradingView.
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
  const tvGate = providerBudgetGate(admin, userId, TV_GLOBAL_RATE_LIMIT, TV_USER_FETCH_RATE_LIMIT);
  try {
    for (const interval of intervals) {
      const result = (await loadTradingView(admin, r, interval, tvGate)) ??
        (await loadHistory(admin, r, interval, gate));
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
