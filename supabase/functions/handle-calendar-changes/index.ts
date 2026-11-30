/**
 * Handle Calendar Changes Edge Function
 *
 * Invoked by the notify_calendar_deletions() DB trigger (pg_net) on calendar
 * INSERT / UPDATE / DELETE, authenticated by the X-Calendar-Webhook-Secret header.
 * All logic lives in handler.ts so it can be tested without starting a server.
 */
import { handleCalendarChanges } from './handler.ts';

Deno.serve(handleCalendarChanges);
