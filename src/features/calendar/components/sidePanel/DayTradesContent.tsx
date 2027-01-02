/**
 * DayTradesContent Component
 * Inner content for daily trades view — usable inside a dialog (DayDialog) or side panel
 */

import React, { useState, useMemo, useCallback, useEffect } from 'react';
import {
  Box,
  Button,
  Tooltip,
  alpha,
  useTheme,
} from '@mui/material';
import {
  Event as EventIcon,
  ViewCarousel as GalleryIcon,
  Add as AddIcon,
} from '@mui/icons-material';
import { format, isAfter, startOfDay } from 'date-fns';
import { Trade } from '../../types/dualWrite';
import { DayHeader, TradeList, ProgressSection } from '../trades';
import { startOfNextDay } from '../trades/TradeFormDialog';
import { calculateCumulativePnLToDateAsync } from '../../utils/dynamicRiskUtils';
import { TradeOperationsProps } from '../../types/tradeOperations';
import { TradeRepository } from 'services/repositories/TradeRepository';
import { logger } from 'utils/logger';
import EconomicEventsView from 'features/events/components/EconomicEventsView';
import UnifiedDrawer from 'components/common/UnifiedDrawer';
import { DayChartButton } from '../priceChart/ChartButton';

/** Footer width (content box) below which its four buttons drop their icons to share a row. */
const FOOTER_ICONS_MIN_WIDTH = 430;

export interface DayTradesContentProps {
  date: Date;
  trades: Trade[];
  account_balance: number;
  onDateChange: (date: Date) => void;
  showAddForm: (editTrade?: Trade | null) => void;
  tradeOperations: TradeOperationsProps;
  weekTrades?: Trade[];
  isActive?: boolean;
  /** Optional: when provided, used for "View Events" button instead of opening internal drawer */
  onOpenEvents?: () => void;
  /** Compact mode for side panel — smaller text and spacing */
  compact?: boolean;
  /** Callback to open gallery mode (for panel footer) */
  onGalleryClick?: () => void;
  /** Show footer with action buttons (panel mode). Hidden in dialog mode. */
  showFooter?: boolean;
}

