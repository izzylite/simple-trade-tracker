import {
  createAuthenticatedClient,
  createServiceClient,
  errorResponse,
  handleCors,
  log,
  parseJsonBody,
  successResponse,
} from '../_shared/supabase.ts';

Deno.serve(async (req) => {
  const cors = handleCors(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  const authed = await createAuthenticatedClient(req);
  if (!authed) return errorResponse('Unauthorized', 401);

  const body = await parseJsonBody<{ cancel?: boolean }>(req);
  if (typeof body?.cancel !== 'boolean') {
    return errorResponse('Missing cancel flag', 400);
  }

  const service = createServiceClient();
  const { data } = await service
    .from('subscriptions')
    .select('tier, status')
    .eq('user_id', authed.user.id)
    .maybeSingle();
  const sub = data as { tier: string; status: string } | null;
  if (!sub || sub.tier === 'free') {
    return errorResponse('No paid subscription on file', 400);
  }

  const update = body.cancel
    ? { cancel_at_period_end: true, pending_change: null }
    : { cancel_at_period_end: false };
  const { error } = await service
    .from('subscriptions')
    .update(update)
    .eq('user_id', authed.user.id);
  if (error) {
    log('Cancel update failed', 'error', error);
    return errorResponse('Could not update subscription', 500);
  }

  log(body.cancel ? 'Cancellation scheduled' : 'Cancellation reverted', 'info', {
    userId: authed.user.id,
  });
  return successResponse({ cancel_at_period_end: body.cancel });
});
