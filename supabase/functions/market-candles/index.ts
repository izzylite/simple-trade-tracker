/**
 * Market Candles Edge Function
 *
 * Serves OHLC candles for the trade price chart. A thin authenticated wrapper
 * over getMarketHistory (Twelve Data → Yahoo, shared per-UTC-day candle_cache).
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
import { getMarketHistory, msToApiDate } from '../_shared/candleCache.ts';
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

/**
 * Backstop across ALL callers, bounding total provider spend even if many
 * accounts each stay under their own cap.
 */
export const GLOBAL_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'market-candles:all',
  windowSeconds: 60,
  max: 1200,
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

/**
 * Returns a 429 when the caller is over a limit, else null. The global bucket
 * is only counted for callers the per-user bucket allowed. Fails OPEN on a
 * limiter RPC error (logged): callers can't induce it, and a DB blip shouldn't
 * blank every chart.
 */
async function enforceRateLimit(admin: ServiceClient, userId: string): Promise<Response | null> {
  const checks: Array<[RateLimitPolicy, string]> = [
    [USER_RATE_LIMIT, userId],
    [GLOBAL_RATE_LIMIT, 'all'],
  ];
  try {
    for (const [policy, subject] of checks) {
      const decision = await checkRateLimit(admin, policy, subject);
      if (decision.allowed) continue;
      log('market-candles rate limited', 'warn', { bucket: policy.bucket });
      const wait = Math.max(1, Math.ceil(decision.retryAfterSeconds));
      return rateLimitedResponse(
        decision.retryAfterSeconds,
        `Too many chart requests. Try again in ${wait}s.`,
      );
    }
  } catch (err) {
    log('market-candles rate limit check failed; allowing', 'error', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

function loadHistory(admin: ServiceClient, r: CandleRequest, interval: ChartInterval) {
  return getMarketHistory(admin, {
    symbol: r.providerSymbol,
    interval,
    startDate: msToApiDate(r.fromMs),
    endDate: msToApiDate(r.toMs),
    // Twelve returns bar times in this zone; toChartCandles reads them as UTC.
    timezone: 'UTC',
    // Required by the type; the wrapper re-derives Yahoo's window from the dates above.
    period1: Math.floor(r.fromMs / 1000),
    period2: Math.floor(r.toMs / 1000),
    todayTtlSeconds: TODAY_TTL_SECONDS,
  });
}

/**
 * Requested interval first; on provider failure (null) one retry at the
 * fallback interval. A non-null result, including zero candles, is final.
 */
async function respondWithCandles(admin: ServiceClient, r: CandleRequest): Promise<Response> {
  const intervals = [r.interval, fallbackInterval(r.interval)].filter(
    (i): i is ChartInterval => i !== null,
  );
  try {
    for (const interval of intervals) {
      const result = await loadHistory(admin, r, interval);
      if (result) {
        return json({ candles: toChartCandles(result.candles), interval, source: result.source });
      }
      log('market-candles provider failure', 'warn', { symbol: r.symbol, interval });
    }
  } catch (err) {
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

  // Counted only for well-formed requests that would actually reach a provider.
  const admin = createServiceClient();
  const limited = await enforceRateLimit(admin, auth.user.id);
  if (limited) return limited;

  return await respondWithCandles(admin, parsed.value);
});