const DayTradesContent: React.FC<DayTradesContentProps> = ({
  date,
  trades,
  account_balance,
  showAddForm,
  onDateChange,
  tradeOperations,
  weekTrades,
  isActive = true,
  onOpenEvents,
  compact = false,
  onGalleryClick,
  showFooter = true,
}) => {
  const theme = useTheme();
  const {
    calendarId,
    calendar,
    isReadOnly = false,
    onOpenGalleryMode,
  } = tradeOperations;

  // State
  const [expandedTradeId, setExpandedTradeId] = useState<string | null>(null);
  const [dayTotalPnL, setDayTotalPnL] = useState<number>(0);
  const [cumulativePnL, setCumulativePnL] = useState<number>(0);
  const [eventsDrawerOpen, setEventsDrawerOpen] = useState(false);
  const [isBalanceLoading, setIsBalanceLoading] = useState(false);

  // Use stable primitives for useEffect dependencies to prevent infinite re-renders
  const dateTime = date.getTime();
  const calendarIdForEffect = calendar?.id;

  // Fetch cumulative P&L when active or date changes
  useEffect(() => {
    let cancelled = false;
    const fetchCumulativePnL = async () => {
      if (!isActive || !calendar) return;
      setIsBalanceLoading(true);

      try {
        const targetDate = startOfNextDay(date);
        const pnl = await calculateCumulativePnLToDateAsync(targetDate, calendar);
        if (!cancelled) setCumulativePnL(pnl);
      } catch (error) {
        logger.error('Error fetching cumulative P&L:', error);
        if (!cancelled) setCumulativePnL(0);
      } finally {
        if (!cancelled) setIsBalanceLoading(false);
      }
    };

    fetchCumulativePnL();
    return () => { cancelled = true; };
  }, [isActive, dateTime, calendarIdForEffect]);

  // Fetch day's total P&L when active or date changes
  useEffect(() => {
    let cancelled = false;
    const fetchDayTotalPnL = async () => {
      if (!isActive || !calendarId) return;

      try {
        const tradeRepo = new TradeRepository();
        const dayTrades = await tradeRepo.getTradesByDay(calendarId, date, ['amount']);
        const total = dayTrades.reduce((sum, trade) => sum + trade.amount, 0);
        if (!cancelled) setDayTotalPnL(total);
      } catch (error) {
        logger.error('Error fetching day total P&L:', error);
        if (!cancelled) setDayTotalPnL(0);
      }
    };

    fetchDayTotalPnL();
    return () => { cancelled = true; };
  }, [isActive, dateTime, calendarId]);

  // Handlers
  const handlePrevDay = useCallback(() => {
    const prevDay = new Date(date);
    prevDay.setDate(prevDay.getDate() - 1);
    onDateChange(prevDay);
  }, [date, onDateChange]);

  const handleNextDay = useCallback(() => {
    const nextDay = startOfNextDay(date);
    if (!isAfter(nextDay, startOfDay(new Date()))) {
      onDateChange(nextDay);
    }
  }, [date, onDateChange]);

  const handleTradeClick = useCallback((tradeId: string) => {
    setExpandedTradeId(prev => prev === tradeId ? null : tradeId);
  }, []);

  const handleAddClick = useCallback(async () => {
    showAddForm(null);
  }, [showAddForm]);

  const handleEditClick = useCallback((trade: Trade) => {
    showAddForm(trade);
  }, [showAddForm]);

  const handleOpenEventsDrawer = useCallback(() => {
    if (onOpenEvents) {
      onOpenEvents();
    } else {
      setEventsDrawerOpen(true);
    }
  }, [onOpenEvents]);

  const tradesLength = trades?.length || 0;

  // Merge parent's tradeOperations with DayTradesContent-specific overrides
  const mergedTradeOperations: TradeOperationsProps = useMemo(() => ({
    ...tradeOperations,
    onEditTrade: isReadOnly ? undefined : handleEditClick,
  }), [tradeOperations, isReadOnly, handleEditClick]);

  const handleGalleryClick = useCallback(() => {
    if (onGalleryClick) {
      onGalleryClick();
    } else if (onOpenGalleryMode && trades && trades.length > 0) {
      const title = `${format(date, 'EEEE, MMMM d, yyyy')} - ${trades.length} Trade${trades.length > 1 ? 's' : ''}`;
      onOpenGalleryMode(trades, expandedTradeId || trades[0].id, title);
    }
  }, [onGalleryClick, onOpenGalleryMode, trades, date, expandedTradeId]);

  return (
    <Box sx={{
      display: 'flex',
      flexDirection: 'column',
      flex: 1,
      minHeight: 0,
    }}>
      <Box sx={{
        flex: 1,
        overflowY: 'auto',
        p: compact ? 2 : 3,
      }}>
        <DayHeader
          title={format(date, compact ? 'EEE, MMM d, yyyy' : 'EEEE, MMMM d, yyyy')}
          account_balance={account_balance + cumulativePnL}
          formInputVisible={false}
          total_pnl={dayTotalPnL}
          onPrevDay={handlePrevDay}
          onNextDay={handleNextDay}
          loading={isBalanceLoading}
          compact={compact}
        />

        {calendarId && calendar && (
          <ProgressSection
            calendarId={calendarId}
            currentBalance={account_balance + cumulativePnL}
            currentDate={date}
            calendar={calendar}
            weekTrades={weekTrades}
          />
        )}

        <TradeList
          trades={trades}
          expandedTradeId={expandedTradeId}
          onTradeClick={handleTradeClick}
          tradeOperations={mergedTradeOperations}
          hideActions={isReadOnly}
          enableBulkSelection={isReadOnly ? false : tradesLength > 1}
        />
      </Box>

      {/* Footer — Events, Gallery, Add Trade (panel mode only) */}
      {showFooter && <Box sx={{
        p: 1.5,
        borderTop: `1px solid ${alpha(theme.palette.divider, 0.1)}`,
        bgcolor: 'background.paper',
        display: 'flex',
        justifyContent: 'flex-end',
        flexWrap: 'wrap',
        gap: 1,
        flexShrink: 0,
        // Four buttons share a 340–450px panel: tighter sides, and icons dropped when narrow.
        containerType: 'inline-size',
        '& .MuiButton-root': { px: 1.5 },
        [`@container (max-width: ${FOOTER_ICONS_MIN_WIDTH}px)`]: {
          '& .MuiButton-startIcon': { display: 'none' },
        },
      }}>
        {calendar && (
          <Tooltip title="View economic events for this day">
            <Button
              variant="outlined"
              size="small"
              startIcon={<EventIcon />}
              onClick={handleOpenEventsDrawer}
            >
              Events
            </Button>
          </Tooltip>
        )}
        {onOpenGalleryMode && tradesLength > 0 && (
          <Tooltip title="View trades in gallery mode">
            <Button
              variant="outlined"
              size="small"
              startIcon={<GalleryIcon />}
              onClick={handleGalleryClick}
            >
              Gallery
            </Button>
          </Tooltip>
        )}
        {calendarId && <DayChartButton date={date} trades={trades ?? []} calendarId={calendarId} />}
        {!isReadOnly && (
          <Button
            variant="contained"
            size="small"
            startIcon={<AddIcon />}
            onClick={handleAddClick}
          >
            Add Trade
          </Button>
        )}
      </Box>}

      {calendar && !onOpenEvents && (
        <UnifiedDrawer
          open={eventsDrawerOpen}
          onClose={() => setEventsDrawerOpen(false)}
          title="Economic Calendar"
          icon={<EventIcon />}
          width={{ xs: '100%', sm: 450 }}
          keepMounted
          contentSx={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
        >
          <EconomicEventsView
            calendar={calendar}
            isReadOnly={isReadOnly}
            onUpdateCalendarProperty={tradeOperations.onUpdateCalendarProperty}
            tradeOperations={tradeOperations}
            enabled={eventsDrawerOpen}
            initialDate={date}
            variant="compact"
          />
        </UnifiedDrawer>
      )}
    </Box>
  );
};

export { DayTradesContent };
export default DayTradesContent;
