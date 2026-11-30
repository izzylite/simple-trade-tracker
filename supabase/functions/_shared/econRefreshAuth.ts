/**
 * Shared-secret gate for the economic-calendar refresh pipeline.
 *
 * pg_cron (`auto-refresh-economic-calendar` job) → auto-refresh-economic-calendar
 * → refresh-economic-calendar. Both functions are verify_jwt=false (pg_cron
 * and the sb_secret_ service key can't present a gateway-valid JWT), so each
 * checks the X-Econ-Refresh-Secret header itself before spending ScraperAPI
 * credits or upserting economic_events.
 *
 * The secret lives only in Vault (`econ_refresh_secret`, migration
 * 20261130121000) and is read via the service_role-only RPC
 * `get_econ_refresh_secret`. Fails closed when it can't be loaded.
 */
import { constantTimeEquals } from './crypto.ts';
import { createServiceClient, errorResponse, log } from './supabase.ts';

export const ECON_REFRESH_SECRET_HEADER = 'X-Econ-Refresh-Secret';

export type SecretLoader = () => Promise<string | null>;

// Cached per warm isolate. A failed/empty load is NOT cached so the next
// request retries instead of staying locked out until the isolate recycles.
let cachedSecret: string | null = null;

/** Load the expected secret from Vault via the service_role-only RPC. */
export const loadEconRefreshSecret: SecretLoader = async () => {
  if (cachedSecret) return cachedSecret;
  try {
    const { data, error } = await createServiceClient().rpc('get_econ_refresh_secret');
    if (error || typeof data !== 'string' || data.length === 0) {
      log('Failed to load econ_refresh_secret via RPC', 'error', error ?? 'empty');
      return null;
    }
    cachedSecret = data;
    return cachedSecret;
  } catch (err) {
    log('Failed to load econ_refresh_secret via RPC', 'error', err);
    return null;
  }
};

/**
 * Verify the request carries the econ-refresh secret.
 * Returns `{ ok: true, secret }` (so the caller can forward it downstream) or
 * `{ ok: false, response }` — 500 when the secret can't be loaded (fail
 * closed), 401 when the header is missing or wrong.
 */
export async function verifyEconRefreshSecret(
  req: Request,
  loadSecret: SecretLoader = loadEconRefreshSecret,
): Promise<{ ok: true; secret: string } | { ok: false; response: Response }> {
  const expected = await loadSecret();
  if (!expected) {
    log('econ_refresh_secret unavailable — refusing request', 'error');
    return { ok: false, response: errorResponse('Server auth not configured', 500) };
  }
  const provided = req.headers.get(ECON_REFRESH_SECRET_HEADER) ?? '';
  if (!constantTimeEquals(provided, expected)) {
    log(`Rejected request: missing/invalid ${ECON_REFRESH_SECRET_HEADER}`, 'warn');
    return { ok: false, response: errorResponse('Unauthorized', 401) };
  }
  return { ok: true, secret: expected };
}
