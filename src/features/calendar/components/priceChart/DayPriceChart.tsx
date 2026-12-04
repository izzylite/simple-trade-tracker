/**
 * DayPriceChart: a collapsible price chart in the day panel that shows how the trading
 * day played out, with the day's trades on one symbol marked.
 *
 * Closed by default (the choice is remembered): a closed chart fetches nothing, because
 * every candle request costs a rate-limit unit. A day with trades on several symbols
 * gets a chip per symbol, the one with the most trades first and selected. Price lines
 * show only when a single trade is on the symbol.
 *
 * Renders nothing when no trade has a chartable symbol, and for signed-out visitors
 * (the candle endpoint needs a user session).
 */
import React, { useMemo, useState } from 'react';
import { Box, ButtonBase, Typography } from '@mui/material';
import {
  CandlestickChart as ChartIcon,
  ExpandMore as ExpandMoreIcon,
} from '@mui/icons-material';
import CardShell from 'components/common/CardShell';
import { useAuthState } from 'contexts/AuthStateContext';
import { EYEBROW_SX, getInsetHoverSurface } from 'styles/designTokens';
import { useDialogTokens } from 'styles/dialogTokens';
import { formatCurrency } from 'utils/formatters';
import type { Trade } from '../../types/dualWrite';
import { useCandles } from '../../hooks/useCandles';
import { resolveChartSymbol } from '../../utils/priceChartSymbols';
import { currentMinuteMs, dayChartWindow, MINUTE_MS } from '../../utils/priceChartWindow';
import { buildChartOverlays } from '../../utils/priceChartOverlays';
import CandleChartBody from './CandleChartBody';

const OPEN_STORAGE_KEY = 'jt.dayPriceChart.open';

/** localStorage throws in some private modes, so a failed read or write is just ignored. */
function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_STORAGE_KEY, String(open));
  } catch {
    /* the toggle still works for this visit */
  }
}

interface SymbolGroup {
  symbol: string;
  trades: Trade[];
}

/**
 * The day's chartable symbols with their trades: most trades first, ties in the order the
 * symbols first appear (Array.sort is stable).
 */
function groupBySymbol(trades: Trade[]): SymbolGroup[] {
  const bySymbol = new Map<string, Trade[]>();
  trades.forEach((trade) => {
    const symbol = resolveChartSymbol(trade.tags);
    if (symbol) bySymbol.set(symbol, [...(bySymbol.get(symbol) ?? []), trade]);
  });
  return Array.from(bySymbol, ([symbol, group]) => ({ symbol, trades: group }))
    .sort((a, b) => b.trades.length - a.trades.length);
}

/** A picked symbol belongs to the day it was picked on: another day starts from its default. */
interface SymbolPick {
  dayMs: number;
  symbol: string;
}

/** The day's symbol groups and the selected one: the user's pick for this day, else the top. */
function useSymbolSelection(trades: Trade[], dayMs: number) {
  const [pick, setPick] = useState<SymbolPick | null>(null);
  const groups = useMemo(() => groupBySymbol(trades), [trades]);
  const pickedSymbol = pick?.dayMs === dayMs ? pick.symbol : null;
  const selected = groups.find((g) => g.symbol === pickedSymbol) ?? groups[0];
  const select = (symbol: string) => setPick({ dayMs, symbol });
  return { groups, selected, select };
}

/**
 * The latest entry or exit time among `trades`, rounded up to the minute (0 when none has a
 * time). A window keyed on it rebuilds when a newer trade is logged, and only then.
 */
function latestTradeMinuteMs(trades: Trade[]): number {
  const times = trades.flatMap((t) => [t.entry_time, t.exit_time])
    .map((d) => d?.getTime() ?? 0)
    .filter(Number.isFinite);
  return Math.ceil(Math.max(0, ...times) / MINUTE_MS) * MINUTE_MS;
}

/** Open state that survives reloads. */
function usePersistedOpen(): [boolean, () => void] {
  const [open, setOpen] = useState(readOpen);
  const toggle = () => {
    writeOpen(!open);
    setOpen(!open);
  };
  return [open, toggle];
}

