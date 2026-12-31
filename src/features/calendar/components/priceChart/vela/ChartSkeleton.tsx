/**
 * The chart's loading placeholder: shimmer blocks laid out like Vela's workspace (topbar,
 * drawing-tool rail, price pane with its legend and axes, and the range-chip bar) around
 * faint, still placeholder candles, so the first paint lands where the eye already is. Shown while the toolbar picks its
 * symbol and over the workspace until its first load ends.
 */
import React from 'react';
import { alpha, Box } from '@mui/material';
import Shimmer from 'components/Shimmer';

/** Vela's bar sizes, read off the live workspace. */
const TOPBAR_PX = 44;
const RAIL_PX = 44;
const PRICE_AXIS_PX = 68;
const TIME_AXIS_PX = 24;
const BOTTOM_BAR_PX = 36;

const CANDLES = 64;
/** The candles stay still (no shimmer), just visible behind the moving blocks. */
const CANDLE_ALPHA = 0.06;
const PRICE_LABELS = 8;
const TIME_LABELS = 5;
const RANGE_CHIPS = 9;
/** Tool groups on the rail: cursor, drawing tools, then the drawing actions. */
const RAIL_GROUPS = [1, 7, 5];
/** Topbar left cluster widths: symbol, compare, timeframe, style, Indicators, Replay, Pine. */
const TOPBAR_LEFT = [60, 16, 26, 16, 84, 62, 48];
const TOPBAR_RIGHT = 4;

/** A slow, faint sweep: the skeleton sits behind a chart that is about to appear. */
const SUBTLE_SWEEP_SX = { animationDuration: '2.4s' };

const Block: React.FC<{ w: number | string; h: number | string; r?: number }> = ({ w, h, r = 4 }) => (
  <Shimmer width={w} height={h} borderRadius={r} intensity="low" sx={SUBTLE_SWEEP_SX} />
);

const borderSx = (side: 'Top' | 'Bottom' | 'Left' | 'Right') => ({
  [`border${side}`]: 1,
  borderColor: 'divider',
});

const TopBar: React.FC = () => (
  <Box sx={{ height: TOPBAR_PX, flexShrink: 0, display: 'flex', alignItems: 'center',
    gap: 2, px: 2, ...borderSx('Bottom') }}>
    {TOPBAR_LEFT.map((w, i) => <Block key={i} w={w} h={16} />)}
    <Box sx={{ flex: 1 }} />
    {Array.from({ length: TOPBAR_RIGHT }, (_, i) => <Block key={i} w={18} h={18} />)}
  </Box>
);

const ToolRail: React.FC = () => (
  <Box sx={{ width: RAIL_PX, flexShrink: 0, display: 'flex', flexDirection: 'column',
    alignItems: 'center', gap: 2, pt: 1.5, ...borderSx('Right') }}>
    {RAIL_GROUPS.map((count, g) => (
      <Box key={g} sx={{ display: 'flex', flexDirection: 'column', gap: 2, pb: 1,
        ...(g < RAIL_GROUPS.length - 1 && borderSx('Bottom')) }}>
        {Array.from({ length: count }, (_, i) => <Block key={i} w={18} h={18} />)}
      </Box>
    ))}
  </Box>
);

/** A fixed, gently drifting price path, so the placeholder reads as a chart. */
function candleAt(i: number) {
  const mid = 50 - 14 * Math.sin(i / 7) - 6 * Math.sin(i / 2.6) + i * 0.25;
  const height = 4 + 6 * Math.abs(Math.sin(i * 1.7));
  return { top: mid - height / 2, height };
}

const Candles: React.FC = () => (
  <Box sx={{ position: 'absolute', inset: '40px 12px 12px 12px' }}>
    {Array.from({ length: CANDLES }, (_, i) => {
      const { top, height } = candleAt(i);
      return (
        <Box key={i} sx={{ position: 'absolute', left: `${(i / CANDLES) * 100}%`,
          top: `${top}%`, height: `${height}%`, width: `${60 / CANDLES}%`, borderRadius: '1px',
          bgcolor: (theme) => alpha(theme.palette.text.primary, CANDLE_ALPHA) }} />
      );
    })}
  </Box>
);

const PricePane: React.FC = () => (
  <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
    <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
      <Box sx={{ position: 'relative', flex: 1, minWidth: 0, p: 1.5 }}>
        <Block w={180} h={14} />
        <Candles />
      </Box>
      <Box sx={{ width: PRICE_AXIS_PX, flexShrink: 0, display: 'flex', flexDirection: 'column',
        justifyContent: 'space-around', alignItems: 'center', ...borderSx('Left') }}>
        {Array.from({ length: PRICE_LABELS }, (_, i) => <Block key={i} w={44} h={10} />)}
      </Box>
    </Box>
    <Box sx={{ height: TIME_AXIS_PX, flexShrink: 0, display: 'flex', alignItems: 'center',
      justifyContent: 'space-around', pr: `${PRICE_AXIS_PX}px`, ...borderSx('Top') }}>
      {Array.from({ length: TIME_LABELS }, (_, i) => <Block key={i} w={40} h={10} />)}
    </Box>
  </Box>
);

const BottomBar: React.FC = () => (
  <Box sx={{ height: BOTTOM_BAR_PX, flexShrink: 0, display: 'flex', alignItems: 'center',
    gap: 1.5, px: 2, ...borderSx('Top') }}>
    {Array.from({ length: RANGE_CHIPS }, (_, i) => <Block key={i} w={24} h={12} />)}
    <Box sx={{ flex: 1 }} />
    <Block w={84} h={12} />
    <Block w={16} h={16} />
  </Box>
);

const ChartSkeleton: React.FC = () => (
  <Box
    role="status"
    aria-label="Loading chart"
    sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
      bgcolor: 'background.paper', overflow: 'hidden' }}
  >
    <TopBar />
    <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
      <ToolRail />
      <PricePane />
    </Box>
    <BottomBar />
  </Box>
);

export default ChartSkeleton;
