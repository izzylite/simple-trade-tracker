/**
 * Durable (Postgres-backed) fixed-window rate limiting for edge functions.
 *
 * Backed by public.check_and_bump_rate_limit (migration
 * 20261130160000_abuse_limits.sql), EXECUTE granted to service_role only — pass
 * a service-role client. In-memory counters are NOT an option: Supabase Edge
 * spreads requests across isolates, so per-isolate state is trivially bypassed.
 *
 * Subjects are user ids or hashed client IPs (see clientIpSubject) — never raw
 * IPs.
 */
import { corsHeaders } from './supabase.ts';
import { sha256Hex } from './crypto.ts';

export interface RateLimitPolicy {
  /** Stable bucket name, e.g. 'verify_invite'. One counter per (bucket, subject). */
  bucket: string;
  windowSeconds: number;
  max: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface RpcCapable {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
}

/**
 * Count one call against (policy.bucket, subject). Throws when the RPC fails
 * or returns nothing — each caller decides whether to fail open or closed.
 */
export async function checkRateLimit(
  client: RpcCapable,
  policy: RateLimitPolicy,
  subject: string,
): Promise<RateLimitDecision> {
  const { data, error } = await client.rpc('check_and_bump_rate_limit', {
    p_bucket: policy.bucket,
    p_subject: subject,
    p_window_seconds: policy.windowSeconds,
    p_max: policy.max,
  });
  if (error) throw new Error(`rate limit check failed: ${error.message ?? 'unknown error'}`);
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || typeof row.allowed !== 'boolean') {
    throw new Error('rate limit check returned no decision');
  }
  return { allowed: row.allowed, retryAfterSeconds: Number(row.retry_after_seconds) || 0 };
}

/**
 * 429 with Retry-After. `extra` lets endpoints with a non-standard response
 * shape (e.g. verify-invite's { valid, message }) keep their clients working.
 */
export function rateLimitedResponse(
  retryAfterSeconds: number,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  return new Response(
    JSON.stringify({ success: false, error: message, retryAfterSeconds: retryAfter, ...extra }),
    {
      status: 429,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json',
        'Retry-After': String(retryAfter),
      },
    },
  );
}

/**
 * Client IP as seen by the edge: first entry of x-forwarded-for, else
 * cf-connecting-ip. Returns null when neither header is present.
 */
export function clientIp(req: Request): string | null {
  const forwarded = req.headers.get('x-forwarded-for');
  const first = forwarded?.split(',')[0]?.trim();
  if (first) return first;
  const cf = req.headers.get('cf-connecting-ip')?.trim();
  return cf || null;
}

/**
 * Rate-limit subject for the caller's IP: SHA-256 of the IP so raw addresses
 * are never stored. Requests with no IP header share one 'ip:unknown' bucket
 * (fails toward limiting, not toward bypass).
 */
export async function clientIpSubject(req: Request): Promise<string> {
  const ip = clientIp(req);
  return ip ? `ip:${await sha256Hex(ip)}` : 'ip:unknown';
}
