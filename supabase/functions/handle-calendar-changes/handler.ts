/**
 * Handle Calendar Changes — request handler (Deno.serve wiring lives in index.ts).
 *
 * Triggered by the `notify_calendar_deletions()` DB trigger (pg_net) on calendar
 * INSERT / UPDATE / DELETE:
 *   DELETE - cascading cleanup (images, share links, trades)
 *   INSERT - placeholder for future logic
 *   UPDATE - processes the mark_for_deletion flag (set by the app's permanent-delete
 *            action and the cleanup-scheduler cron) by cleaning up and deleting the row
 *
 * Auth: the endpoint is verify_jwt=false (a DB trigger can't present a JWT), so the
 * trigger authenticates with the Vault-held `calendar_webhook_secret`, sent as the
 * X-Calendar-Webhook-Secret header. The header is checked BEFORE the body is read.
 *
 * Defence in depth: the body is never the sole basis for a destructive action.
 * UPDATE re-reads the calendar row and only deletes when the DB says it's marked;
 * DELETE only cleans up once the calendar row is confirmed gone.
 */
import {
  createServiceClient,
  errorResponse,
  successResponse,
  handleCors,
  log,
  parseJsonBody,
} from '../_shared/supabase.ts';
import { constantTimeEquals } from '../_shared/crypto.ts';
import { canDeleteImage, deleteTradeImages } from '../_shared/utils.ts';
import type { Calendar, Trade, CalendarWebhookPayload } from '../_shared/types.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** A rejection that maps to a specific HTTP status in the main handler. */
class RequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

// The shared webhook secret lives ONLY in Vault (generated server-side, never in
// env/config). Fetch it once per warm isolate via a service-role-only RPC and cache.
let cachedWebhookSecret: string | null = null;

async function getExpectedSecret(): Promise<string | null> {
  if (cachedWebhookSecret) return cachedWebhookSecret;
  const supabase = createServiceClient();
  const { data, error } = await supabase.rpc('get_calendar_webhook_secret');
  if (error || typeof data !== 'string' || data.length === 0) {
    log('Failed to load calendar_webhook_secret via RPC', 'error', error);
    return null;
  }
  cachedWebhookSecret = data;
  return cachedWebhookSecret;
}

/** Test hook: drop the per-isolate secret cache. */
export function resetWebhookSecretCacheForTests(): void {
  cachedWebhookSecret = null;
}

/** Returns an error Response when the request is not from the trigger, else null. */
async function authorizeWebhook(req: Request): Promise<Response | null> {
  const expectedSecret = await getExpectedSecret();
  if (!expectedSecret) {
    log('calendar webhook secret unavailable — refusing to process', 'error');
    return errorResponse('Webhook not configured', 500);
  }
  const providedSecret = req.headers.get('x-calendar-webhook-secret') ?? '';
  if (!constantTimeEquals(providedSecret, expectedSecret)) {
    log('handle-calendar-changes auth failed', 'warn', { hasHeader: providedSecret.length > 0 });
    return errorResponse('Unauthorized', 401);
  }
  return null;
}

type CalendarDeletionState =
  Pick<Calendar, 'id' | 'user_id' | 'mark_for_deletion' | 'deletion_date'>;

/** Authoritative calendar row (or null when it no longer exists). */
async function loadCalendarRow(calendarId: string): Promise<CalendarDeletionState | null> {
  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('calendars')
    .select('id, user_id, mark_for_deletion, deletion_date')
    .eq('id', calendarId)
    .maybeSingle();
  if (error) {
    log('Failed to load calendar row', 'error', error);
    throw new RequestError(500, 'Failed to load calendar');
  }
  return (data as CalendarDeletionState | null) ?? null;
}

/**
 * Get all trades for a calendar to identify images
 */
async function getCalendarTrades(calendarId: string): Promise<Trade[]> {
  const supabase = createServiceClient();
  const { data: trades, error } = await supabase
    .from('trades')
    .select('*')
    .eq('calendar_id', calendarId);
  if (error) {
    log('Error fetching calendar trades', 'error', error);
    throw error;
  }
  return trades || [];
}

/**
 * Extract all image IDs from trades
 */
function extractImageIds(trades: Trade[]): Set<string> {
  const imageIds = new Set<string>();
  trades.forEach((trade) => {
    if (trade.images && Array.isArray(trade.images)) {
      trade.images.forEach((image: Record<string, unknown>) => {
        if (image && typeof image.id === 'string') {
          imageIds.add(image.id);
        }
      });
    }
  });
  return imageIds;
}

/**
 * Clean up images associated with deleted calendar
 */
