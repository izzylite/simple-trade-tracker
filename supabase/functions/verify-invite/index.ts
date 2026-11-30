/**
 * Verify Invite Edge Function
 *
 * Validates invite codes before allowing user sign-up. Public by design
 * (verify_jwt = false): it runs BEFORE the user has an account.
 *
 * Abuse controls:
 *  - Durable per-IP rate limit (VERIFY_RATE_LIMIT), keyed by SHA-256 of the
 *    client IP. Fails CLOSED (503) if the limiter is unavailable — this is a
 *    brute-force surface, and invite verification is not on a critical path.
 *  - Every unusable code (unknown, inactive, expired, exhausted, malformed)
 *    gets the same response, so probing can't tell "exists but dead" from
 *    "never existed".
 *  - Read-only: no state changes from an unauthenticated endpoint.
 *
 * Request body:  { inviteCode: string }
 * Response:      { valid: boolean, message?: string }
 */

import {
  corsHeaders,
  createServiceClient,
  handleCors,
  log,
  parseJsonBody,
} from '../_shared/supabase.ts';
import {
  checkRateLimit,
  clientIpSubject,
  rateLimitedResponse,
  type RateLimitPolicy,
} from '../_shared/rateLimit.ts';

interface VerifyInviteRequest {
  inviteCode: string;
}

interface InviteRow {
  is_active: boolean | null;
  expires_at: string | null;
  uses_remaining: number | null;
  max_uses: number | null;
  used_count: number | null;
}

export const VERIFY_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'verify_invite',
  windowSeconds: 10 * 60,
  max: 10,
};

/**
 * Backstop across ALL callers. The per-IP limit keys on the first X-Forwarded-For entry,
 * which Supabase's proxy overwrites with the real client IP (verified 2026-11-30: spoofed
 * values still hit 429 at attempt 11). If that ever changed, rotating fake IPs could dodge
 * the per-IP bucket — this global cap still bounds brute-force throughput.
 */
export const VERIFY_GLOBAL_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'verify_invite_global',
  windowSeconds: 10 * 60,
  max: 300,
};

const MAX_CODE_LENGTH = 128;
const CODE_PATTERN = /^[A-Za-z0-9_-]+$/;
export const INVALID_INVITE_MESSAGE = 'Invalid or expired invite code';

/** Mirrors the redemption predicate in public.redeem_invite_code. */
export function isInviteRedeemable(invite: InviteRow, now: Date): boolean {
  if (invite.is_active !== true) return false;
  if (invite.expires_at && new Date(invite.expires_at) <= now) return false;
  if (invite.uses_remaining !== null && invite.uses_remaining <= 0) return false;
  if (invite.max_uses !== null && (invite.used_count ?? 0) >= invite.max_uses) return false;
  return true;
}

function respond(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/** Returns a response when the caller is blocked (or the limiter is down), else null. */
async function enforceRateLimit(req: Request, admin: ReturnType<typeof createServiceClient>) {
  try {
    let decision = await checkRateLimit(admin, VERIFY_RATE_LIMIT, await clientIpSubject(req));
    if (decision.allowed) {
      decision = await checkRateLimit(admin, VERIFY_GLOBAL_RATE_LIMIT, 'all');
    }
    if (decision.allowed) return null;
    log('verify-invite rate limited', 'warn');
    const message = 'Too many attempts. Please wait a few minutes and try again.';
    return rateLimitedResponse(decision.retryAfterSeconds, message, { valid: false, message });
  } catch (err) {
    log('verify-invite rate limit check failed; rejecting', 'error', {
      message: err instanceof Error ? err.message : String(err),
    });
    return respond({ valid: false, message: 'Unable to verify invite code right now.' }, 503);
  }
}

Deno.serve(async (req: Request) => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  try {
    const admin = createServiceClient();

    // Count every attempt (including malformed ones) before any lookup.
    const limited = await enforceRateLimit(req, admin);
    if (limited) return limited;

    const payload = await parseJsonBody<VerifyInviteRequest>(req);
    if (!payload || !payload.inviteCode) {
      return respond({ success: false, error: 'Missing inviteCode parameter' }, 400);
    }

    const code = typeof payload.inviteCode === 'string' ? payload.inviteCode.trim() : '';
    if (!code || code.length > MAX_CODE_LENGTH || !CODE_PATTERN.test(code)) {
      return respond({ valid: false, message: INVALID_INVITE_MESSAGE });
    }

    const { data: invite, error: inviteError } = await admin
      .from('invite_links')
      .select('is_active, expires_at, uses_remaining, max_uses, used_count')
      .eq('code', code)
      .maybeSingle();

    if (inviteError) {
      log('Database error querying invite', 'error', inviteError);
      return respond({ valid: false, message: 'Error verifying invite code' }, 500);
    }

    if (!invite || !isInviteRedeemable(invite as InviteRow, new Date())) {
      log('Invite verification failed', 'warn');
      return respond({ valid: false, message: INVALID_INVITE_MESSAGE });
    }

    log('Valid invite code', 'info');
    return respond({ valid: true, message: 'Invite code is valid' });
  } catch (error) {
    log('Unexpected error in verify-invite', 'error', error);
    return respond({ valid: false, message: 'An unexpected error occurred' }, 500);
  }
});