const SymbolChips: React.FC<{
  symbols: string[];
  selected: string;
  onSelect: (symbol: string) => void;
}> = ({ symbols, selected, onSelect }) => {
  const { chipStyle } = useDialogTokens();
  return (
    <Box
      role="group"
      aria-label="Chart symbol"
      sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mb: 1.25 }}
    >
      {symbols.map((symbol) => (
        <Box
          key={symbol}
          component="button"
          type="button"
          aria-pressed={symbol === selected}
          onClick={() => onSelect(symbol)}
          sx={(theme) => ({
            ...chipStyle(symbol === selected),
            minHeight: { xs: 44, sm: 0 },
            '&:focus-visible': {
              outline: `2px solid ${theme.palette.primary.main}`,
              outlineOffset: 2,
            },
          })}
        >
          {symbol}
        </Box>
      ))}
    </Box>
  );
};

const ToggleHeader: React.FC<{ open: boolean; onToggle: () => void }> = ({ open, onToggle }) => (
  <ButtonBase
    onClick={onToggle}
    aria-expanded={open}
    disableRipple
    sx={(theme) => ({
      width: '100%',
      minHeight: { xs: 44, sm: 40 },
      px: 2.25,
      justifyContent: 'space-between',
      gap: 1,
      '&:hover': { bgcolor: getInsetHoverSurface(theme) },
      '&:focus-visible': {
        outline: `2px solid ${theme.palette.primary.main}`,
        outlineOffset: -2,
      },
    })}
  >
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
      <ChartIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
      <Typography component="span" sx={EYEBROW_SX}>Price chart</Typography>
    </Box>
    <ExpandMoreIcon
      sx={{
        fontSize: 18,
        color: 'text.secondary',
        transition: 'transform 150ms ease-out',
        transform: open ? 'rotate(180deg)' : 'none',
      }}
    />
  </ButtonBase>
);

export interface DayPriceChartProps {
  date: Date;
  trades: Trade[];
  /**
   * False while the day panel is hidden (it stays mounted when closed). A hidden chart
   * fetches nothing, and gets a fresh window when it is shown again.
   */
  isActive?: boolean;
}

const DayPriceChart: React.FC<DayPriceChartProps> = ({ date, trades, isActive = true }) => {
  const { user } = useAuthState();
  const [open, toggle] = usePersistedOpen();
  const dayMs = date.getTime();
  const { groups, selected, select } = useSymbolSelection(trades, dayMs);

  // Built when shown, so "now" is fresh then; stable while the chart stays shown, except
  // that a newer trade on the symbol rebuilds it (one fetch) so its markers fit the window.
  const shown = open && isActive;
  const latestMs = latestTradeMinuteMs(selected?.trades ?? []);
  const chartWindow = useMemo(
    () => (shown
      ? dayChartWindow(new Date(dayMs), Math.max(currentMinuteMs(), latestMs))
      : null),
    [shown, dayMs, latestMs]
  );
  const symbol = user && shown && selected ? selected.symbol : null;
  const result = useCandles(symbol, symbol ? chartWindow : null);
  const { data } = result;
  const overlays = useMemo(() => {
    if (!data || !selected) return null;
    return buildChartOverlays(selected.trades, data.candles, data.interval, formatCurrency);
  }, [selected, data]);

  if (!user || !selected) return null;
  return (
    <CardShell radius="lg" sx={{ mb: 2 }}>
      <ToggleHeader open={open} onToggle={toggle} />
      {chartWindow && (
        <Box sx={{ px: 1.75, pb: 1.75 }}>
          {groups.length > 1 && (
            <SymbolChips
              symbols={groups.map((g) => g.symbol)}
              selected={selected.symbol}
              onSelect={select}
            />
          )}
          <CandleChartBody
            symbol={selected.symbol}
            requestedInterval={chartWindow.interval}
            result={result}
            overlays={overlays}
          />
        </Box>
      )}
    </CardShell>
  );
};

export default DayPriceChart;
