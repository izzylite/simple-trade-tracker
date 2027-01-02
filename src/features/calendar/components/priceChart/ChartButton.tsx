/**
 * The entry points to the chart dialog: a "Chart" button that opens it on a request.
 *
 * The dialog is the only home of price charts, so every surface that offers one (calendar
 * toolbar pill, expanded trade, day panel) renders one of these. Signed-out visitors never
 * see a Chart button: the candle endpoint needs a user session. Nothing here imports chart
 * code, so it is safe in the main bundle; the dialog's chart loads lazily on first open.
 */
import React from 'react';
import { alpha, Box, Button, IconButton, Tooltip, type SxProps, type Theme } from '@mui/material';
import { CandlestickChart as ChartIcon } from '@mui/icons-material';
import InfoStrip from 'components/common/InfoStrip';
import { useAuthState } from 'contexts/AuthStateContext';
import { Z_INDEX } from 'styles/zIndex';
import { useChartDialog, type ChartRequest } from '../../contexts/ChartDialogContext';
import type { Trade } from '../../types/dualWrite';
import { resolveChartSymbol } from '../../utils/priceChartSymbols';
import { NO_SYMBOL_HINT } from './chartCaptions';

export interface ChartButtonProps {
  request: ChartRequest;
  /** Wraps the button in a tooltip; the toolbar pill uses it. */
  tooltip?: string;
  /** Replaces the compact outlined default (the toolbar passes its pill style). */
  sx?: SxProps<Theme>;
}

/** Compact outlined button; 44px tall on phones for a comfortable tap. */
const DEFAULT_SX: SxProps<Theme> = { minHeight: { xs: 44, sm: 0 } };

const ChartButton: React.FC<ChartButtonProps> = ({ request, tooltip, sx }) => {
  const { user } = useAuthState();
  const { openChart } = useChartDialog();
  if (!user) return null;

  const button = (
    <Button
      variant="outlined"
      size="small"
      startIcon={<ChartIcon sx={{ fontSize: 16 }} />}
      onClick={() => openChart(request)}
      sx={sx ?? DEFAULT_SX}
    >
      Chart
    </Button>
  );
  return tooltip ? <Tooltip title={tooltip} arrow>{button}</Tooltip> : button;
};

export interface TradeChartButtonProps {
  trade: Trade;
}

/** Matches the expanded trade's other header icons (expand, edit, pin). */
const HEADER_ICON_SX: SxProps<Theme> = {
  color: 'text.secondary',
  '&:hover': { backgroundColor: (t) => alpha(t.palette.primary.main, 0.1), color: 'primary.main' },
};

/**
 * Chart icon in an expanded trade's header, for any signed-in viewer (a read-only viewer of
 * a shared calendar included). Only a trade with a chartable `Asset:` tag gets one: the
 * dialog would open on nothing otherwise (TradeChartHint tells the owner why).
 */
export const TradeChartButton: React.FC<TradeChartButtonProps> = ({ trade }) => {
  const { user } = useAuthState();
  const { openChart } = useChartDialog();
  if (!user || resolveChartSymbol(trade.tags) === null) return null;
  return (
    <Tooltip title="Chart" slotProps={{ popper: { sx: { zIndex: Z_INDEX.TOOLTIP } } }}>
      <IconButton aria-label="Chart" onClick={() => openChart({ trade })} sx={HEADER_ICON_SX}>
        <ChartIcon sx={{ fontSize: 20 }} />
      </IconButton>
    </Tooltip>
  );
};

/**
 * Where an expanded trade without a chartable symbol asks its owner for an `Asset:` tag.
 * A read-only viewer cannot add a tag and a signed-out one has no chart, so neither sees it.
 */
export const TradeChartHint: React.FC<{ trade: Trade }> = ({ trade }) => {
  const { user } = useAuthState();
  if (!user || resolveChartSymbol(trade.tags) !== null) return null;
  return <Box sx={{ mt: 1.5 }}><InfoStrip>{NO_SYMBOL_HINT}</InfoStrip></Box>;
};

export interface DayChartButtonProps {
  date: Date;
  trades: Trade[];
  calendarId: string;
}

/**
 * Chart button for a day panel's footer, beside Events and Gallery: only when some trade of
 * the day has a chartable symbol.
 */
export const DayChartButton: React.FC<DayChartButtonProps> = ({ date, trades, calendarId }) => {
  const { user } = useAuthState();
  if (!user || !trades.some((trade) => resolveChartSymbol(trade.tags))) return null;
  return (
    <ChartButton request={{ date, trades, calendarId }} tooltip="View the price chart for this day" />
  );
};

export default ChartButton;
