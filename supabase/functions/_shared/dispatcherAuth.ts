/**
 * Service-to-service auth for functions fired by dispatch-orion-tasks
 * (run-asset-research, run-orion-task). These are verify_jwt=false, so the
 * shared ORION_DISPATCHER_SECRET in the X-Orion-Dispatcher-Secret header is the
 * only thing standing between the public internet and LLM + search spend.
 */
import { constantTimeEquals } from './crypto.ts';
import { errorResponse, log } from './supabase.ts';

export const DISPATCHER_SECRET_HEADER = 'x-orion-dispatcher-secret';

/**
 * Returns an error Response unless the request carries the dispatcher secret,
 * else null. Fails closed (500) when the secret isn't configured.
 */
export function requireDispatcherSecret(req: Request): Response | null {
  const expectedSecret = Deno.env.get('ORION_DISPATCHER_SECRET');
  if (!expectedSecret) {
    log('ORION_DISPATCHER_SECRET not set — refusing request', 'error');
    return errorResponse('Dispatcher not configured', 500);
  }
  const providedSecret = req.headers.get(DISPATCHER_SECRET_HEADER) ?? '';
  if (!constantTimeEquals(providedSecret, expectedSecret)) {
    log('Dispatcher secret check failed', 'warn', { hasHeader: providedSecret.length > 0 });
    return errorResponse('Unauthorized', 401);
  }
  return null;
}
