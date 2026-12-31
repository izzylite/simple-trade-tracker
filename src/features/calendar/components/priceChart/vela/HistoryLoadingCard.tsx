/**
 * "Loading older candles" card, shown at the chart's left edge while scrollBackfill fetches
 * more history: a square card with a spinning ring around a history icon on top and the
 * caption below. Floats over the plot, so it takes the elevated control-cluster surface.
 */
import React from 'react';
import { Box, CircularProgress, Fade, Typography, useTheme } from '@mui/material';
import { History as HistoryIcon } from '@mui/icons-material';
import { getControlClusterSx } from 'styles/designTokens';

/** Clears Vela's left drawing-tool rail, with a gap. */
const LEFT_OFFSET_PX = 64;
const CARD_PX = 128;
const RING_PX = 44;

interface HistoryLoadingCardProps {
  visible: boolean;
}

const Ring: React.FC = () => (
  <Box sx={{ position: 'relative', width: RING_PX, height: RING_PX }}>
    <CircularProgress size={RING_PX} thickness={3} sx={{ position: 'absolute', inset: 0 }} />
    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
      justifyContent: 'center', color: 'primary.main' }}>
      <HistoryIcon sx={{ fontSize: 20 }} />
    </Box>
  </Box>
);

const HistoryLoadingCard: React.FC<HistoryLoadingCardProps> = ({ visible }) => {
  const theme = useTheme();
  return (
    <Fade in={visible} unmountOnExit>
      <Box
        role="status"
        aria-live="polite"
        sx={{
          ...getControlClusterSx(theme),
          position: 'absolute',
          top: '50%',
          left: LEFT_OFFSET_PX,
          transform: 'translateY(-50%)',
          zIndex: 1,
          width: CARD_PX,
          height: CARD_PX,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 1.5,
          p: 1.5,
          borderRadius: `${theme.palette.custom.radius.lg}px`,
          pointerEvents: 'none',
        }}
      >
        <Ring />
        <Typography sx={{ fontSize: 12, fontWeight: 500, color: 'text.secondary',
          textAlign: 'center', lineHeight: 1.4 }}>
          Loading older candles…
        </Typography>
      </Box>
    </Fade>
  );
};

export default HistoryLoadingCard;
