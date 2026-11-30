/**
 * Storage path validation for service-role storage operations.
 *
 * Image ids and storage paths reach the edge functions from user-controlled
 * data (a trade's `images` JSON, URLs inside note content / chat messages).
 * The functions then act on them with the SERVICE ROLE, which bypasses
 * storage RLS — so a crafted id like `../../<victimId>/trade-images/x.png`,
 * or a URL pointing at another user's object, must never reach
 * `storage.remove()`. Everything here fails closed: anything that is not
 * provably inside the owner's own prefix is rejected.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Real trade-image ids (see the frontend generators):
 *   - `${Date.now()}_${base36}.${ext}`  (calendarService.generateImageId)
 *   - `${Date.now()}_image.${ext}`      (TradeRepository.generateImageId, legacy)
 *   - `${uuid}${.ext}`                  (tradeCopyService.freshImageId)
 *   - `${uuid}`                         (CSV import — external URL, no object)
 * `ext` is the upload's file extension or MIME subtype (e.g. `svg+xml`), so
 * `+` and a space are allowed. No `/`, `\`, `%`, or control characters; the
 * first char must be alphanumeric (rules out `.`/`..` and hidden names) and
 * `..` is rejected anywhere.
 */
const IMAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,127}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isSafeImageId(value: unknown): value is string {
  return typeof value === 'string' && IMAGE_ID_RE.test(value) && !value.includes('..');
}

/**
 * `users/{userId}/trade-images/{imageId}` — the canonical trade-image object
 * path — or null when either component fails validation.
 */
export function buildTradeImagePath(userId: unknown, imageId: unknown): string | null {
  if (!isUuid(userId) || !isSafeImageId(imageId)) return null;
  return `users/${userId}/trade-images/${imageId}`;
}

/** Owner prefix per bucket (mirrors the upload paths in the codebase). */
const OWNER_PREFIX: Record<string, (userId: string) => string> = {
  // users/{uid}/trade-images/* and users/{uid}/note-images/*
  'trade-images': (userId) => `users/${userId}/`,
  // {uid}/{conversationId}/{messageId}-{hash}.{ext} (ai-trading-agent/imageRehost.ts)
  'ai-chat-images': (userId) => `${userId}/`,
};

// Each segment: starts alphanumeric, safe charset, no `..` (checked below).
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,254}$/;

/**
 * True only when `path` is a clean object path inside `userId`'s own prefix
 * of `bucket`. Used before deleting a path that was derived from a URL in
 * user-authored content (storage_cleanup_queue).
 */
export function isOwnedStoragePath(bucket: unknown, path: unknown, userId: unknown): boolean {
  if (typeof bucket !== 'string' || typeof path !== 'string' || !isUuid(userId)) return false;
  const prefixFor = OWNER_PREFIX[bucket];
  if (!prefixFor) return false;
  const prefix = prefixFor(userId);
  if (!path.startsWith(prefix) || path.length > 1024) return false;
  const rest = path.slice(prefix.length).split('/');
  return rest.every((seg) => PATH_SEGMENT_RE.test(seg) && !seg.includes('..'));
}
