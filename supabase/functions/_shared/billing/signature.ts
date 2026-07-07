import { constantTimeEquals } from '../crypto.ts';

export async function hmacSha512Hex(
  secret: string,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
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
 * Paystack signs webhooks with HMAC-SHA512 of the RAW request body using
 * the API secret key (there is no separate webhook secret); the hex digest
 * arrives in the `x-paystack-signature` header.
 */
export async function verifyPaystackSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
): Promise<boolean> {
  if (!signatureHeader) return false;
  const expected = await hmacSha512Hex(secret, rawBody);
  return constantTimeEquals(expected, signatureHeader.toLowerCase());
}
