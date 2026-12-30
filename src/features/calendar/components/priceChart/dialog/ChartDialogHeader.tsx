/**
 * The chart dialog's header: a title and close. Every chart control (symbol, candle size,
 * drawing tools, indicators, replay) lives in the Vela workspace below.
 */
import React from 'react';
import { Box, IconButton, Typography } from '@mui/material';
import { Close as CloseIcon } from '@mui/icons-material';
import { SAFE_AREA_TOP } from 'components/common/useFullScreenDialog';
import { getHairline } from 'styles/designTokens';

export const CHART_DIALOG_TITLE = 'Price chart';

export interface ChartDialogHeaderProps {
  fullScreen: boolean;
  onClose(): void;
}

const ChartDialogHeader: React.FC<ChartDialogHeaderProps> = ({ fullScreen, onClose }) => (
  <Box
    sx={(theme) => ({
      display: 'flex',
      alignItems: 'center',
      gap: 1,
      px: { xs: 1.5, sm: 2 },
      py: 0.75,
      pt: fullScreen ? SAFE_AREA_TOP : 0.75,
      borderBottom: `1px solid ${getHairline(theme)}`,
      flexShrink: 0,
    })}
  >
    <Typography
      component="h2"
      variant="subtitle1"
      sx={{ flex: 1, minWidth: 0, fontWeight: 600, letterSpacing: '-0.01em' }}
    >
      {CHART_DIALOG_TITLE}
    </Typography>
    <IconButton
      onClick={onClose}
      aria-label="Close chart"
      sx={{ color: 'text.secondary', width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 } }}
    >
      <CloseIcon fontSize="small" />
    </IconButton>
  </Box>
);

export default ChartDialogHeader;