async function cleanupCalendarImages(calendarId: string, userId: string): Promise<number> {
  log(`Starting image cleanup for calendar ${calendarId}`);
  const trades = await getCalendarTrades(calendarId);
  log(`Found ${trades.length} trades in calendar`);
  const imageIdsToCheck = extractImageIds(trades);
  log(`Found ${imageIdsToCheck.size} images to check for deletion`);
  if (imageIdsToCheck.size === 0) {
    log('No images to process');
    return 0;
  }
  const supabase = createServiceClient();
  const deleteChecks = await Promise.all(Array.from(imageIdsToCheck).map(async (imageId) => ({
    imageId,
    canDelete: await canDeleteImage(supabase, imageId, calendarId, true),
  })));
  const imageIdsToDelete = deleteChecks.filter((c) => c.canDelete).map((c) => c.imageId);
  deleteChecks.forEach(({ imageId, canDelete }) => {
    log(canDelete
      ? `Image ${imageId} can be safely deleted`
      : `Image ${imageId} cannot be deleted - exists in related calendars`);
  });
  log(`Will delete ${imageIdsToDelete.length} images`);
  if (imageIdsToDelete.length === 0) {
    log('No images to delete after safety check');
    return 0;
  }
  const { successCount, totalCount } = await deleteTradeImages(
    supabase, imageIdsToDelete, userId, log,
  );
  log(`Image cleanup completed: ${successCount}/${totalCount} images deleted`);
  return successCount;
}

/**
 * Delete all trades associated with the calendar
 */
async function deleteCalendarTrades(calendarId: string): Promise<number> {
  log(`Deleting trades for calendar ${calendarId}`);
  const supabase = createServiceClient();
  const { error, count } = await supabase.from('trades').delete().eq('calendar_id', calendarId);
  if (error) {
    log('Error deleting calendar trades', 'error', error);
    throw error;
  }
  const deletedCount = count || 0;
  log(`Deleted ${deletedCount} trades`);
  return deletedCount;
}

/**
 * Clean up shared links associated with the calendar
 */
async function cleanupSharedLinks(calendarId: string): Promise<number> {
  log(`Cleaning up shared links for calendar ${calendarId}`);
  const supabase = createServiceClient();
  let totalDeleted = 0;
  const tables = ['shared_trades', 'shared_calendars'] as const;
  for (const table of tables) {
    const { error, count } = await supabase.from(table).delete().eq('calendar_id', calendarId);
    if (error) {
      log(`Error deleting ${table} links`, 'error', error);
    } else {
      totalDeleted += count || 0;
      log(`Deleted ${count || 0} ${table} links`);
    }
  }
  log(`Total shared links deleted: ${totalDeleted}`);
  return totalDeleted;
}

/**
 * Cleanup shared by the DELETE path and the UPDATE (mark_for_deletion) path.
 * Callers MUST have verified, from the DB, that the calendar is gone or marked.
 */
async function runCalendarCleanup(
  calendarId: string,
  userId: string,
): Promise<Record<string, unknown>> {
  const cleanupResults = await Promise.allSettled([
    cleanupCalendarImages(calendarId, userId),
    cleanupSharedLinks(calendarId),
  ]);
  const tradesDeleted = await deleteCalendarTrades(calendarId);
  const [images, links] = cleanupResults;
  const imagesDeleted = images.status === 'fulfilled' ? images.value : 0;
  const sharedLinksDeleted = links.status === 'fulfilled' ? links.value : 0;
  cleanupResults.forEach((result, index) => {
    if (result.status === 'rejected') {
      const operation = ['image cleanup', 'shared links cleanup'][index];
      log(`Error in ${operation}`, 'error', result.reason);
    }
  });
  const cleanupSummary = {
    images_deleted: imagesDeleted,
    trades_deleted: tradesDeleted,
    shared_links_deleted: sharedLinksDeleted,
  };
  log(`Calendar cleanup completed for ${calendarId}`, 'info', cleanupSummary);
  return {
    message: 'Calendar deletion cleanup completed successfully',
    calendar_id: calendarId,
    cleanup_summary: cleanupSummary,
  };
}

/**
 * Handle calendar deletion (AFTER DELETE trigger — pg_net delivers after commit,
 * so the row must already be gone). user_id comes from old_record and is used
 * only for the storage path, after shape validation.
 */
async function handleDelete(
  calendarId: string,
  oldRecord: Calendar | undefined,
): Promise<Record<string, unknown>> {
  log(`Processing DELETE operation for calendar ${calendarId}`);
  if (oldRecord?.id !== calendarId) {
    throw new RequestError(400, 'old_record.id does not match calendar_id');
  }
  const userId = oldRecord.user_id;
  if (!isUuid(userId)) {
    throw new RequestError(400, 'Invalid old_record.user_id');
  }
  if (await loadCalendarRow(calendarId)) {
    log(`DELETE received but calendar ${calendarId} still exists — refusing cleanup`, 'warn');
    throw new RequestError(409, 'Calendar still exists');
  }
  return runCalendarCleanup(calendarId, userId);
}

/**
 * Handle calendar insert
 */
