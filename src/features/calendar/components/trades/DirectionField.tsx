import React from 'react';
import { Box, Typography, alpha, useTheme } from '@mui/material';
import {
  TrendingUp as BullishIcon,
  TrendingDown as BearishIcon,
} from '@mui/icons-material';
import { useDialogTokens } from 'styles/dialogTokens';
import { TradeDirection } from '../../types/dualWrite';

interface DirectionFieldProps {
  value: TradeDirection | '';
  /** Receives '' when the selected chip is clicked again (direction is optional). */
  onChange: (direction: TradeDirection | '') => void;
}

/** Bullish / Bearish chip toggle, styled like the trade-type segmented control. */
const DirectionField: React.FC<DirectionFieldProps> = ({ value, onChange }) => {
  const theme = useTheme();
  const { isDark, surfaceInset, hairline, monoLabelSx, chipStyle } = useDialogTokens();

  const options = [
    { value: 'bullish' as const, label: 'Bullish', Icon: BullishIcon,
      color: theme.palette.success.main },
    { value: 'bearish' as const, label: 'Bearish', Icon: BearishIcon,
      color: theme.palette.error.main },
  ];

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      <Typography sx={monoLabelSx}>Direction</Typography>
      <Box role="group" aria-label="Trade direction" sx={{ display: 'flex', gap: 0.75 }}>
        {options.map(({ value: optValue, label, Icon, color }) => {
          const selected = value === optValue;
          const tintedBg = alpha(color, isDark ? 0.18 : 0.14);
          return (
            <Box
              key={optValue}
              component="button"
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(selected ? '' : optValue)}
              sx={{
                ...chipStyle(selected),
                backgroundColor: selected ? tintedBg : surfaceInset,
                color: selected ? color : theme.palette.text.primary,
                border: `1px solid ${selected ? alpha(color, isDark ? 0.4 : 0.32) : hairline}`,
                px: 1.5,
                '&:focus-visible': {
                  outline: `2px solid ${alpha(theme.palette.primary.main, 0.6)}`,
                  outlineOffset: 2,
                },
                '&:hover': {
                  backgroundColor: selected
                    ? tintedBg
                    : alpha(theme.palette.text.primary, isDark ? 0.06 : 0.05),
                },
              }}
            >
              <Icon sx={{ fontSize: 16, color }} />
              {label}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
};

export default DirectionField;
