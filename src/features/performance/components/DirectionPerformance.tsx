import React, { useMemo } from 'react';
import { Box, Typography, useTheme } from '@mui/material';
import {
  TrendingUp as BullishIcon,
  TrendingDown as BearishIcon,
} from '@mui/icons-material';
import { Trade } from 'features/calendar/types/dualWrite';
import CardShell from 'components/common/CardShell';
import StatTile from 'components/common/StatTile';
import PnlValue from 'components/common/PnlValue';
import { formatCurrency } from 'utils/formatters';
import { calculateDirectionStats, DirectionStats } from '../utils/chartDataUtils';

interface DirectionPerformanceProps {
  trades: Trade[];
}

const SIDES = {
  bullish: { label: 'Bullish', Icon: BullishIcon, tone: 'success' as const },
  bearish: { label: 'Bearish', Icon: BearishIcon, tone: 'error' as const },
};

const describeSide = (s: DirectionStats): string => {
  if (s.total_trades === 0) return 'No trades';
  const winRate = s.winners + s.losers > 0 ? `${s.win_rate.toFixed(0)}% win` : 'no wins/losses';
  const noun = s.total_trades === 1 ? 'trade' : 'trades';
  return `${s.total_trades} ${noun} · ${winRate} · avg ${formatCurrency(s.averagePnL)}`;
};

const unlabelledNote = (n: number): string =>
  n === 1
    ? '1 trade has no direction and is not included.'
    : `${n} trades have no direction and are not included.`;

/** Bullish vs bearish P&L, win rate and average per trade for the selected period. */
const DirectionPerformance: React.FC<DirectionPerformanceProps> = ({ trades }) => {
  const theme = useTheme();
  const { stats, unlabelled } = useMemo(() => calculateDirectionStats(trades), [trades]);

  if (stats.every((s) => s.total_trades === 0)) return null;

  return (
    <Box sx={{ mb: 2.5 }}>
      <CardShell
        elevation="md"
        head={{
          icon: <BullishIcon sx={{ fontSize: 16 }} />,
          title: 'By direction',
          sub: 'Bullish vs bearish',
        }}
      >
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
            gap: 1.5,
            px: 2.5,
            py: 2.25,
          }}
        >
          {stats.map((s) => {
            const { label, Icon, tone } = SIDES[s.direction];
            return (
              <StatTile
                key={s.direction}
                icon={<Icon sx={{ fontSize: 14, color: theme.palette[tone].main }} />}
                label={label}
                value={
                  <PnlValue amount={s.total_pnl} format={formatCurrency} size="lg" arrow={false} />
                }
                subtitle={describeSide(s)}
              />
            );
          })}
        </Box>
        {unlabelled > 0 && (
          <Typography
            sx={{ px: 2.5, pb: 2, mt: -0.75, fontSize: '0.74rem', color: 'text.tertiary' }}
          >
            {unlabelledNote(unlabelled)}
          </Typography>
        )}
      </CardShell>
    </Box>
  );
};

export default DirectionPerformance;