function handleInsert(calendarId: string): Record<string, unknown> {
  log(`Processing INSERT operation for calendar ${calendarId}`);
  return {
    message: 'Calendar INSERT acknowledged - no action taken',
    calendar_id: calendarId,
    operation: 'INSERT',
  };
}

/** Delete the calendar row itself — guarded so only a still-marked row is removed. */
async function deleteMarkedCalendar(calendarId: string): Promise<void> {
  log(`Deleting calendar ${calendarId} after successful cleanup`);
  const supabase = createServiceClient();
  const { error } = await supabase
    .from('calendars')
    .delete()
    .eq('id', calendarId)
    .eq('mark_for_deletion', true);
  if (error) {
    log(`Failed to delete calendar ${calendarId} after cleanup`, 'error', error);
    throw new Error(`Cleanup successful but deletion failed: ${error.message}`);
  }
  log(`Successfully deleted calendar ${calendarId}`);
}

/**
 * Handle calendar update. The payload only NARROWS when we act (this UPDATE must
 * have changed deletion_date onto a marked row); the decision to delete is made
 * from the re-read DB row, never from new_record alone.
 */
async function handleUpdate(
  calendarId: string,
  oldRecord: Calendar | undefined,
  newRecord: Calendar | undefined,
): Promise<Record<string, unknown>> {
  log(`Processing UPDATE operation for calendar ${calendarId}`);
  if (!newRecord?.mark_for_deletion || !newRecord?.deletion_date) {
    return {
      message: 'Calendar UPDATE acknowledged - no action taken',
      calendar_id: calendarId,
      operation: 'UPDATE',
    };
  }
  if (oldRecord?.deletion_date === newRecord.deletion_date) {
    log(`Calendar ${calendarId} marked for deletion but deletion_date didn't change - skipping`);
    return {
      message: 'Calendar marked for deletion but no date change - skipping',
      calendar_id: calendarId,
      operation: 'UPDATE',
    };
  }

  const row = await loadCalendarRow(calendarId);
  if (!row) {
    log(`Calendar ${calendarId} no longer exists - nothing to delete`);
    return {
      message: 'Calendar not found - no action taken',
      calendar_id: calendarId,
      operation: 'UPDATE',
    };
  }
  if (!row.mark_for_deletion || !row.deletion_date) {
    log(`UPDATE payload claims ${calendarId} is marked but DB row is not — skipping`, 'warn');
    return {
      message: 'Calendar is not marked for deletion - no action taken',
      calendar_id: calendarId,
      operation: 'UPDATE',
    };
  }
  if (!isUuid(row.user_id)) {
    throw new RequestError(500, 'Calendar has no valid owner');
  }

  log(`Calendar ${calendarId} marked for deletion - processing cleanup`);
  const cleanupResult = await runCalendarCleanup(calendarId, row.user_id);
  await deleteMarkedCalendar(calendarId);
  return {
    message: 'Calendar cleanup and deletion completed successfully',
    calendar_id: calendarId,
    operation: 'UPDATE -> DELETE',
    cleanup_summary: cleanupResult.cleanup_summary,
  };
}

/** Route a validated payload to its operation handler. */
function dispatch(payload: CalendarWebhookPayload): Promise<Record<string, unknown>> | null {
  const { calendar_id: calendarId, operation, old_record, new_record } = payload;
  switch (operation) {
    case 'DELETE':
      return handleDelete(calendarId, old_record);
    case 'INSERT':
      return Promise.resolve(handleInsert(calendarId));
    case 'UPDATE':
      return handleUpdate(calendarId, old_record, new_record);
    default:
      return null;
  }
}

/**
 * Main request handler
 */
export async function handleCalendarChanges(req: Request): Promise<Response> {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  // Shared-secret auth BEFORE reading the body.
  const authFailure = await authorizeWebhook(req);
  if (authFailure) return authFailure;

  try {
    log('Calendar changes webhook received');
    const payload = await parseJsonBody<CalendarWebhookPayload>(req);
    if (!payload) {
      return errorResponse('Invalid JSON payload', 400);
    }
    log('Processing calendar change', 'info', {
      operation: payload.operation,
      calendar_id: payload.calendar_id,
      user_id: payload.user_id,
    });
    if (!payload.calendar_id || !payload.user_id) {
      return errorResponse('Missing calendar_id or user_id', 400);
    }
    if (!isUuid(payload.calendar_id)) {
      return errorResponse('Invalid calendar_id', 400);
    }
    if (!payload.operation) {
      return errorResponse('Missing operation type', 400);
    }
    const pending = dispatch(payload);
    if (!pending) {
      return errorResponse(`Unknown operation: ${payload.operation}`, 400);
    }
    return successResponse(await pending);
  } catch (error) {
    if (error instanceof RequestError) {
      return errorResponse(error.message, error.status);
    }
    log('Error processing calendar changes webhook', 'error', error);
    return errorResponse('Internal server error', 500);
  }
}
