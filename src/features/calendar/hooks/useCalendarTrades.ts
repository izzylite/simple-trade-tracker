/**
 * useCalendarTrades Hook
 *
 * Hook for fetching and managing trades for a specific calendar with real-time subscriptions.
 * Handles trade additions, updates, and deletions with optimistic updates.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { Calendar, Trade } from "../types/dualWrite";
import * as calendarService from "../services/calendarService";
import { useRealtimeSubscription } from "hooks/useRealtimeSubscription";
import { logger } from "utils/logger";
import {
  calculateEffectiveRiskPercentageAsync,
  calculateRiskAmount,
  amountFromRiskAmount,
  DynamicRiskSettings,
} from "../utils/dynamicRiskUtils";
import { supabase } from "config/supabase";
import { parseTradeTimes } from "services/repositories/TradeRepository";
import { useTradeSyncContextOptional } from "../contexts/TradeSyncContext";

/**
 * Module-level trade cache, keyed by calendar id. Survives hook unmount so
 * navigating between routes (Home → Performance → Home) reuses already-loaded
 * months instead of refetching them. Real-time subscriptions + Supabase
 * triggers keep entries fresh while the user is on a calendar; on the rare
 * remount the user sees instant data and a background revalidate.
 */
const MAX_CACHE_SIZE = 12;
type CalendarCacheBucket = {
  entries: Map<string, Map<string, Trade>>;
  order: string[];
};
const globalCalendarCaches = new Map<string, CalendarCacheBucket>();

function getCacheBucket(calendarId: string | undefined): CalendarCacheBucket {
  const key = calendarId ?? "__no_calendar__";
  let bucket = globalCalendarCaches.get(key);
  if (!bucket) {
    bucket = { entries: new Map(), order: [] };
    globalCalendarCaches.set(key, bucket);
  }
  return bucket;
}

export interface UseCalendarTradesOptions {
  /**
   * Calendar ID to fetch trades for
   */
  calendarId: string | undefined;
  selectedCalendar?: Calendar | null;
  setLoading: (
    loading: boolean,
    loadingAction: "loading" | "importing" | "exporting",
  ) => void;

  /**
   * Whether to enable real-time subscriptions
   * @default true
   */
  enableRealtime?: boolean;

}

/**
 * Custom hook to fetch and manage trades for a calendar with real-time updates
 */
