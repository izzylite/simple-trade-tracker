/**
 * Consume Invite Edge Function
 *
 * Called after successful sign-up to redeem one use of an invite code for the
 * signed-in user. Requires a user JWT (verify_jwt = true + auth.getUser).
 *
 * Redemption is a single atomic statement in public.redeem_invite_code (service
 * role only): it enforces is_active, expires_at, uses_remaining and max_uses
 * under the row lock, so concurrent sign-ups can't over-redeem a code, and it
 * is idempotent per user. A durable per-user rate limit keeps this endpoint
 * from being used as an authenticated invite-code oracle.
 *
 * Request body:  { inviteCode: string }
 * Response:      { success: boolean, message?: string, error?: string }
 */

import {
  corsHeaders,
  createAuthenticatedClient,
  createServiceClient,
  handleCors,
  log,
  parseJsonBody,
} from '../_shared/supabase.ts';
import { checkRateLimit, rateLimitedResponse, type RateLimitPolicy } from '../_shared/rateLimit.ts';

interface ConsumeInviteRequest {
  inviteCode: string;
}

type RedeemOutcome = 'redeemed' | 'already_redeemed' | 'invalid';

export const CONSUME_RATE_LIMIT: RateLimitPolicy = {
  bucket: 'consume_invite',
  windowSeconds: 60 * 60,
  max: 10,
};

const MAX_CODE_LENGTH = 128;
const CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

function respond(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/** 429 when over the limit; fails CLOSED (503) if the limiter is unavailable. */
async function enforceRateLimit(
  admin: ReturnType<typeof createServiceClient>,
  userId: string,
): Promise<Response | null> {
  try {
    const decision = await checkRateLimit(admin, CONSUME_RATE_LIMIT, userId);
    if (decision.allowed) return null;
    log('consume-invite rate limited', 'warn', { userId });
    return rateLimitedResponse(decision.retryAfterSeconds, 'Too many invite attempts');
  } catch (err) {
    log('consume-invite rate limit check failed; rejecting', 'error', {
      message: err instanceof Error ? err.message : String(err),
    });
    return respond({ success: false, error: 'Unable to consume invite right now' }, 503);
  }
}

Deno.serve(async (req: Request) => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  try {
    const authClient = await createAuthenticatedClient(req);
    if (!authClient) {
      log('Unauthorized request - no valid auth token', 'warn');
      return respond({ success: false, error: 'Unauthorized' }, 401);
    }
    const { user } = authClient;

    const payload = await parseJsonBody<ConsumeInviteRequest>(req);
    const code = typeof payload?.inviteCode === 'string' ? payload.inviteCode.trim() : '';
    if (!code) {
      return respond({ success: false, error: 'Missing inviteCode parameter' }, 400);
    }

    const admin = createServiceClient();
    const limited = await enforceRateLimit(admin, user.id);
    if (limited) return limited;

    if (code.length > MAX_CODE_LENGTH || !CODE_PATTERN.test(code)) {
      return respond({ success: false, error: 'Invalid invite code' }, 400);
    }

    const { data, error } = await admin.rpc('redeem_invite_code', {
      p_code: code,
      p_user_id: user.id,
    });

    if (error) {
      log('redeem_invite_code failed', 'error', error);
      return respond({ success: false, error: 'Failed to consume invite' }, 500);
    }

    const outcome = data as RedeemOutcome;
    if (outcome === 'redeemed') {
      log('Invite consumed successfully', 'info', { userId: user.id });
      return respond({ success: true, message: 'Invite consumed successfully' });
    }
    if (outcome === 'already_redeemed') {
      return respond({ success: true, message: 'Invite already consumed' });
    }

    log('Invite not redeemable', 'warn', { userId: user.id });
    return respond({ success: false, error: 'Invalid invite code' }, 400);
  } catch (error) {
    log('Unexpected error in consume-invite', 'error', error);
    return respond({ success: false, error: 'An unexpected error occurred' }, 500);
  }
});
