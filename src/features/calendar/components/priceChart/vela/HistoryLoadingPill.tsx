/**
 * "Loading older candles" pill, shown at the chart's left edge while scrollBackfill fetches
 * more history. Floats over the plot, so it takes the elevated control-cluster surface.
 */
import React from 'react';
import { Box, CircularProgress, Fade, Typography, useTheme } from '@mui/material';
import { getControlClusterSx } from 'styles/designTokens';

/** Clears Vela's left drawing-tool rail. */
const LEFT_OFFSET_PX = 48;

interface HistoryLoadingPillProps {
  visible: boolean;
}

const HistoryLoadingPill: React.FC<HistoryLoadingPillProps> = ({ visible }) => {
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
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          px: 1.5,
          py: 0.75,
          borderRadius: 999,
          pointerEvents: 'none',
        }}
      >
        <CircularProgress size={12} thickness={5} />
        <Typography sx={{ fontSize: 12, fontWeight: 500, color: 'text.secondary' }}>
          Loading older candles…
        </Typography>
      </Box>
    </Fade>
  );
};

export default HistoryLoadingPill;