export function useCalendarTrades(options: UseCalendarTradesOptions) {
  const { calendarId, selectedCalendar, enableRealtime = true, setLoading } =
    options;

  // Get trade sync context for broadcasting updates to other components
  const tradeSync = useTradeSyncContextOptional();

  // Use Map for O(1) lookups instead of array
  const [tradesMap, setTradesMap] = useState<Map<string, Trade>>(new Map());
  const [calendar, setCalendar] = useState<Calendar | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const [notification, setNotification] = useState<
    { message: string; type: "success" | "error" } | null
  >(null);
  const [updatingTradeIds, setUpdatingTradeIds] = useState<Set<string>>(
    new Set(),
  );

  // Cache for loaded trades to avoid redundant database queries.
  // Backed by `globalCalendarCaches` at module scope so the cache survives
  // hook unmount (e.g. navigating from /calendar → /performance → /calendar).
  // Key format inside `entries`: "month:YYYY-MM" or "range:START_ISO-END_ISO"
  const cacheBucket = useMemo(() => getCacheBucket(calendarId), [calendarId]);
  const tradesCache = cacheBucket.entries;

  // Pagination state for server-side pagination
  // Removed pagination state - we now load complete date ranges instead of pages

  // Debounce refs for batching rapid broadcast updates
  const calendarUpdateTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pendingCalendarUpdateRef = useRef<Calendar | null>(null);

  // useTransition for non-blocking state updates on heavy computations
  const [, startTransition] = useTransition();

  // Derive trades array from Map for backward compatibility
  // useMemo ensures we only create new array when Map changes
  const trades = useMemo(() => Array.from(tradesMap.values()), [tradesMap]);

  // Helper to update tradesMap with O(1) operations
  const updateTradesMap = useCallback((
    updater: (prev: Map<string, Trade>) => Map<string, Trade>,
  ) => {
    setTradesMap((prev) => updater(prev));
  }, []);

  const clearNotification = useCallback(() => setNotification(null), []);

  const isTradeUpdating = useCallback(
    (tradeId: string) => updatingTradeIds.has(tradeId),
    [updatingTradeIds],
  );

  // Helper for bulk updates (used in heavy computations)
  const setTradesFromArray = useCallback((tradesArray: Trade[]) => {
    const newMap = new Map<string, Trade>();
    for (const trade of tradesArray) {
      newMap.set(trade.id, trade);
    }
    setTradesMap(newMap);
  }, []);

  // Cache helper functions
  const generateMonthCacheKey = useCallback((year: number, month: number) => {
    return `month:${year}-${String(month + 1).padStart(2, '0')}`;
  }, []);

  const generateRangeCacheKey = useCallback((startDate: Date, endDate: Date) => {
    return `range:${startDate.toISOString()}-${endDate.toISOString()}`;
  }, []);

  const getCachedTrades = useCallback((cacheKey: string): Map<string, Trade> | null => {
    const cached = tradesCache.get(cacheKey);
    if (cached) {
      // Update LRU order - move this key to end (most recently used)
      const orderArray = cacheBucket.order;
      const index = orderArray.indexOf(cacheKey);
      if (index > -1) {
        orderArray.splice(index, 1);
      }
      orderArray.push(cacheKey);
      logger.log(`📦 Cache HIT for ${cacheKey} (${cached.size} trades)`);
      return cached;
    }
    logger.log(`📦 Cache MISS for ${cacheKey}`);
    return null;
  }, [tradesCache, cacheBucket]);

  const setCachedTrades = useCallback((cacheKey: string, trades: Map<string, Trade>) => {
    // Add to cache
    tradesCache.set(cacheKey, new Map(trades)); // Store a copy

    // Update LRU order
    const orderArray = cacheBucket.order;
    const index = orderArray.indexOf(cacheKey);
    if (index > -1) {
      orderArray.splice(index, 1);
    }
    orderArray.push(cacheKey);

    // Evict oldest entries if cache exceeds limit
    while (orderArray.length > MAX_CACHE_SIZE) {
      const oldestKey = orderArray.shift();
      if (oldestKey) {
        tradesCache.delete(oldestKey);
        logger.log(`📦 Cache EVICTED ${oldestKey} (exceeded ${MAX_CACHE_SIZE} limit)`);
      }
    }

    logger.log(`📦 Cache SET ${cacheKey} (${trades.size} trades, total cached: ${tradesCache.size})`);
  }, [tradesCache, cacheBucket]);

  const clearTradesCache = useCallback(() => {
    tradesCache.clear();
    cacheBucket.order.length = 0;
    logger.log('📦 Cache CLEARED');
  }, [tradesCache, cacheBucket]);

  /**
   * Update a specific trade in all relevant cache entries
   * More efficient than invalidating the entire cache
   * Handles date changes by removing from old caches and adding to new ones
   */
  const updateTradeInCache = useCallback((trade: Trade) => {
    const tradeDate = new Date(trade.trade_date);
    let removedCount = 0;
    let addedCount = 0;

    // First pass: Remove from all caches and track where it should be
    tradesCache.forEach((cachedTradesMap, cacheKey) => {
      const hadTrade = cachedTradesMap.has(trade.id);
      let shouldHaveTrade = false;

      if (cacheKey.startsWith('month:')) {
        // Extract year and month from key "month:YYYY-MM"
        const [, yearMonth] = cacheKey.split(':');
        const [year, month] = yearMonth.split('-').map(Number);

        // Check if trade belongs to this month based on NEW date
        shouldHaveTrade = tradeDate.getFullYear() === year && tradeDate.getMonth() === month - 1;
      } else if (cacheKey.startsWith('range:')) {
        // Extract date range from key "range:START_ISO-END_ISO"
        const [, dateRange] = cacheKey.split('range:');
        const [startISO, endISO] = dateRange.split('-');
        const startDate = new Date(startISO);
        const endDate = new Date(endISO);

        // Check if trade belongs to this range based on NEW date
        shouldHaveTrade = tradeDate >= startDate && tradeDate <= endDate;
      }

      // Update cache based on whether trade should be in this cache
      if (shouldHaveTrade && !hadTrade) {
        cachedTradesMap.set(trade.id, trade);
        addedCount++;
      } else if (shouldHaveTrade && hadTrade) {
        cachedTradesMap.set(trade.id, trade); // Update existing
        addedCount++;
      } else if (!shouldHaveTrade && hadTrade) {
        cachedTradesMap.delete(trade.id); // Remove from wrong cache
        removedCount++;
      }
    });

    if (addedCount > 0 || removedCount > 0) {
      logger.log(`📦 Cache UPDATED trade ${trade.id}: added to ${addedCount}, removed from ${removedCount} cached entries`);
    }
  }, [tradesCache]);

  /**
   * Remove a specific trade from all cache entries
   */
  const removeTradeFromCache = useCallback((tradeId: string, tradeDate?: Date) => {
    let removedCount = 0;

    tradesCache.forEach((cachedTradesMap, cacheKey) => {
      if (cachedTradesMap.has(tradeId)) {
        cachedTradesMap.delete(tradeId);
        removedCount++;
      }
    });

    if (removedCount > 0) {
      logger.log(`📦 Cache REMOVED trade ${tradeId} from ${removedCount} cached entries`);
    }
  }, [tradesCache]);

  /**
   * Fetch all trades for the calendar
   * Used internally for dynamic risk calculations (not for initial page load)
   */
  const fetchAllTrades = useCallback(async () => {
    setCalendar(selectedCalendar || null);
    if (!calendarId) {
      setTradesMap(new Map());
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const [calendar, allTrades] = await Promise.all([calendarService.getCalendar(calendarId),calendarService.getAllTrades(calendarId)])
      setCalendar(calendar);
      setTradesFromArray(allTrades);
      logger.log(  `✅ Loaded all ${allTrades.length} trades for calendar ${calendarId}`,);
    } catch (err) {
      const error = err instanceof Error
        ? err
        : new Error("Failed to fetch trades");
      logger.error("Error fetching trades:", error);
      setError(error);
      setTradesMap(new Map());
    } finally {
      setIsLoading(false);
    }
  }, [calendarId, setTradesFromArray, selectedCalendar]);


  useEffect(() => {
    setLoading(isLoading, "loading");
  }, [isLoading]);

  // Initialize calendar from selectedCalendar prop
  // This is needed because loadVisibleRangeTrades doesn't set calendar state
  useEffect(() => {
    if (selectedCalendar) {
      setCalendar(selectedCalendar);
    }
  }, [selectedCalendar]);

  /**
   * Cleanup on unmount or calendar change.
   * Trade cache is intentionally NOT cleared here — it lives in
   * `globalCalendarCaches` so navigating away and back reuses already-loaded
   * months instead of refetching them. Realtime + Supabase triggers keep
   * entries fresh while the user is on the calendar.
   */
  useEffect(() => {
    return () => {
      if (calendarUpdateTimeoutRef.current) {
        clearTimeout(calendarUpdateTimeoutRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendarId]);

  /**
   * Add a trade with optimistic update
   */
  const addTrade = useCallback(
    async (trade: Trade) => {
      if (!calendarId) {
        throw new Error("Calendar ID is required");
      }

      setUpdatingTradeIds((prev) => {
        const next = new Set(prev);
        next.add(trade.id);
        return next;
      });
      // Broadcast updating state to context (for TradeList progress indicators)
      tradeSync?.setTradeUpdating(trade.id, true);

      // Optimistic update - O(1) Map set
      updateTradesMap((prev) => {
        const next = new Map(prev);
        next.set(trade.id, trade);
        return next;
      });

      try {
        await calendarService.addTrade(calendarId, trade);
        logger.log(`✅ Trade added: ${trade.id}`);

        // Update cache with the new trade
        updateTradeInCache(trade);

        // Broadcast insert to other components (e.g., PerformanceCharts)
        tradeSync?.broadcastTradeInsert(trade);

        setNotification({
          message: "Trade added successfully",
          type: "success",
        });
        // Real-time subscription will handle the update
      } catch (err) {
        // Revert optimistic update on error - O(1) Map delete
        updateTradesMap((prev) => {
          const next = new Map(prev);
          next.delete(trade.id);
          return next;
        });
        logger.error("Error adding trade:", err);
        setNotification({
          message: err instanceof Error ? err.message : "Failed to add trade",
          type: "error",
        });
        throw err;
      } finally {
        setUpdatingTradeIds((prev) => {
          const next = new Set(prev);
          next.delete(trade.id);
          return next;
        });
        // Broadcast updating state to context
        tradeSync?.setTradeUpdating(trade.id, false);
      }
    },
    [calendarId, updateTradesMap, updateTradeInCache, tradeSync],
  );

  const handleUpdateTradeProperty = async (
    tradeId: string,
    updateCallback: (trade: Trade) => Trade,
    createIfNotExists?: (tradeId: string) => Trade,
  ): Promise<Trade | undefined> => {
    // Find the calendar from state
    if (!calendar) {
      throw new Error(`Calendar with ID ${calendarId} not found`);
    }

    setUpdatingTradeIds((prev) => {
      const next = new Set(prev);
      next.add(tradeId);
      return next;
    });
    // Broadcast updating state to context (for TradeList progress indicators)
    tradeSync?.setTradeUpdating(tradeId, true);

    try {
      // Check if trade exists in cached trades first
      let existingTrade = tradesMap.get(tradeId) || await calendarService.getTrade(calendar.id, tradeId);
      // If trade doesn't exist and we have a create function, create it
      if (!existingTrade && createIfNotExists) {
        // Create in database with all updates already applied
        const finalTrade = await calendarService.addTrade(
          calendar.id,
          updateCallback(createIfNotExists(tradeId)),
        );

        // O(1) Map set
        updateTradesMap((prev) => {
          const next = new Map(prev);
          next.set(finalTrade.id, finalTrade);
          return next;
        });

        // Update cache with the new trade
        updateTradeInCache(finalTrade);

        // Broadcast insert to other components (e.g., PerformanceCharts)
        tradeSync?.broadcastTradeInsert(finalTrade);

        setNotification({
          message: "Trade created successfully",
          type: "success",
        });
        return finalTrade;
      }
      if (!existingTrade) {
        throw new Error(`Trade with ID ${tradeId} not found`);
      }
      // Normal update flow for existing trades
      const result = await calendarService.updateTrade(
        existingTrade,
        updateCallback,
      );
      if (!result) {
        return undefined;
      }
      // O(1) Map set instead of O(n) map
      updateTradesMap((prev) => {
        const next = new Map(prev);
        next.set(tradeId, result);
        return next;
      });

      // Update cache with the updated trade
      updateTradeInCache(result);

      // Broadcast update to other components (e.g., PerformanceCharts)
      tradeSync?.broadcastTradeUpdate(result);

      setNotification({
        message: "Trade updated successfully",
        type: "success",
      });
      return result;
    } catch (error) {
      logger.error("Error updating trade:", error);
      setNotification({
        message: error instanceof Error
          ? error.message
          : "Failed to update trade",
        type: "error",
      });
      throw error;
    } finally {
      setUpdatingTradeIds((prev) => {
        const next = new Set(prev);
        next.delete(tradeId);
        return next;
      });
      // Broadcast updating state to context
      tradeSync?.setTradeUpdating(tradeId, false);
    }
  };

  /**
   * Delete trades with optimistic update
   */
  const deleteTrades = useCallback(
    async (tradeIds: string[]) => {
      if (!calendarId) {
        throw new Error("Calendar ID is required");
      }

      setUpdatingTradeIds((prev) => {
        const next = new Set(prev);
        tradeIds.forEach((id) => next.add(id));
        return next;
      });
      // Broadcast updating state to context (for TradeList progress indicators)
      tradeIds.forEach((id) => tradeSync?.setTradeUpdating(id, true));

      // Store previous map for rollback and collect trades for broadcast
      let previousMap: Map<string, Trade> = new Map();
      const deletedTrades: Trade[] = [];

      // Optimistic update - O(k) where k is number of trades to delete
      updateTradesMap((prev) => {
        previousMap = prev;
        const next = new Map(prev);
        for (const id of tradeIds) {
          const trade = prev.get(id);
          if (trade) {
            deletedTrades.push(trade);
          }
          next.delete(id);
        }
        return next;
      });

      try {
        // Delete trades one by one
        await Promise.all(
          tradeIds.map((tradeId) => calendarService.deleteTrade(tradeId)),
        );
        logger.log(`✅ Deleted ${tradeIds.length} trade(s)`);

        // Remove deleted trades from cache
        tradeIds.forEach((tradeId) => removeTradeFromCache(tradeId));

        // Broadcast delete to other components (e.g., PerformanceCharts)
        deletedTrades.forEach((trade) => tradeSync?.broadcastTradeDelete(trade));

        // Success/error snackbars for delete come from
        // TradeOperationsContext (GlobalTradeOperations renders the
        // retry-capable snackbar). Don't emit a duplicate here.
        // Real-time subscription will handle the update
      } catch (err) {
        // Revert optimistic update on error
        setTradesMap(previousMap);
        logger.error("Error deleting trades:", err);
        throw err;
      } finally {
        setUpdatingTradeIds((prev) => {
          const next = new Set(prev);
          tradeIds.forEach((id) => next.delete(id));
          return next;
        });
        // Broadcast updating state to context
        tradeIds.forEach((id) => tradeSync?.setTradeUpdating(id, false));
      }
    },
    [calendarId, updateTradesMap, removeTradeFromCache, tradeSync],
  );

  // Function to handle dynamic risk toggle
  const handleToggleDynamicRisk = useCallback(async (
    useActualAmounts: boolean,
  ) => {
    // Use calendar from hook state
    if (!calendar) return;

    // If using actual amounts, reload the original trades from the database
    if (useActualAmounts) {
      logger.log("Resetting to actual trade amounts...");
      // Reload all trades for the calendar to get the original values
      fetchAllTrades(); // Load all trades for dynamic risk calculation
      return;
    }

    // Load all trades before recalculation since we use pagination
    logger.log("Loading all trades for dynamic risk recalculation...");
    setIsLoading(true);
    const allTrades = await calendarService.getAllTrades(calendar.id);
    setTradesFromArray(allTrades);
    setIsLoading(false);

    // Recalculate ALL trade amounts based on risk to reward to show potential with consistent risk management
    // Optimized with batch processing to prevent UI freeze with 500+ trades
    const recalculateTrades = async () => {
      if (!calendar.risk_per_trade || !allTrades.length) {
        return;
      }

      logger.log(
        "Recalculating ALL trades based on risk to reward to show potential...",
      );

      // Sort trades by date to calculate cumulative P&L correctly.
      const sortedTrades = [...allTrades].sort((a, b) => {
        const dt = new Date(a.trade_date).getTime() - new Date(b.trade_date).getTime();
        if (dt !== 0) return dt;
        return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      });

      // Define dynamic risk settings once outside the loop
      const dynamicRiskSettings: DynamicRiskSettings = {
        account_balance: calendar.account_balance,
        risk_per_trade: calendar.risk_per_trade,
        dynamic_risk_enabled: calendar.dynamic_risk_enabled,
        increased_risk_percentage: calendar.increased_risk_percentage,
        profit_threshold_percentage: calendar.profit_threshold_percentage,
      };

      // Build array of recalculated trades as we go
      const updatedTrades: Trade[] = [];
      let cumulativePnL = 0;

      // Process trades in batches to prevent UI freeze
      const BATCH_SIZE = 50; // Process 50 trades at a time
      const totalBatches = Math.ceil(sortedTrades.length / BATCH_SIZE);

      for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
        const start = batchIndex * BATCH_SIZE;
        const end = Math.min(start + BATCH_SIZE, sortedTrades.length);
        const batch = sortedTrades.slice(start, end);

        // Process current batch
        for (let i = 0; i < batch.length; i++) {
          const trade = batch[i];

          // Skip trades without risk to reward ratio
          if (!trade.risk_to_reward || trade.trade_type === "breakeven") {
            cumulativePnL += trade.amount;
            updatedTrades.push(trade);
            continue;
          }

          // Use the already-recalculated trades for effective risk calculation
          const effectiveRisk = await calculateEffectiveRiskPercentageAsync(
            new Date(trade.trade_date),
            calendar,
            dynamicRiskSettings,
            updatedTrades, // ✅ Use recalculated trades, not original
          );

          const riskAmount = calculateRiskAmount(
            effectiveRisk,
            calendar.account_balance,
            cumulativePnL,
          );

          // Calculate new amount based on trade type and risk to reward
          // (shared canonical formula — see amountFromRiskAmount)
          const newAmount = amountFromRiskAmount(
            trade.trade_type,
            trade.risk_to_reward,
            riskAmount,
          );

          // Update cumulative P&L with the new amount
          cumulativePnL += newAmount;

          // Add the recalculated trade to the array
          updatedTrades.push({
            ...trade,
            amount: newAmount,
          });
        }

        // Yield to browser every batch to keep UI responsive
        // This allows the browser to update the UI, handle events, etc.
        if (batchIndex < totalBatches - 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          logger.log(
            `Processed batch ${batchIndex + 1}/${totalBatches} (${updatedTrades.length}/${sortedTrades.length} trades)`,
          );
        }
      }

      logger.log(`✅ Completed recalculation of ${updatedTrades.length} trades`);

      // Calculate stats with hypothetical trades (does NOT update database)
      const stats = await calendarService.calculateCalendarStats(
        calendar.id,
        updatedTrades,
      );

      // Update the calendar state with recalculated trades and the hypothetical stats
      // Use startTransition for this heavy update to keep UI responsive
      startTransition(() => {
        setTradesFromArray(updatedTrades);
        setCalendar({
          ...calendar,
          ...stats,
        });
      });
    };

    // Execute the recalculation and get the results
    setIsLoading(true);
    await recalculateTrades();
    setIsLoading(false);
  }, [calendar, trades, fetchAllTrades, startTransition, setTradesFromArray]);

  const handleImportTrades = useCallback(async (
    importedTrades: Partial<Trade>[],
  ) => {
    if (!calendar) {
      throw new Error(`Calendar with ID ${calendarId} not found`);
    }

    try {
      // All trades are already loaded with date-range loading

      // Show loading indicator
      setIsLoading(true);
      const result = await calendarService.importTrades(
        calendar.id,
        trades,
        importedTrades,
      );
      setTradesFromArray(result);

      // Clear cache since multiple trades were imported across different dates
      clearTradesCache();
    } catch (error) {
      logger.error("Error importing trades:", error);
      throw error;
    } finally {
      setIsLoading(false);
    }
  }, [calendar, calendarId, trades, setTradesFromArray, clearTradesCache]);

  /**
   * Subscribe to calendar changes with real-time updates using Broadcast
   */
  useRealtimeSubscription({
    channelName: `calendar-${calendarId}`,
    enabled: enableRealtime && !!calendarId,
    privateChannel: true,
    onChannelCreated: (channel) => {
      logger.log(
        `🔧 Setting up calendar broadcast subscription for calendar-${calendarId}`,
      );

      // Listen for ALL broadcast events with debouncing to prevent multiple re-renders
      channel.on(
        "broadcast",
        {
          event: "*", // Listen to all events
        },
        (payload: any) => {
          logger.log(
            `📡 Broadcast event received on calendar-${calendarId}:`,
            payload,
          );
          // The payload structure from realtime.broadcast_changes is:
          // { event: "UPDATE", type: "broadcast", payload: { record: {...}, old_record: {...}, ... } }
          if (payload.event === "UPDATE" && payload.payload?.record) {
            const updatedCalendarData = payload.payload.record as Calendar;

            // Store the latest update
            pendingCalendarUpdateRef.current = updatedCalendarData;

            // Clear any existing timeout
            if (calendarUpdateTimeoutRef.current) {
              clearTimeout(calendarUpdateTimeoutRef.current);
            }

            // Debounce: wait 150ms for more updates before applying
            calendarUpdateTimeoutRef.current = setTimeout(() => {
              if (pendingCalendarUpdateRef.current) {
                logger.log(`📡 Applying debounced calendar update`);
                setCalendar(pendingCalendarUpdateRef.current);
                pendingCalendarUpdateRef.current = null;
              }
            }, 150);
          }
        },
      );
    },
    onSubscribed: () => {
      logger.log(
        `✅ Calendar broadcast subscription ACTIVE for calendar-${calendarId}`,
      );
    },
    onError: (error) => {
      logger.error(
        `❌ Calendar broadcast subscription ERROR for calendar-${calendarId}:`,
        error,
      );
    },
  });

  /**
   * Subscribe to trade changes with real-time updates using Broadcast
   */
  useRealtimeSubscription({
    channelName: `trades-${calendarId}`,
    enabled: enableRealtime && !!calendarId,
    privateChannel: true,
    onChannelCreated: (channel) => {
      // Listen for INSERT events
      channel.on(
        "broadcast",
        {
          event: "INSERT",
        },
        (payload: any) => {
          if (payload.payload?.record) {
            const record = payload.payload.record;
            const newTrade = { ...record, ...parseTradeTimes(record) } as Trade;
            // O(1) Map operations instead of O(n) array operations
            setTradesMap((prev) => {
              if (prev.has(newTrade.id)) return prev;
              const next = new Map(prev);
              next.set(newTrade.id, newTrade);
              return next;
            });

            // Update cache with the new trade
            updateTradeInCache(newTrade);

            logger.log(`➕ Trade added via broadcast: ${newTrade.id}`);
          }
        },
      );

      // Listen for UPDATE events
      channel.on(
        "broadcast",
        {
          event: "UPDATE",
        },
        (payload: any) => {
          if (payload.payload?.record) {
            const record = payload.payload.record;
            const updatedTrade = { ...record, ...parseTradeTimes(record) } as Trade;
            // O(1) Map set instead of O(n) map
            setTradesMap((prev) => {
              const next = new Map(prev);
              next.set(updatedTrade.id, updatedTrade);
              return next;
            });

            // Update cache with the updated trade (handles date changes)
            updateTradeInCache(updatedTrade);

            logger.log(`✏️ Trade updated via broadcast: ${updatedTrade.id}`);
          }
        },
      );

      // Listen for DELETE events
      channel.on(
        "broadcast",
        {
          event: "DELETE",
        },
        (payload: any) => {
          if (payload.payload?.old_record) {
            const deletedTrade = payload.payload.old_record as Trade;
            // O(1) Map delete instead of O(n) filter
            setTradesMap((prev) => {
              const next = new Map(prev);
              next.delete(deletedTrade.id);
              return next;
            });

            // Remove deleted trade from cache
            removeTradeFromCache(deletedTrade.id);

            logger.log(`🗑️ Trade deleted via broadcast: ${deletedTrade.id}`);
          }
        },
      );
    },
    onSubscribed: () => {
      logger.log(
        `✅ Trade broadcast subscription ACTIVE for calendar-${calendarId}`,
      );
    },
    onError: (error) => {
      logger.error(
        `❌ Trade broadcast subscription ERROR for calendar-${calendarId}:`,
        error,
      );
    },
  });

  // Handler for account balance changes
  const handleAccountBalanceChange = useCallback(async (newBalance: number) => {
    if (!calendar) {
      throw new Error(`Calendar with ID ${calendarId} not found`);
    }

    try {
      await calendarService.updateCalendar(calendar.id, {
        account_balance: newBalance,
      });
      // Update local calendar state
      setCalendar((prev) =>
        prev ? { ...prev, account_balance: newBalance } : prev
      );
    } catch (error) {
      logger.error("Error updating account balance:", error);
      throw error;
    }
  }, [calendar, calendarId]);

  /**
   * Handler for updating calendar properties
   */
  const handleUpdateCalendarProperty = useCallback(async (
    updateCallback: (calendar: Calendar) => Calendar,
  ): Promise<Calendar | undefined> => {
    if (!calendar) {
      throw new Error(`Calendar with ID ${calendarId} not found`);
    }

    try {
      const updatedCalendar = await calendarService.updateCalendar(
        calendar.id,
        updateCallback(calendar),
      );

      if (updatedCalendar) {
        // Update local calendar state
        setCalendar(updatedCalendar);
        return updatedCalendar;
      }
    } catch (error) {
      logger.error("Error updating calendar:", error);
      throw error;
    }
    return undefined;
  }, [calendar, calendarId]);

  /**
   * Handle tag updates using Supabase Edge Function
   * This is the single source of truth for tag updates
   */
  const onTagUpdated = useCallback(async (
    oldTag: string,
    newTag: string,
  ): Promise<{ success: boolean; tradesUpdated: number }> => {
    if (!calendarId) {
      logger.error("Cannot update tag: calendarId is undefined");
      return { success: false, tradesUpdated: 0 };
    }

    try {
      // Optimistically update the UI

      logger.log(
        `🏷️ Updating tag via edge function: "${oldTag}" → "${newTag}"`,
      );

      // Call Supabase Edge Function to update tag
      const { data, error: invokeError } = await supabase.functions.invoke(
        "update-tag",
        {
          body: {
            calendar_id: calendarId,
            old_tag: oldTag,
            new_tag: newTag,
          },
        },
      );

      if (invokeError) {
        logger.error("Edge function error:", invokeError);
        throw invokeError;
      }

      if (data && data.success) {
        logger.log(
          `✅ Tag updated successfully: ${data.tradesUpdated} trades, ${data.notesUpdated ?? 0} notes affected`,
        );
        // Patch local state immediately. The broadcast path is unreliable for bulk
        // tag renames: a single SQL UPDATE in bulk_update_tag_in_calendar fires N
        // realtime broadcasts back-to-back after commit, which can overwhelm the
        // channel and drop events. Idempotent — any broadcasts that do arrive
        // re-apply the same change harmlessly.
        tagUpdateUIState(oldTag, newTag);
        return { success: true, tradesUpdated: data.tradesUpdated || 0 };
      } else {
        logger.error("Tag update failed:", data?.message || "Unknown error");
        logger.error("Full response data:", data);
        return { success: false, tradesUpdated: 0 };
      }
    } catch (error) {
      logger.error("Error updating tag:", error);
      return { success: false, tradesUpdated: 0 };
    }
  }, [calendarId]);

  /**
   * Load trades for a specific month
   * Used for on-demand loading when user selects a month in SelectDateDialog
   * @param year - Year (e.g., 2024)
   * @param month - Month index (0-11, where 0 = January)
   */
  const loadMonthTrades = useCallback(async (year: number, month: number) => {
    if (!calendarId) {
      logger.error("Cannot load month trades: calendarId is undefined");
      return;
    }

    // Check cache first
    const cacheKey = generateMonthCacheKey(year, month);
    const cachedTrades = getCachedTrades(cacheKey);

    if (cachedTrades) {
      // Use cached trades
      setTradesMap(cachedTrades);
      logger.log(`✅ Using cached trades for ${year}-${month + 1} (${cachedTrades.size} trades)`);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      logger.log(`📅 Loading trades for ${year}-${month + 1} from database`);

      // Fetch trades for the specific month using TradeRepository
      const monthTrades = await calendarService
        .getTradeRepository()
        .getTradesByMonth(calendarId, year, month);

      // Convert to Map for caching
      const tradesMap = new Map<string, Trade>();
      for (const trade of monthTrades) {
        tradesMap.set(trade.id, trade);
      }

      // Cache the trades
      setCachedTrades(cacheKey, tradesMap);

      // Replace current trades with month trades
      setTradesFromArray(monthTrades);

      logger.log(`✅ Loaded ${monthTrades.length} trades for ${year}-${month + 1}`);
    } catch (err) {
      const error = err instanceof Error
        ? err
        : new Error("Failed to load month trades");
      logger.error("Error loading month trades:", error);
      setError(error);
      setTradesMap(new Map());
    } finally {
      setIsLoading(false);
    }
  }, [calendarId, setTradesFromArray, generateMonthCacheKey, getCachedTrades, setCachedTrades]);

  /**
   * Load trades for the visible calendar date range
   * Includes overflow days from adjacent months to show complete calendar grid
   * @param startDate - First day visible in calendar grid
   * @param endDate - Last day visible in calendar grid
   */
  const loadVisibleRangeTrades = useCallback(async (startDate: Date, endDate: Date) => {
    if (!calendarId) {
      logger.error("Cannot load visible range trades: calendarId is undefined");
      return;
    }

    // Check cache first
    const cacheKey = generateRangeCacheKey(startDate, endDate);
    const cachedTrades = getCachedTrades(cacheKey);

    if (cachedTrades) {
      // Use cached trades
      setTradesMap(cachedTrades);
      logger.log(`✅ Using cached trades for visible range (${cachedTrades.size} trades)`);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      logger.log(`📅 Loading visible calendar range from database`);

      // Fetch trades for the visible date range using TradeRepository
      const rangeTrades = await calendarService
        .getTradeRepository()
        .getTradesByDateRange(calendarId, startDate, endDate);

      // Convert to Map for caching
      const tradesMap = new Map<string, Trade>();
      for (const trade of rangeTrades) {
        tradesMap.set(trade.id, trade);
      }

      // Cache the trades
      setCachedTrades(cacheKey, tradesMap);

      // Replace current trades with range trades
      setTradesFromArray(rangeTrades);

      logger.log(`✅ Loaded ${rangeTrades.length} trades for visible range`);
    } catch (err) {
      const error = err instanceof Error
        ? err
        : new Error("Failed to load visible range trades");
      logger.error("Error loading visible range trades:", error);
      setError(error);
      setTradesMap(new Map());
    } finally {
      setIsLoading(false);
    }
  }, [calendarId, setTradesFromArray, generateRangeCacheKey, getCachedTrades, setCachedTrades]);

  function tagUpdateUIState(oldTag: string, newTag: string) {
    logger.log(`Updating trades for tag change: ${oldTag} -> ${newTag}`);
    // Helper function to update tags in an array, handling group name changes
    const updateTagsWithGroupNameChange = (tags: string[]) => {
      // Check if this is a group name change
      const oldGroup = oldTag.includes(":") ? oldTag.split(":")[0] : null;
      const newGroup = newTag && newTag.includes(":")
        ? newTag.split(":")[0]
        : null;
      const isGroupNameChange = oldGroup && newGroup && oldGroup !== newGroup;

      if (isGroupNameChange) {
        // Group name changed - update all tags in the old group
        return tags.map((tag: string) => {
          if (tag === oldTag) {
            // Direct match - replace with new tag
            return newTag;
          } else if (tag.includes(":") && tag.split(":")[0] === oldGroup) {
            // Same group - update group name but keep tag name
            const tagName = tag.split(":")[1];
            return `${newGroup}:${tagName}`;
          } else {
            // Different group or ungrouped - keep as is
            return tag;
          }
        }).filter((tag) => tag !== ""); // Remove empty tags
      } else {
        // Not a group name change - just replace the specific tag
        return tags.map((tag) => tag === oldTag ? newTag : tag).filter((
          tag: string,
        ) => tag !== "");
      }
    };

    // Helper function to update required tag groups
    const updateRequiredTagGroups = (requiredGroups: string[]) => {
      const oldGroup = oldTag.includes(":") ? oldTag.split(":")[0] : null;
      const newGroup = newTag && newTag.includes(":")
        ? newTag.split(":")[0]
        : null;
      logger.log(`Updated required tag groups ${requiredGroups}`);
      if (oldGroup && newGroup && oldGroup !== newGroup) {
        // Group name changed, update it in requiredTagGroups
        return requiredGroups.map((group) =>
          group === oldGroup ? newGroup : group
        );
      } else {
        // No group change needed
        return requiredGroups;
      }
    };

    // Helper function to update tags in a trade, handling group name changes
    const updateTradeTagsWithGroupNameChange = (trade: Trade) => {
      if (!trade.tags || !Array.isArray(trade.tags)) {
        return trade;
      }

      // Check if this is a group name change
      const oldGroup = oldTag.includes(":") ? oldTag.split(":")[0] : null;
      const newGroup = newTag && newTag.includes(":")
        ? newTag.split(":")[0]
        : null;
      const isGroupNameChange = oldGroup && newGroup && oldGroup !== newGroup;

      let updated = false;
      const updatedTags = [...trade.tags];

      if (isGroupNameChange) {
        // Group name change - update all tags in the old group
        for (let j = 0; j < updatedTags.length; j++) {
          const tag = updatedTags[j];
          if (tag === oldTag) {
            // Direct match - replace with new tag
            if (newTag.trim() === "") {
              updatedTags.splice(j, 1);
              j--; // Adjust index after removal
            } else {
              updatedTags[j] = newTag.trim();
            }
            updated = true;
          } else if (tag.includes(":") && tag.split(":")[0] === oldGroup) {
            // Same group - update group name but keep tag name
            const tagName = tag.split(":")[1];
            updatedTags[j] = `${newGroup}:${tagName}`;
            updated = true;
          }
        }
      } else {
        // Not a group name change - just replace the specific tag
        if (trade.tags.includes(oldTag)) {
          const tagIndex = updatedTags.indexOf(oldTag);
          if (newTag.trim() === "") {
            updatedTags.splice(tagIndex, 1);
          } else {
            updatedTags[tagIndex] = newTag.trim();
          }
          updated = true;
        }
      }

      return updated ? { ...trade, tags: updatedTags } : trade;
    };

    // Update cached trades locally for immediate UI feedback
    // Use startTransition for this potentially heavy update
    startTransition(() => {
      // Update trades using Map for O(1) individual updates
      const updatedTrades: Trade[] = [];
      setTradesMap((prev) => {
        const next = new Map<string, Trade>();
        prev.forEach((trade, id) => {
          const updatedTrade = updateTradeTagsWithGroupNameChange(trade);
          next.set(id, updatedTrade);
          updatedTrades.push(updatedTrade);
        });
        return next;
      });

      // Update cache for all affected trades
      updatedTrades.forEach((trade) => updateTradeInCache(trade));

      // Update local calendar state. Functional setState so we read the latest
      // value even if this helper was captured by an older useCallback closure.
      setCalendar((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          tags: updateTagsWithGroupNameChange(prev.tags || []),
          required_tag_groups: updateRequiredTagGroups(
            prev.required_tag_groups || [],
          ),
        };
      });
    });
  }
  return {
    trades,
    calendar,
    isLoading,
    error,
    addTrade,
    deleteTrades,
    loadMonthTrades,
    loadVisibleRangeTrades,
    handleUpdateTradeProperty,
    onTagUpdated,
    handleToggleDynamicRisk,
    handleImportTrades,
    handleAccountBalanceChange,
    handleUpdateCalendarProperty,
    notification,
    clearNotification,
    isTradeUpdating,
  };
}
