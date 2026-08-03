import { constantTimeEquals } from '../crypto.ts';

export type WebhookAuthMethod = 'hmac' | 'hash';

export interface WebhookVerification {
  valid: boolean;
  /**
   * Which header carried the proof. 'hmac' proves the body was not tampered
   * with; 'hash' only proves the sender knew the shared secret. Callers MUST
   * re-verify state against the API on the 'hash' path — see billing-webhook.
   */
  method: WebhookAuthMethod | null;
}

export async function hmacSha256Hex(
  secret: string,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(payload),
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verify a Flutterwave webhook.
 *
 * Flutterwave ships two mutually exclusive schemes and which one you get
 * depends on account vintage and API version:
 *
 *  - `flutterwave-signature`: HMAC-SHA256 hex of the RAW body, keyed by the
 *    dashboard secret hash. Real integrity — the payload cannot be altered.
 *  - `verif-hash`: the dashboard secret hash echoed verbatim. Proves the
 *    sender knew a shared secret and NOTHING about the body, so a tampered
 *    payload with a correct hash passes. Unlike Paystack (HMAC-SHA512 always),
 *    this is the common v3 case, which is why the handler re-verifies every
 *    event against the API before granting entitlement.
 *
 * HMAC is preferred whenever present; verif-hash is a compatibility fallback.
 */
export async function verifyFlutterwaveWebhook(
  rawBody: string,
  headers: Headers,
  secretHash: string,
): Promise<WebhookVerification> {
  const hmacHeader = headers.get('flutterwave-signature');
  if (hmacHeader) {
    const expected = await hmacSha256Hex(secretHash, rawBody);
    return {
      valid: constantTimeEquals(expected, hmacHeader.toLowerCase()),
      method: 'hmac',
    };
  }

  const hashHeader = headers.get('verif-hash');
  if (hashHeader) {
    return {
      valid: constantTimeEquals(secretHash, hashHeader),
      method: 'hash',
    };
  }

  return { valid: false, method: null };
}
