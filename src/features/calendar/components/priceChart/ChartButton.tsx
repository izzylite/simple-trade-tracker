/**
 * The entry points to the chart dialog: a "Chart" button that opens it on a request.
 *
 * The dialog is the only home of price charts, so every surface that offers one (calendar
 * toolbar pill, expanded trade, day panel) renders one of these. Signed-out visitors never
 * see a Chart button: the candle endpoint needs a user session. Nothing here imports chart
 * code, so it is safe in the main bundle; the dialog's chart loads lazily on first open.
 */
import React from 'react';
import { Box, Button, Tooltip, type SxProps, type Theme } from '@mui/material';
import { CandlestickChart as ChartIcon } from '@mui/icons-material';
import InfoStrip from 'components/common/InfoStrip';
import { useAuthState } from 'contexts/AuthStateContext';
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
  /** The viewer cannot edit the trade (shared views): they keep the button, not the tag hint. */
  readOnly?: boolean;
}

/**
 * Chart button for one trade, for any signed-in viewer (a read-only viewer of a shared
 * calendar included). A trade without a chartable `Asset:` tag would open the dialog on
 * nothing, so its owner gets the hint to add one instead; a read-only viewer cannot add
 * a tag, so they get nothing.
 */
export const TradeChartButton: React.FC<TradeChartButtonProps> = ({ trade, readOnly = false }) => {
  const { user } = useAuthState();
  if (!user) return null;
  const chartable = resolveChartSymbol(trade.tags) !== null;
  if (!chartable && readOnly) return null;
  return (
    <Box sx={{ mt: 1.5 }}>
      {chartable
        ? <ChartButton request={{ trade }} />
        : <InfoStrip>{NO_SYMBOL_HINT}</InfoStrip>}
    </Box>
  );
};

export interface DayChartButtonProps {
  date: Date;
  trades: Trade[];
  calendarId: string;
}

/** Chart button for a day panel: only when some trade of the day has a chartable symbol. */
export const DayChartButton: React.FC<DayChartButtonProps> = ({ date, trades, calendarId }) => {
  const { user } = useAuthState();
  if (!user || !trades.some((trade) => resolveChartSymbol(trade.tags))) return null;
  return (
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 1.5 }}>
      <ChartButton request={{ date, trades, calendarId }} />
    </Box>
  );
};

export default ChartButton;
