/**
 * The chart dialog's body layout: the chart area filling the space over a footer with the
 * price caveat. The loaded chart and its loading stand-in both render in it, so the chart
 * lands exactly where its skeleton was. No chart code: it ships in the main bundle.
 */
import React from 'react';
import { Box, Typography } from '@mui/material';
import { SAFE_AREA_BOTTOM } from 'components/common/useFullScreenDialog';
import { BROKER_CAVEAT } from '../chartCaptions';
import ChartSkeleton from '../vela/ChartSkeleton';

const Footer: React.FC<{ tradesError: string | null }> = ({ tradesError }) => (
  <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 2, rowGap: 0.5 }}>
    <Typography variant="caption" sx={{ color: 'text.tertiary', flex: 1, minWidth: 0 }}>
      {BROKER_CAVEAT}
    </Typography>
    {tradesError && (
      <Typography variant="caption" role="status" sx={{ color: 'text.secondary' }}>
        {`Your trades could not be marked: ${tradesError}`}
      </Typography>
    )}
  </Box>
);

export interface ChartDialogFrameProps {
  fullScreen: boolean;
  tradesError?: string | null;
  /** The chart area's content, positioned against it. */
  children: React.ReactNode;
}

const ChartDialogFrame: React.FC<ChartDialogFrameProps> = ({
  fullScreen,
  tradesError = null,
  children,
}) => (
  <Box
    sx={{
      flex: 1,
      minHeight: 0,
      display: 'flex',
      flexDirection: 'column',
      gap: 1,
      px: { xs: 1, sm: 1.5 },
      pt: { xs: 1, sm: 1.5 },
      pb: fullScreen ? SAFE_AREA_BOTTOM : 1.5,
    }}
  >
    <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>{children}</Box>
    <Footer tradesError={tradesError} />
  </Box>
);

/** What the dialog shows while its chart code downloads. */
export const ChartDialogLoading: React.FC<{ fullScreen: boolean }> = ({ fullScreen }) => (
  <ChartDialogFrame fullScreen={fullScreen}>
    <ChartSkeleton />
  </ChartDialogFrame>
);

export default ChartDialogFrame;
