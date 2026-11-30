/**
 * Client for fetch-mql5-event batch mode.
 *
 * The edge function rejects batches larger than its MAX_BATCH_EVENTS (each
 * uncached event is an outbound MQL5 fetch). A busy day across every watched
 * currency can exceed that, so callers go through here: the list is split into
 * server-sized chunks, sent one chunk at a time, and the results are merged.
 */

import { supabase } from 'config/supabase';
import { logger } from 'utils/logger';

/** Keep in sync with MAX_BATCH_EVENTS in supabase/functions/fetch-mql5-event/index.ts. */
export const MQL5_MAX_BATCH_EVENTS = 25;

export interface Mql5BatchEvent {
  event_name: string;
  country: string;
}

export interface Mql5BatchResult {
  event_name: string;
  country: string;
  success: boolean;
  data?: Record<string, any>;
  error?: string;
}

export interface Mql5BatchOutcome {
  succeeded: number;
  failed: number;
  results: Mql5BatchResult[];
  /** Chunks whose request failed outright; their events have no entry in `results`. */
  failedChunks: number;
  totalChunks: number;
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`chunkArray: size must be a positive integer, got ${size}`);
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function fetchMql5EventsBatch(events: Mql5BatchEvent[]): Promise<Mql5BatchOutcome> {
  const chunks = chunkArray(events, MQL5_MAX_BATCH_EVENTS);
  const outcome: Mql5BatchOutcome = {
    succeeded: 0,
    failed: 0,
    results: [],
    failedChunks: 0,
    totalChunks: chunks.length,
  };

  for (const chunk of chunks) {
    const { data, error } = await supabase.functions.invoke('fetch-mql5-event', {
      body: { events: chunk },
    });
    if (error) {
      logger.error('❌ fetch-mql5-event batch chunk failed:', error);
      outcome.failedChunks += 1;
      continue;
    }
    const response = data as { succeeded?: number; failed?: number; results?: Mql5BatchResult[] };
    outcome.succeeded += response?.succeeded || 0;
    outcome.failed += response?.failed || 0;
    outcome.results.push(...(response?.results || []));
  }

  return outcome;
}
