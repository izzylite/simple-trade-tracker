/**
 * Trade Repository
 * Handles Supabase operations for trade entities
 */

import {
  AbstractBaseRepository,
  RepositoryConfig,
  RepositoryResult
} from 'services/repositories/BaseRepository';
import { Trade } from 'features/calendar/types/dualWrite';
import { logger } from 'utils/logger';

// Supabase imports
import { supabase } from 'config/supabase';


// Storage imports
import { uploadTradeImage } from 'services/supabaseStorageService';
import { TradeImage } from 'features/calendar/components/trades/TradeForm';

// Economic events imports
import { tradeEconomicEventService } from 'features/events/services/tradeEconomicEventService';
import {
  ASSET_TAG_GROUP,
  getRelevantCurrenciesFromTags,
} from 'features/events/services/instrumentCatalog';
import { tradeTimeToISO } from 'features/calendar/utils/tradeTimes';
import { TradeEconomicEvent } from 'features/calendar/types/dualWrite';

 

/**
 * Safely parse a date value, returning a valid Date or fallback
 */
const parseDate = (dateValue: any, fallback: Date = new Date()): Date => {
  if (!dateValue) return fallback;
  const parsed = new Date(dateValue);
  return isNaN(parsed.getTime()) ? fallback : parsed;
};

/**
 * Safely parse an optional date value, returning Date or undefined
 */
const parseOptionalDate = (dateValue: any): Date | undefined => {
  if (!dateValue) return undefined;
  const parsed = new Date(dateValue);
  return isNaN(parsed.getTime()) ? undefined : parsed;
};

/**
 * Parse the optional entry/exit instants (timestamptz strings) into Dates.
 * Also used for raw realtime records that bypass transformSupabaseTrade.
 */
export const parseTradeTimes = (data: any): Pick<Trade, 'entry_time' | 'exit_time'> => ({
  entry_time: parseOptionalDate(data.entry_time),
  exit_time: parseOptionalDate(data.exit_time),
});

/**
 * Safely convert a date value to ISO string
 * Handles both Date objects and string values
 */
const toISOString = (dateValue: Date | string | undefined | null): string => {
  if (!dateValue) return new Date().toISOString();
  if (typeof dateValue === 'string') return dateValue;
  if (dateValue instanceof Date) return dateValue.toISOString();
  return new Date(dateValue).toISOString();
};

/**
 * Sort tags alphabetically (case-insensitive)
 * Optimized for performance with 1000+ trades by using faster comparison
 */
const sortTags = (tags: string[] | undefined): string[] => {
  if (!tags || tags.length === 0) return [];
  // Faster comparison for ASCII-safe tags (5-15% improvement with large datasets)
  return [...tags].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
};

/**
 * Transform Supabase trade data to Trade type
 * Converts string dates to Date objects with validation
 * Sorts tags alphabetically for consistent display
 */
const transformSupabaseTrade = (data: any): Trade => {
  return {
    ...data,
    trade_date: parseDate(data.trade_date),
    created_at: parseDate(data.created_at),
    updated_at: parseDate(data.updated_at),
    shared_at: parseOptionalDate(data.shared_at),
    ...parseTradeTimes(data),
    tags: sortTags(data.tags),
  } as Trade;
};

/**
 * Transform a raw row selected with a field subset: only the requested fields
 * are copied, with date-typed fields parsed into Dates.
 */
const transformPartialTrade = <K extends keyof Trade>(
  item: Record<string, any>,
  fields: K[]
): Pick<Trade, K> => {
  const partial: Partial<Trade> = {};
  for (const field of fields) {
    if (field === 'trade_date' && item.trade_date) {
      partial.trade_date = new Date(item.trade_date);
    } else if (field in item) {
      const isTime = field === 'entry_time' || field === 'exit_time';
      (partial as any)[field] = isTime ? parseOptionalDate(item[field]) : item[field];
    }
  }
  return partial as Pick<Trade, K>;
};

