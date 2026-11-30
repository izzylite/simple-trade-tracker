/**
 * Caller authentication for ai-trading-agent. Shared by chat mode (index.ts)
 * and reminder mode (reminderHandler.ts). The gateway's verify_jwt only checks
 * that a token is a valid project JWT — it does NOT bind the request's userId
 * to the caller, so every mode must resolve the caller here.
 */
import { log, createServiceClient } from '../_shared/supabase.ts';

export type CallerAuth = { kind: 'service' } | { kind: 'user'; userId: string };

/**
 * Constant-time string comparison for service-role bearer match.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Identify the caller from the Authorization header.
 *  - service-role key  → trusted server-to-server call (body.userId is honoured)
 *  - user JWT         → the user it belongs to (body.userId must match)
 *  - anything else    → null (reject)
 */
export async function authenticateCaller(
  req: Request
): Promise<CallerAuth | null> {
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7);

  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (serviceKey && constantTimeEqual(token, serviceKey)) {
    return { kind: 'service' };
  }

  try {
    const client = createServiceClient();
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    return { kind: 'user', userId: data.user.id };
  } catch (err) {
    log(`Caller JWT verify failed: ${err instanceof Error ? err.message : String(err)}`, 'warn');
    return null;
  }
}
