/**
 * The chart dialog's header: symbol picker, candle size, Fib toggle + Clear, close.
 * Wraps onto extra rows on narrow phones; every control is a 44 px tap target on xs.
 */
import React from 'react';
import {
  Autocomplete,
  Box,
  Button,
  IconButton,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from '@mui/material';
import { alpha, type Theme } from '@mui/material/styles';
import { Close as CloseIcon } from '@mui/icons-material';
import { SAFE_AREA_TOP } from 'components/common/useFullScreenDialog';
import { getHairline } from 'styles/designTokens';
import { Z_INDEX } from 'styles/zIndex';
import { CHARTABLE_SYMBOLS } from '../../../utils/priceChartSymbols';
import { CHART_INTERVAL_LABELS, type ChartInterval } from '../../../utils/priceChartWindow';

const SYMBOL_OPTIONS = Array.from(CHARTABLE_SYMBOLS).sort();

const INTERVAL_SHORT: ReadonlyArray<[ChartInterval, string]> = [
  ['1min', '1m'],
  ['5min', '5m'],
  ['15min', '15m'],
  ['30min', '30m'],
  ['1h', '1h'],
  ['1day', 'D'],
];

/** Compact toggles on desktop, 44 px tap targets on phones; violet when selected. */
const toggleSx = (theme: Theme) => ({
  minWidth: { xs: 44, sm: 36 },
  minHeight: { xs: 44, sm: 32 },
  px: 1,
  py: 0.25,
  fontSize: '0.78rem',
  fontWeight: 600,
  textTransform: 'none' as const,
  color: 'text.secondary',
  '&.Mui-selected, &.Mui-selected:hover': {
    color: 'primary.main',
    bgcolor: alpha(theme.palette.primary.main, 0.12),
  },
});

export interface FibControls {
  active: boolean;
  hasFib: boolean;
  /** The chart is drawn, so a Fib can be placed. */
  ready: boolean;
  onToggle(): void;
  onClear(): void;
}

export interface ChartDialogHeaderProps {
  symbol: string | null;
  onSymbolChange(symbol: string): void;
  /** The interval to highlight: the one served, which can differ from the one requested. */
  interval: ChartInterval;
  onIntervalChange(interval: ChartInterval): void;
  fib: FibControls;
  fullScreen: boolean;
  onClose(): void;
}

const SymbolPicker: React.FC<Pick<ChartDialogHeaderProps, 'symbol' | 'onSymbolChange'>> = ({
  symbol,
  onSymbolChange,
}) => (
  <Autocomplete
    options={SYMBOL_OPTIONS}
    value={symbol}
    onChange={(_, next) => next && onSymbolChange(next)}
    autoHighlight
    size="small"
    // MUI's default popper z-index (modal, 1300) would sit behind this dialog.
    slotProps={{ popper: { sx: { zIndex: Z_INDEX.NESTED_DIALOG_POPUP } } }}
    sx={{ width: { xs: '100%', sm: 170 } }}
    renderInput={(params) => (
      <TextField {...params} placeholder="Symbol" inputProps={{
        ...params.inputProps, 'aria-label': 'Symbol',
      }} />
    )}
  />
);

const IntervalToggle: React.FC<Pick<ChartDialogHeaderProps, 'interval' | 'onIntervalChange'>> = ({
  interval,
  onIntervalChange,
}) => (
  <ToggleButtonGroup
    exclusive
    size="small"
    value={interval}
    onChange={(_, next: ChartInterval | null) => next && onIntervalChange(next)}
    aria-label="Candle size"
  >
    {INTERVAL_SHORT.map(([value, short]) => (
      <ToggleButton
        key={value}
        value={value}
        aria-label={`${CHART_INTERVAL_LABELS[value]} candles`}
        sx={toggleSx}
      >
        {short}
      </ToggleButton>
    ))}
  </ToggleButtonGroup>
);

const FibButtons: React.FC<{ fib: FibControls }> = ({ fib }) => (
  <Box sx={{ display: 'flex', gap: 0.75 }}>
    <ToggleButton
      value="fib"
      size="small"
      selected={fib.active}
      disabled={!fib.ready}
      onChange={fib.onToggle}
      aria-label="Fibonacci retracement"
      sx={(theme) => ({ ...toggleSx(theme), px: 1.25 })}
    >
      Fib
    </ToggleButton>
    <Button
      size="small"
      onClick={fib.onClear}
      disabled={!fib.hasFib}
      sx={{ minHeight: { xs: 44, sm: 32 }, textTransform: 'none', fontWeight: 600 }}
    >
      Clear
    </Button>
  </Box>
);

const ChartDialogHeader: React.FC<ChartDialogHeaderProps> = (props) => (
  <Box
    sx={(theme) => ({
      display: 'flex',
      alignItems: 'flex-start',
      gap: 1,
      px: { xs: 1.5, sm: 2 },
      py: 1.25,
      pt: props.fullScreen ? SAFE_AREA_TOP : 1.25,
      borderBottom: `1px solid ${getHairline(theme)}`,
      flexShrink: 0,
    })}
  >
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, flex: 1 }}>
      <SymbolPicker symbol={props.symbol} onSymbolChange={props.onSymbolChange} />
      <IntervalToggle interval={props.interval} onIntervalChange={props.onIntervalChange} />
      <FibButtons fib={props.fib} />
    </Box>
    <IconButton
      onClick={props.onClose}
      aria-label="Close chart"
      sx={{ color: 'text.secondary', width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 } }}
    >
      <CloseIcon fontSize="small" />
    </IconButton>
  </Box>
);

export default ChartDialogHeader;