/** The columns the chart dialog's trade markers need: no notes, images or events. */
const CHART_TRADE_FIELDS: (keyof Trade)[] = [
  'id', 'calendar_id', 'trade_date', 'entry_time', 'exit_time', 'tags', 'amount',
  'trade_type', 'direction', 'entry_price', 'exit_price', 'stop_loss', 'take_profit',
];
const CHART_TRADE_SELECT = CHART_TRADE_FIELDS.join(',');
const CHART_TRADES_PAGE_SIZE = 1000; // PostgREST's per-response row cap
const CHART_TRADES_MAX_PAGES = 20; // safety stop: 20k trades of one symbol
const RECENT_TAGS_LIMIT = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export class TradeRepository extends AbstractBaseRepository<Trade> {
  constructor(config?: Partial<RepositoryConfig>) {
    super(config);
  }

  // =====================================================
  // READ OPERATIONS
  // =====================================================

  async findById(id: string): Promise<Trade | null> {
    try {
      const { data, error } = await supabase
        .from('trades')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (error) {
        logger.error('Error finding trade by ID:', error);
        return null;
      }

      return data ? transformSupabaseTrade(data) : null;
    } catch (error) {
      logger.error('Error finding trade by ID:', error);
      return null;
    }
  }

  async findByUserId(
    userId: string,
    options?: {
      limit?: number;
      orderBy?: 'trade_date' | 'created_at';
      ascending?: boolean;
    }
  ): Promise<Trade[]> {
    try {
      const { limit, orderBy = 'created_at', ascending = false } = options || {};

      let query = supabase
        .from('trades')
        .select('*')
        .eq('user_id', userId)
        .order(orderBy, { ascending });

      if (limit) {
        query = query.limit(limit);
      }

      const { data, error } = await query;

      if (error) {
        logger.error('Error finding trades by user ID:', error);
        return [];
      }

      return data ? data.map(item => transformSupabaseTrade(item)) : [];
    } catch (error) {
      logger.error('Error finding trades by user ID:', error);
      return [];
    }
  }

  async findByCalendarId(calendarId: string): Promise<Trade[]> {
    // PostgREST caps a single response at 1000 rows by default (cloud
    // Supabase max_rows). Page through with .range() until exhausted so
    // every caller (export, initial calendar mount, dynamic-risk recalc,
    // duplicate-calendar) gets the full dataset at scale instead of being
    // silently truncated to the first 1000 trades.
    const PAGE_SIZE = 1000;
    const MAX_PAGES = 200; // hard safety stop (>200k trades on one calendar)
    const all: Trade[] = [];

    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE;
        const to = from + PAGE_SIZE - 1;

        const { data, error } = await supabase
          .from('trades')
          .select('*')
          .eq('calendar_id', calendarId)
          // Stable order required so paging doesn't miss/duplicate rows
          // when inserts land mid-pagination.
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to);

        if (error) {
          logger.error('Error finding trades by calendar ID:', error);
          return all;
        }
        if (!data || data.length === 0) break;

        for (const row of data) all.push(transformSupabaseTrade(row));

        if (data.length < PAGE_SIZE) break;
      }
    } catch (error) {
      logger.error('Error finding trades by calendar ID:', error);
      return all;
    }

    return all;
  }

  /**
   * Fetch only pinned trades for a calendar
   * Optimized query that only retrieves trades where is_pinned = true
   * @param calendarId - Calendar ID to fetch pinned trades from
   * @returns Array of pinned trades
   */
  async fetchPinnedTrades(calendarId: string): Promise<Trade[]> {
    try {
      const { data, error } = await supabase
        .from('trades')
        .select('*')
        .eq('calendar_id', calendarId)
        .eq('is_pinned', true)
        .order('trade_date', { ascending: false });

      if (error) {
        logger.error('Error fetching pinned trades:', error);
        return [];
      }

      logger.log(`📌 Fetched ${data?.length || 0} pinned trades for calendar ${calendarId}`);
      return data ? data.map(item => transformSupabaseTrade(item)) : [];
    } catch (error) {
      logger.error('Error fetching pinned trades:', error);
      return [];
    }
  }

  /**
   * Fetch trades that have a specific economic event
   * Uses cleaned_name, currency, and impact for matching
   * @param calendarId - Calendar ID to search within
   * @param cleanedEventName - Normalized event name (from cleanEventNameForPinning)
   * @param currency - Event currency (e.g., 'USD', 'EUR')
   * @param impact - Event impact level ('High', 'Medium', 'Low')
   * @returns Array of trades with the matching event
   */
  async fetchTradesByEvent(
    calendarId: string,
    cleanedEventName: string,
    currency: string,
    impact: string,
    session?: string
  ): Promise<Trade[]> {
    try {
      const normalizedName = cleanedEventName.toLowerCase();

      // Query trades where economic_events JSONB array contains an object with matching:
      // - cleaned_name
      // - currency
      // - impact
      let query = supabase
        .from('trades')
        .select('*')
        .eq('calendar_id', calendarId)
        .not('economic_events', 'is', null)
        .filter('economic_events', 'cs', JSON.stringify([{
          cleaned_name: normalizedName,
          currency,
          impact
        }]));

      if (session) {
        query = query.eq('session', session);
      }

      const { data, error } = await query
        .order('trade_date', { ascending: false });

      if (error) {
        logger.error('Error fetching trades by event:', error);
        return [];
      }

      return data ? data.map(item => transformSupabaseTrade(item)) : [];
    } catch (error) {
      logger.error('Error fetching trades by event:', error);
      return [];
    }
  }

  /**
   * Fetch trades that have a specific economic event across all of a user's
   * calendars. Cross-calendar variant of `fetchTradesByEvent` — used by the
   * user-scoped Events page where there is no single calendar context.
   * @param userId - User ID to scope the query to (cuts across all calendars)
   * @param cleanedEventName - Normalized event name (from cleanEventNameForPinning)
   * @param currency - Event currency (e.g., 'USD', 'EUR')
   * @param impact - Event impact level ('High', 'Medium', 'Low')
   * @returns Array of trades across all the user's calendars with a matching event
   */
  async fetchUserTradesByEvent(
    userId: string,
    cleanedEventName: string,
    currency: string,
    impact: string,
    session?: string
  ): Promise<Trade[]> {
    try {
      const normalizedName = cleanedEventName.toLowerCase();

      let query = supabase
        .from('trades')
        .select('*')
        .eq('user_id', userId)
        .not('economic_events', 'is', null)
        .filter('economic_events', 'cs', JSON.stringify([{
          cleaned_name: normalizedName,
          currency,
          impact
        }]));

      if (session) {
        query = query.eq('session', session);
      }

      const { data, error } = await query
        .order('trade_date', { ascending: false });

      if (error) {
        logger.error('Error fetching user trades by event:', error);
        return [];
      }

      return data ? data.map(item => transformSupabaseTrade(item)) : [];
    } catch (error) {
      logger.error('Error fetching user trades by event:', error);
      return [];
    }
  }

  /**
   * Fetch trade counts for multiple economic events using parallel server-side queries
   * Uses PostgreSQL JSONB containment operator (@>) for efficient database-side filtering
   * Runs all count queries in parallel for optimal performance
   * Returns a Map of event ID to trade count
   * @param calendarId - Calendar ID to search within
   * @param events - Array of economic events with id, event_name, currency, and impact
   * @returns Map of event ID to trade count
   */
  async fetchTradeCountsByEvents(
    calendarId: string,
    events: Array<{ id: string; event_name: string; currency: string; impact: string; session?: string }>
  ): Promise<Map<string, number>> {
    try {
      if (events.length === 0) {
        return new Map();
      }

      // Import cleanEventNameForPinning here to avoid circular dependencies
      const { cleanEventNameForPinning } = await import('features/events/utils/eventNameUtils');

      // Create parallel count queries for each event
      // Each query uses the JSONB containment operator (cs) to count on server-side
      const countPromises = events.map(async (event) => {
        const cleanedName = cleanEventNameForPinning(event.event_name).toLowerCase();

        // Build JSONB filter for this specific event signature
        const eventFilter = JSON.stringify([{
          cleaned_name: cleanedName,
          currency: event.currency,
          impact: event.impact
        }]);

        // Execute server-side count query using head:true to avoid downloading data
        let query = supabase
          .from('trades')
          .select('*', { count: 'exact', head: true })
          .eq('calendar_id', calendarId)
          .not('economic_events', 'is', null)
          .filter('economic_events', 'cs', eventFilter);

        if (event.session) {
          query = query.eq('session', event.session);
        }

        const { count, error } = await query;

        if (error) {
          logger.error(`Error counting trades for event ${event.id}:`, error);
          return { eventId: event.id, count: 0 };
        }

        return { eventId: event.id, count: count || 0 };
      });

      // Execute all count queries in parallel
      const results = await Promise.all(countPromises);

      // Build result map from parallel query results
      const countMap = new Map<string, number>();
      results.forEach(({ eventId, count }) => {
        countMap.set(eventId, count);
      });

      logger.log(`📊 Fetched trade counts for ${events.length} events using ${events.length} parallel server-side queries`);
      return countMap;
    } catch (error) {
      logger.error('Error fetching trade counts by events:', error);
      return new Map();
    }
  }

  async findAll(): Promise<Trade[]> {
    try {
      const { data, error } = await supabase
        .from('trades')
        .select('*');

      if (error) {
        logger.error('Error finding all trades:', error);
        return [];
      }

      return data ? data.map(item => transformSupabaseTrade(item)) : [];
    } catch (error) {
      logger.error('Error finding all trades:', error);
      return [];
    }
  }

  /**
   * Search and filter trades with server-side pagination
   * @param calendarId - Calendar ID to search within
   * @param options - Search and filter options
   * @returns Paginated search results
   */
  async searchTrades(
    calendarId: string,
    options: {
      searchQuery?: string;
      selectedTags?: string[];
      dateFilter?: {
        type: 'all' | 'single' | 'range';
        startDate?: Date | null;
        endDate?: Date | null;
      };
      tradeTypes?: ('win' | 'loss' | 'breakeven')[];
      pinnedOnly?: boolean;
      page?: number;
      pageSize?: number;
    } = {}
  ): Promise<{
    trades: Trade[];
    totalCount: number;
    hasMore: boolean;
    currentPage: number;
    totalPages: number;
  }> {
    try {
      const {
        searchQuery = '',
        selectedTags = [],
        dateFilter = { type: 'all' },
        tradeTypes = [],
        pinnedOnly = false,
        page = 1,
        pageSize = 20
      } = options;

      // Calculate pagination
      const offset = (page - 1) * pageSize;

      // Start building the query
      let query = supabase
        .from('trades')
        .select('*', { count: 'exact' })
        .eq('calendar_id', calendarId);

      // Apply text search if provided
      if (searchQuery.trim()) {
        const searchTerms = searchQuery
          .toLowerCase()
          .split(/[,;\s]+/)
          .map(term => term.trim())
          .filter(term => term.length > 0);

        // Check if search is a full UUID (for exact ID match)
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const isFullUuid = searchTerms.length === 1 && uuidRegex.test(searchTerms[0]);

        if (isFullUuid) {
          // Exact UUID match
          query = query.eq('id', searchTerms[0]);
        } else if (searchTerms.length > 0) {
          // For each search term, apply AND logic (all terms must match)
          searchTerms.forEach(term => {
            // Use OR across all searchable fields
            // economic_events_text is a computed column that contains all event names
            // Note: id is UUID type and can't be searched with ilike directly
            query = query.or(
              `name.ilike.%${term}%,` +
              `notes.ilike.%${term}%,` +
              `session.ilike.%${term}%,` +
              `tags.cs.{${term}},` +
              `economic_events_text.ilike.%${term}%`
            );
          });
        }
      }

      // Apply tag filtering (AND logic - trade must have ALL selected tags)
      if (selectedTags.length > 0) {
        // Use contains operator to check if tags array contains all selected tags
        query = query.contains('tags', selectedTags);
      }

      // Apply date filtering
      if (dateFilter.type === 'single' && dateFilter.startDate) {
        const startOfDay = new Date(dateFilter.startDate);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(dateFilter.startDate);
        endOfDay.setHours(23, 59, 59, 999);

        query = query
          .gte('trade_date', startOfDay.toISOString())
          .lte('trade_date', endOfDay.toISOString());
      } else if (dateFilter.type === 'range' && dateFilter.startDate && dateFilter.endDate) {
        const startOfDay = new Date(dateFilter.startDate);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(dateFilter.endDate);
        endOfDay.setHours(23, 59, 59, 999);

        query = query
          .gte('trade_date', startOfDay.toISOString())
          .lte('trade_date', endOfDay.toISOString());
      }

      // Apply trade type filtering
      if (tradeTypes.length > 0) {
        query = query.in('trade_type', tradeTypes);
      }

      // Apply pinned-only filtering
      if (pinnedOnly) {
        query = query.eq('is_pinned', true);
      }

      // Apply sorting (newest first)
      query = query.order('trade_date', { ascending: false });

      // Apply pagination
      query = query.range(offset, offset + pageSize - 1);

      // Execute query
      const { data, count, error } = await query;

      if (error) {
        logger.error('Error searching trades:', error);
        throw error;
      }

      // Transform results
      const trades = data ? data.map(item => transformSupabaseTrade(item)) : [];
      const totalCount = count || 0;
      const totalPages = Math.ceil(totalCount / pageSize);
      const hasMore = totalCount > offset + pageSize;

      return {
        trades,
        totalCount,
        hasMore,
        currentPage: page,
        totalPages
      };
    } catch (error) {
      logger.error('Error searching trades:', error);
      return {
        trades: [],
        totalCount: 0,
        hasMore: false,
        currentPage: 1,
        totalPages: 0
      };
    }
  }

  /**
   * Get trades for a specific month
   * Used for on-demand loading when user selects a month in SelectDateDialog
   * @param calendarId - Calendar ID to search within
   * @param year - Year (e.g., 2024)
   * @param month - Month index (0-11, where 0 = January)
   * @param fields - Optional array of fields to select (e.g., ['trade_date', 'amount'])
   * @returns Array of trades (full or partial based on fields parameter)
   */
  async getTradesByMonth<K extends keyof Trade>(
    calendarId: string,
    year: number,
    month: number,
    fields?: K[]
  ): Promise<Pick<Trade, K>[]> {
    try {
      // Validate month (0-11)
      if (month < 0 || month > 11) {
        logger.error('Invalid month index:', month);
        return [];
      }

      // Calculate start and end of month
      const startOfMonth = new Date(year, month, 1);
      startOfMonth.setHours(0, 0, 0, 0);

      const endOfMonth = new Date(year, month + 1, 0); // Last day of month
      endOfMonth.setHours(23, 59, 59, 999);

      // Build select clause - use specific fields or all
      const selectClause = fields ? fields.join(',') : '*';

      logger.log(`📅 Fetching trades for ${year}-${month + 1} (fields: ${selectClause})`);

      // Query trades for the month
      const { data, error } = await supabase
        .from('trades')
        .select(selectClause)
        .eq('calendar_id', calendarId)
        .gte('trade_date', startOfMonth.toISOString())
        .lte('trade_date', endOfMonth.toISOString())
        .order('trade_date', { ascending: false });

      if (error) {
        logger.error('Error fetching trades by month:', error);
        throw error;
      }

      // Transform data - for partial fields, only transform what's needed
      const trades = data ? (data as Record<string, any>[]).map(item =>
        fields
          ? transformPartialTrade(item, fields)
          : (transformSupabaseTrade(item) as Pick<Trade, K>)
      ) : [];

      logger.log(`✅ Found ${trades.length} trades for ${year}-${month + 1}`);

      return trades;
    } catch (error) {
      logger.error('Error in getTradesByMonth:', error);
      return [];
    }
  }

  /**
   * Get trades for a specific day
   * Used for calculating day total P&L in DayHeader
   * @param calendarId - Calendar ID to search within
   * @param date - The date to get trades for
   * @param fields - Optional array of fields to select (e.g., ['amount'])
   * @returns Array of trades (full or partial based on fields parameter)
   */
  async getTradesByDay<K extends keyof Trade>(
    calendarId: string,
    date: Date,
    fields?: K[]
  ): Promise<Pick<Trade, K>[]> {
    try {
      // Calculate start and end of day
      const startOfDay = new Date(date);
      startOfDay.setHours(0, 0, 0, 0);

      const endOfDay = new Date(date);
      endOfDay.setHours(23, 59, 59, 999);

      // Build select clause - use specific fields or all
      const selectClause = fields ? fields.join(',') : '*';

      const { data, error } = await supabase
        .from('trades')
        .select(selectClause)
        .eq('calendar_id', calendarId)
        .gte('trade_date', startOfDay.toISOString())
        .lte('trade_date', endOfDay.toISOString())
        .order('trade_date', { ascending: false });

      if (error) {
        logger.error('Error fetching trades by day:', error);
        throw error;
      }

      // Transform data based on whether specific fields were requested
      const trades = data ? (data as Record<string, any>[]).map(item =>
        fields
          ? transformPartialTrade(item, fields)
          : (transformSupabaseTrade(item) as Pick<Trade, K>)
      ) : [];

      logger.log(`✅ Found ${trades.length} trades for ${date.toDateString()}`);

      return trades;
    } catch (error) {
      logger.error('Error in getTradesByDay:', error);
      return [];
    }
  }

  /**
   * Get all trades within a specific date range
   * Used for loading visible calendar range (including overflow days from adjacent months)
   * @param calendarId - Calendar ID
   * @param startDate - Start date (inclusive)
   * @param endDate - End date (inclusive)
   */
  async getTradesByDateRange(
    calendarId: string,
    startDate: Date,
    endDate: Date
  ): Promise<Trade[]> {
    try {
      const start = new Date(startDate);
      start.setHours(0, 0, 0, 0);

      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);

      logger.log(`📅 Fetching trades for date range (${start.toISOString()} to ${end.toISOString()})`);

      const { data, error } = await supabase
        .from('trades')
        .select('*')
        .eq('calendar_id', calendarId)
        .gte('trade_date', start.toISOString())
        .lte('trade_date', end.toISOString())
        .order('trade_date', { ascending: false });

      if (error) {
        logger.error('Error fetching trades by date range:', error);
        throw error;
      }

      const trades = data ? data.map(item => transformSupabaseTrade(item)) : [];

      logger.log(`✅ Found ${trades.length} trades for date range`);

      return trades;
    } catch (error) {
      logger.error('Error in getTradesByDateRange:', error);
      return [];
    }
  }

  /**
   * Trades of one symbol with an entry or exit time, for the chart dialog's markers.
   * Lean columns only, so a multi-year window stays cheap. The range is widened by a day
   * on each side so a trade whose times cross midnight (trade_date is its day) is not
   * missed. Pages past PostgREST's 1000-row cap. Unlike its siblings this throws: the
   * dialog needs to tell "no trades" from "could not load".
   * Rows keep only the selected columns (no invented created_at/updated_at).
   * `signal` cancels the request on the wire; an aborted query throws like any other error.
   */
  async getChartTrades(
    calendarId: string,
    symbol: string,
    from: Date,
    to: Date,
    signal?: AbortSignal
  ): Promise<Trade[]> {
    const lo = new Date(from.getTime() - DAY_MS).toISOString();
    const hi = new Date(to.getTime() + DAY_MS).toISOString();
    const trades: Trade[] = [];

    for (let page = 0; page < CHART_TRADES_MAX_PAGES; page++) {
      const start = page * CHART_TRADES_PAGE_SIZE;
      const query = supabase
        .from('trades')
        .select(CHART_TRADE_SELECT)
        .eq('calendar_id', calendarId)
        .gte('trade_date', lo)
        .lte('trade_date', hi)
        .contains('tags', [`${ASSET_TAG_GROUP}:${symbol}`])
        .or('entry_time.not.is.null,exit_time.not.is.null')
        // Stable order so paging neither skips nor repeats rows.
        .order('trade_date', { ascending: true })
        .order('id', { ascending: true })
        .range(start, start + CHART_TRADES_PAGE_SIZE - 1);
      const { data, error } = await (signal ? query.abortSignal(signal) : query);

      if (error) throw error;
      const rows = (data ?? []) as unknown as Record<string, any>[];
      for (const row of rows) trades.push(transformPartialTrade(row, CHART_TRADE_FIELDS));
      if (rows.length < CHART_TRADES_PAGE_SIZE) break;
    }
    return trades;
  }

  /**
   * Tag lists (one per trade) of the calendar's most recent trades since `since`, for
   * picking the chart's default symbol. Bounded to the newest 1000: "most traded" is
   * stable under that sample. Throws on error.
   */
  async getRecentTradeTags(calendarId: string, since: Date): Promise<string[][]> {
    const { data, error } = await supabase
      .from('trades')
      .select('tags')
      .eq('calendar_id', calendarId)
      .gte('trade_date', since.toISOString())
      .order('trade_date', { ascending: false })
      .limit(RECENT_TAGS_LIMIT);

    if (error) throw error;
    return ((data ?? []) as { tags: string[] | null }[]).map((row) => row.tags ?? []);
  }

  /**
   * Get trades for a specific year with pagination support
   * Used for lazy-loading in TradeGalleryDialog
   * @param calendarId - Calendar ID
   * @param year - Year (e.g., 2024)
   * @param page - Page number (1-indexed)
   * @param pageSize - Number of trades per page
   * @returns Paginated result with trades ordered by date (ascending - Jan to Dec)
   */
  async getTradesForYearPaginated(
    calendarId: string,
    year: number,
    page: number = 1,
    pageSize: number = 20
  ): Promise<{
    trades: Trade[];
    totalCount: number;
    hasMore: boolean;
    currentPage: number;
    totalPages: number;
  }> {
    try {
      // Calculate date range for the year
      const startOfYear = new Date(year, 0, 1);
      startOfYear.setHours(0, 0, 0, 0);
      const endOfYear = new Date(year, 11, 31);
      endOfYear.setHours(23, 59, 59, 999);

      // Calculate pagination offset
      const offset = (page - 1) * pageSize;

      logger.log(`📅 Fetching trades for year ${year}, page ${page} (offset: ${offset}, pageSize: ${pageSize})`);

      // Query with count for total
      const { data, count, error } = await supabase
        .from('trades')
        .select('*', { count: 'exact' })
        .eq('calendar_id', calendarId)
        .gte('trade_date', startOfYear.toISOString())
        .lte('trade_date', endOfYear.toISOString())
        .order('trade_date', { ascending: true }) // Jan to Dec
        .range(offset, offset + pageSize - 1);

      if (error) {
        logger.error('Error fetching trades for year:', error);
        throw error;
      }

      const trades = data ? data.map(item => transformSupabaseTrade(item)) : [];
      const totalCount = count || 0;
      const totalPages = Math.ceil(totalCount / pageSize);
      const hasMore = totalCount > offset + pageSize;

      logger.log(`✅ Found ${trades.length} trades for year ${year}, page ${page}/${totalPages} (total: ${totalCount})`);

      return {
        trades,
        totalCount,
        hasMore,
        currentPage: page,
        totalPages
      };
    } catch (error) {
      logger.error('Error in getTradesForYearPaginated:', error);
      return {
        trades: [],
        totalCount: 0,
        hasMore: false,
        currentPage: page,
        totalPages: 0
      };
    }
  }

  // =====================================================
  // SUPABASE OPERATIONS
  // =====================================================
 
  async bulkDelete(
    trades: Trade[],
    batchSize: number = 50
  ): Promise<RepositoryResult<number>> {
    return await this.withRetryAndErrorHandling(async () => {

      const tradeIds = trades?.map(t => t.id) || [];

      if (tradeIds.length === 0) {
        logger.log(`ℹ️ No existing trades to delete`);
        return {
          success: true,
          data: 0,
          timestamp: new Date(),
          operation: 'bulkDelete'
        };
      }

      logger.log(`🗑️ Found ${tradeIds.length} existing trades to delete`);

      // Delete in batches to avoid timeout
      const totalBatches = Math.ceil(tradeIds.length / batchSize);
      let totalDeleted = 0;

      for (let i = 0; i < tradeIds.length; i += batchSize) {
        const batch = tradeIds.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;

        logger.log(`🗑️ Deleting batch ${batchNumber}/${totalBatches} (${batch.length} trades)...`);

        const { error: deleteError } = await supabase
          .from('trades')
          .delete()
          .in('id', batch);

        if (deleteError) {
          logger.error(`Error deleting batch ${batchNumber}:`, deleteError);
          throw deleteError;
        }

        totalDeleted += batch.length;
        logger.log(`✅ Deleted batch ${batchNumber}/${totalBatches} (${batch.length} trades)`);

        // Small delay between batches
        if (batchNumber < totalBatches) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }

      logger.log(`✅ Deleted ${totalDeleted} existing trades in ${totalBatches} batches`);

      return {
        success: true,
        data: totalDeleted,
        timestamp: new Date(),
        operation: 'bulkDelete'
      };
    }, 'bulkDelete', `Bulk deleting trades for calendar`);
  }

  /**
   * Efficiently bulk create multiple trades in batched database operations
   * Processes trades in batches to avoid payload size limits and timeouts
   *
   * @param calendar_id - Calendar ID for all trades
   * @param trades - Array of trade data to create (partial trades)
   * @param batchSize - Number of trades to create per batch (default: 25)
   * @returns RepositoryResult with created trades
   *
   * @example
   * ```typescript
   * const newTrades = [
   *   { amount: 100, trade_type: 'win', ... },
   *   { amount: -50, trade_type: 'loss', ... }
   * ];
   * const result = await tradeRepository.bulkCreate('cal1', newTrades);
   * ```
   */
  async bulkCreate(
    calendar_id : string,
    trades: Partial<Trade>[],
    batchSize: number = 25
  ): Promise<RepositoryResult<Trade[]>> {
    return await this.withRetryAndErrorHandling(async () => {
      if (trades.length === 0) {
        return {
          success: true,
          data: [],
          timestamp: new Date(),
          operation: 'bulkCreate'
        };
      }

      // Get current user from Supabase Auth
      const { data: { user }, error: userError } = await supabase.auth.getUser();

      if (userError || !user) {
        throw new Error('User not authenticated');
      }

      const now = new Date();
 
      const tradesForCreate = trades.map(trade => ({
        id: trade.id || crypto.randomUUID(),
        calendar_id: calendar_id,
        user_id: user.id, // Use authenticated user's ID for RLS
        name: trade.name,
        trade_type: trade.trade_type,
        trade_date: toISOString(trade.trade_date || now), 
        session: trade.session,
        amount: trade.amount,
        entry_price: trade.entry_price ?? null,
        exit_price: trade.exit_price ?? null,
        stop_loss: trade.stop_loss ?? null,
        take_profit: trade.take_profit ?? null,
        risk_to_reward: trade.risk_to_reward ?? null,
        partials_taken: trade.partials_taken ?? null,
        direction: trade.direction ?? null,
        entry_time: tradeTimeToISO(trade.entry_time),
        exit_time: tradeTimeToISO(trade.exit_time),
        tags: sortTags(trade.tags),
        notes: trade.notes || '',
        images: trade.images || [],
        economic_events: trade.economic_events || [],
        is_temporary: trade.is_temporary ?? false,
        is_pinned: trade.is_pinned ?? false,
        share_link: trade.share_link ?? null,
        is_shared: trade.is_shared ?? false,
        shared_at: trade.shared_at ? trade.shared_at.toISOString() : null,
        created_at: now.toISOString(),
        updated_at: now.toISOString()
      }));

      // Process trades in batches to avoid payload size limits
      const allCreatedTrades: Trade[] = [];
      const failedBatches: number[] = [];
      const totalBatches = Math.ceil(tradesForCreate.length / batchSize);

      logger.log(`📦 Processing ${tradesForCreate.length} trades in ${totalBatches} batches of ${batchSize}...`);

      for (let i = 0; i < tradesForCreate.length; i += batchSize) {
        const batch = tradesForCreate.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;

        logger.log(`📤 Inserting batch ${batchNumber}/${totalBatches} (${batch.length} trades)...`);

        try {
          const { data, error } = await supabase
            .from('trades')
            .insert(batch)
            .select();

          if (error) {
            logger.error(`❌ Error creating batch ${batchNumber}:`, error);
            failedBatches.push(batchNumber);

            // Try to process remaining batches instead of failing completely
            logger.log(`⚠️ Skipping batch ${batchNumber}, continuing with next batch...`);
            continue;
          }

          // Transform the results back to Trade objects
          const batchCreatedTrades = data ? data.map(item => transformSupabaseTrade(item)) : [];
          allCreatedTrades.push(...batchCreatedTrades);

          logger.log(`✅ Batch ${batchNumber}/${totalBatches} created (${batchCreatedTrades.length} trades)`);

          // Add a small delay between batches to avoid overwhelming the server
          if (batchNumber < totalBatches) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        } catch (batchError) {
          logger.error(`❌ Exception in batch ${batchNumber}:`, batchError);
          failedBatches.push(batchNumber);
          logger.log(`⚠️ Skipping batch ${batchNumber}, continuing with next batch...`);
        }
      }

      if (failedBatches.length > 0) {
        logger.warn(`⚠️ ${failedBatches.length} batches failed: ${failedBatches.join(', ')}`);
        logger.log(`✅ Successfully created ${allCreatedTrades.length} trades (${failedBatches.length * batchSize} trades failed)`);
      } else {
        logger.log(`✅ Successfully bulk created ${allCreatedTrades.length} trades in ${totalBatches} batches`);
      }

      return {
        success: true,
        data: allCreatedTrades,
        timestamp: new Date(),
        operation: 'bulkCreate'
      };
    }, 'bulkCreate', `Bulk creating ${trades.length} trades`);
  }

  /**
   * Efficiently bulk update multiple trades in batched database operations
   * Processes trades in batches to avoid payload size limits and timeouts
   *
   * @param trades - Array of complete Trade objects to update
   * @param batchSize - Number of trades to update per batch (default: 25)
   * @returns RepositoryResult with updated trades
   *
   * @example
   * ```typescript
   * const updatedTrades = trades.map(trade => ({
   *   ...trade,
   *   tags: [...trade.tags, 'new-tag']
   * }));
   * const result = await tradeRepository.bulkUpdate(updatedTrades);
   * ```
   */
  async bulkUpdate(trades: Trade[], batchSize: number = 25): Promise<RepositoryResult<Trade[]>> {
    return await this.withRetryAndErrorHandling(async () => {
      if (trades.length === 0) {
        return {
          success: true,
          data: [],
          timestamp: new Date(),
          operation: 'bulkUpdate'
        };
      }

      // Prepare trades for update - convert Date objects to ISO strings.
      // direction / entry_time / exit_time are deliberately omitted: a partial-field
      // load must not be able to wipe them through this upsert.
      const tradesForUpdate = trades.map(trade => ({
        id: trade.id,
        calendar_id: trade.calendar_id,
        user_id: trade.user_id,
        name: trade.name,
        trade_type: trade.trade_type,
        trade_date: toISOString(trade.trade_date),
        session: trade.session,
        amount: trade.amount,
        entry_price: trade.entry_price ?? null,
        exit_price: trade.exit_price ?? null,
        stop_loss: trade.stop_loss ?? null,
        take_profit: trade.take_profit ?? null,
        risk_to_reward: trade.risk_to_reward ?? null,
        partials_taken: trade.partials_taken ?? null,
        tags: sortTags(trade.tags),
        notes: trade.notes || '',
        images: trade.images || [],
        economic_events: trade.economic_events || [],
        is_temporary: trade.is_temporary ?? false,
        is_pinned: trade.is_pinned ?? false,
        share_link: trade.share_link ?? null,
        is_shared: trade.is_shared ?? false,
        shared_at: trade.shared_at ? trade.shared_at.toISOString() : null,
        share_id: trade.share_id ?? null,
        updated_at: new Date().toISOString()
      }));

      // Process trades in batches to avoid payload size limits
      const allUpdatedTrades: Trade[] = [];
      const failedBatches: number[] = [];
      const totalBatches = Math.ceil(tradesForUpdate.length / batchSize);

      logger.log(`📦 Processing ${tradesForUpdate.length} trades in ${totalBatches} batches of ${batchSize}...`);

      for (let i = 0; i < tradesForUpdate.length; i += batchSize) {
        const batch = tradesForUpdate.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;

        logger.log(`📤 Updating batch ${batchNumber}/${totalBatches} (${batch.length} trades)...`);

        try {
          const { data, error } = await supabase
            .from('trades')
            .upsert(batch, {
              onConflict: 'id',
              ignoreDuplicates: false
            })
            .select();

          if (error) {
            logger.error(`❌ Error updating batch ${batchNumber}:`, error);
            failedBatches.push(batchNumber);

            // Try to process remaining batches instead of failing completely
            logger.log(`⚠️ Skipping batch ${batchNumber}, continuing with next batch...`);
            continue;
          }

          // Transform the results back to Trade objects
          const batchUpdatedTrades = data ? data.map(item => transformSupabaseTrade(item)) : [];
          allUpdatedTrades.push(...batchUpdatedTrades);

          logger.log(`✅ Batch ${batchNumber}/${totalBatches} updated (${batchUpdatedTrades.length} trades)`);

          // Add a small delay between batches to avoid overwhelming the server
          if (batchNumber < totalBatches) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        } catch (batchError) {
          logger.error(`❌ Exception in batch ${batchNumber}:`, batchError);
          failedBatches.push(batchNumber);
          logger.log(`⚠️ Skipping batch ${batchNumber}, continuing with next batch...`);
        }
      }

      if (failedBatches.length > 0) {
        logger.warn(`⚠️ ${failedBatches.length} batches failed: ${failedBatches.join(', ')}`);
        logger.log(`✅ Successfully updated ${allUpdatedTrades.length} trades (${failedBatches.length * batchSize} trades failed)`);
      } else {
        logger.log(`✅ Successfully bulk updated ${allUpdatedTrades.length} trades in ${totalBatches} batches`);
      }

      return {
        success: true,
        data: allUpdatedTrades,
        timestamp: new Date(),
        operation: 'bulkUpdate'
      };
    }, 'bulkUpdate', `Bulk updating ${trades.length} trades`);
  }

  /**
   * Fetch economic events for a trade based on its date, session, and tags
   * This is a helper method used during trade creation and updates
   *
   * @param tradeDate - The date of the trade
   * @param session - The trading session (Asia, London, NY AM, NY PM)
   * @param tags - The trade tags (used to derive the relevant currencies from the trade's instruments)
   * @param existingEvents - Existing economic events (if any)
   * @returns Array of economic events for the trade
   */
  private async fetchEconomicEventsForTrade(
    tradeDate: Date,
    session?: string,
    tags?: string[],
    existingEvents?: TradeEconomicEvent[]
  ): Promise<TradeEconomicEvent[]> {
    // Return existing events if already provided
    if (existingEvents && existingEvents.length > 0) {
      return existingEvents;
    }

    // Only fetch events if session is provided
    if (!session) {
      return [];
    }
    if (!tags) {
      return [];
    }

    try {
      // Extract currencies from trade tags
      const currencies = tags ? getRelevantCurrenciesFromTags(tags) : [];

      // Fetch economic events for this trade session
      const economicEvents = await tradeEconomicEventService.fetchEventsForTrade(
        tradeDate,
        session,
        currencies.length > 0 ? currencies : undefined
      );

      logger.log(`📊 Fetched ${economicEvents.length} economic events for trade session ${session}`);
      return economicEvents;
    } catch (error) {
      logger.error('Failed to fetch economic events for trade:', error);
      // Return empty array on error - don't block trade creation/update
      return [];
    }
  }

  protected async createInSupabase(entity: Omit<Trade, 'id' | 'created_at' | 'updated_at'>): Promise<Trade> {
    // Get current user from Supabase Auth
    const { data: { user }, error: userError } = await supabase.auth.getUser();

    if (userError || !user) {
      throw new Error('User not authenticated');
    }

    // Use existing ID if provided (entity might have it despite TypeScript type), otherwise generate new one
    const tradeId = (entity as any).id || crypto.randomUUID();

    // Fetch economic events for this trade if not already provided
    const economicEvents = await this.fetchEconomicEventsForTrade(
      entity.trade_date,
      entity.session,
      entity.tags || [], // Pass raw tags; fetchEconomicEventsForTrade derives the currencies
      entity.economic_events
    );

    // Create complete trade object with timestamps and economic events
    const completeTrade: Trade = {
      ...entity,
      id: tradeId,
      user_id: user.id,
      economic_events: economicEvents,
      created_at: new Date(),
      updated_at: new Date()
    } as Trade;

    // Use the transactional function to create trade and update calendar tags
    const result = await this.addTradeWithTags(entity.calendar_id, completeTrade);

    if (!result.tradeId) {
      throw new Error('Failed to create trade');
    }
 
    return completeTrade;
  }

  protected async updateInSupabase(id: string, updates: Partial<Trade>): Promise<Trade> {
    // First, get the existing trade to merge with updates
    const existingTrade = await this.findById(id);
    if (!existingTrade) {
      throw new Error(`Trade not found: ${id}`);
    }

    // Determine if we need to fetch new economic events
    // Only fetch if: session changed or date changed (these determine which events are relevant)
    const shouldFetchEvents =
      (updates.session && updates.session !== existingTrade.session) ||
      (updates.trade_date && new Date(updates.trade_date).getTime() !== existingTrade.trade_date.getTime());

    // Fetch economic events if needed
    let economicEvents = updates.economic_events || existingTrade.economic_events;
    if (shouldFetchEvents) {
      const tradeDate = updates.trade_date || existingTrade.trade_date;
      const session = updates.session || existingTrade.session;
      const tags = updates.tags || existingTrade.tags;

      economicEvents = await this.fetchEconomicEventsForTrade(
        tradeDate,
        session,
        tags,
        updates.economic_events // Don't override if explicitly provided
      );
    }

    // Merge existing trade with updates and economic events
    const completeTrade: Trade = {
      ...existingTrade,
      ...updates,
      economic_events: economicEvents,
      id: existingTrade.id, // Ensure ID doesn't change
      updated_at: new Date()
    };

    // Use the transactional function to update trade and calendar tags
    const result = await this.updateTradeWithTags(
      id,
      existingTrade.calendar_id,
      completeTrade
    );

    if (!result.success) {
      throw new Error('Failed to update trade');
    }
 

    return result.trade;
  }

  protected async deleteInSupabase(id: string): Promise<boolean> {
    // Delete the trade (images are stored as JSONB array, so they're deleted automatically)
    const { error } = await supabase
      .from('trades')
      .delete()
      .eq('id', id);

    if (error) {
      throw error; // Let the error handler parse this
    }

    return true;
  }

  // =====================================================
  // IMAGE UPLOAD OPERATIONS
  // =====================================================

  /**
   * Generate a unique image ID for a file
   * Creates a timestamp-based ID with the original filename
   */
  generateImageId(file: File): string {
    const timestamp = Date.now();
    const extension = file.name.split(".").pop() || "jpg";
    return `${timestamp}_image.${extension}`;
  }

  /**
   * Upload an image for a trade
   * This is the main method that uploads to storage and returns image metadata
   */
  async uploadImage(
    calendarId: string,
    filename: string,
    file: File,
    width?: number,
    height?: number,
    caption?: string
  ): Promise<TradeImage> {
    try {
      return await uploadTradeImage(
        calendarId,
        filename,
        file,
        width,
        height,
        caption
      );
    } catch (error) {
      logger.error("Error uploading image:", error);
      throw error;
    }
  }

  // =====================================================
  // TRANSACTIONAL TRADE OPERATIONS (RPC)
  // =====================================================

  /**
   * Add a trade using the transactional PostgreSQL function
   * This atomically creates the trade AND updates calendar tags in a single transaction
   */
  async addTradeWithTags(
    calendarId: string,
    trade: Trade,
  ): Promise<{ tradeId: string; tagsUpdated: boolean }> {
    try {
      // Prepare trade data for the transactional function
      // Note: Numeric values are passed as numbers, not strings
      const tradeData = {
        id: trade.id,
        name: trade.name,
        trade_type: trade.trade_type,
        trade_date: toISOString(trade.trade_date),
        session: trade.session || null, // Convert empty string to null for DB constraint
        amount: trade.amount,
        entry_price: trade.entry_price ?? null,
        exit_price: trade.exit_price ?? null,
        stop_loss: trade.stop_loss ?? null,
        take_profit: trade.take_profit ?? null,
        risk_to_reward: trade.risk_to_reward ?? null,
        partials_taken: trade.partials_taken,
        direction: trade.direction ?? null,
        entry_time: tradeTimeToISO(trade.entry_time),
        exit_time: tradeTimeToISO(trade.exit_time),
        notes: trade.notes,
        tags: sortTags(trade.tags),
        images: trade.images || [],
        economic_events: trade.economic_events || [],
        is_temporary: trade.is_temporary,
      };

      // Call the transactional PostgreSQL function
      const { data, error } = await supabase.rpc("add_trade_with_tags", {
        p_trade: tradeData,
        p_calendar_id: calendarId,
      });

      if (error) {
        throw error;
      }

      if (!data?.success) {
        throw new Error("Failed to create trade");
      }

      logger.log(
        `Trade created successfully. Trade ID: ${data.trade_id}, Tags updated: ${data.tags_updated}`,
      );

      return {
        tradeId: data.trade_id,
        tagsUpdated: data.tags_updated,
      };
    } catch (error) {
      logger.error("Error adding trade with tags:", error);
      throw error;
    }
  }

  /**
   * Update a trade using the transactional PostgreSQL function
   * This atomically updates the trade AND calendar tags in a single transaction
   */
  async updateTradeWithTags(
    tradeId: string,
    calendarId: string,
    trade: Trade,
  ): Promise<{ success: boolean; tagsUpdated: boolean, trade: Trade }> {
    try {
       
      // Call the transactional PostgreSQL function
      const { data, error } = await supabase.rpc("update_trade_with_tags", {
        p_trade_id: tradeId,
        p_trade_updates: {
          ...trade,
          trade_date: toISOString(trade.trade_date),
          session: trade.session || null, // Convert empty string to null for DB constraint
          tags: sortTags(trade.tags),
        },
        p_calendar_id: calendarId,
      });

      if (error) {
        throw error;
      }

      if (!data?.success) {
        throw new Error("Failed to update trade");
      }

      logger.log(
        `Trade updated successfully. Trade ID: ${tradeId}, Tags updated: ${data.tags_updated}`,
      );

      return {
        success: data.success,
        tagsUpdated: data.tags_updated,
        trade
      };
    } catch (error) {
      logger.error("Error updating trade with tags:", error);
      throw error;
    }
  }

  /**
   * Delete a trade using the transactional PostgreSQL function
   * This atomically deletes the trade (stats updated by trigger)
   * Images are deleted via the handle-trade-changes edge function webhook
   */
  async deleteTradeTransactional(tradeId: string): Promise<boolean> {
    try {
      // Call the transactional PostgreSQL function to delete the trade
      const { data, error } = await supabase.rpc("delete_trade_transactional", {
        p_trade_id: tradeId,
      });

      if (error) {
        throw error;
      }

      if (!data?.success) {
        throw new Error("Failed to delete trade");
      }

      logger.log(`Trade deleted successfully. Trade ID: ${tradeId}`);

      return data.success;
    } catch (error) {
      logger.error("Error deleting trade transactionally:", error);
      throw error;
    }
  }

  /**
   * Get cumulative PnL for all trades before a given date
   */
  async getCumulativePnlBeforeDate(
    calendarId: string,
    beforeDate: Date
  ): Promise<number> {
    const { data, error } = await supabase
      .from('trades')
      .select('amount')
      .eq('calendar_id', calendarId)
      .lt('trade_date', beforeDate.toISOString());

    if (error) {
      logger.error('Error fetching cumulative PnL:', error);
      return 0;
    }

    return (data || []).reduce((sum, t) => sum + Number(t.amount), 0);
  }
}
