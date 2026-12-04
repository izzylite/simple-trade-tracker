import React, { useId, useMemo } from 'react';
import { Box, Typography, useTheme } from '@mui/material';
import { DateTimePicker } from '@mui/x-date-pickers/DateTimePicker';
import { startOfDay } from 'date-fns';
import { useDialogTokens } from 'styles/dialogTokens';
import { Z_INDEX } from 'styles/zIndex';
import { validateTradeTimes } from './tradeFormHelpers';

interface TradeTimeFieldsProps {
  entryTime: Date | null;
  exitTime: Date | null;
  /** The trade's day: picking only a time lands on this date. */
  referenceDate: Date;
  onEntryTimeChange: (date: Date | null) => void;
  onExitTimeChange: (date: Date | null) => void;
}

interface TimeFieldProps {
  label: string;
  value: Date | null;
  referenceDate: Date;
  error?: boolean;
  onChange: (date: Date | null) => void;
}

/** One labelled 24-hour date-time picker (entered and shown in the browser's local time). */
const TimeField: React.FC<TimeFieldProps> = ({ label, value, referenceDate, error, onChange }) => {
  const id = useId();
  const { monoLabelSx, inputSx } = useDialogTokens();
  // Both overlays must sit above the trade dialog: the popper on desktop, the modal on touch.
  const overlaySx = { zIndex: Z_INDEX.DIALOG_POPUP };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      <Typography component="label" htmlFor={id} sx={monoLabelSx}>
        {label}
      </Typography>
      <DateTimePicker
        value={value}
        onChange={(date) => onChange(date)}
        referenceDate={referenceDate}
        ampm={false}
        slotProps={{
          field: { clearable: true },
          textField: { id, fullWidth: true, size: 'small', error, sx: inputSx },
          popper: { sx: overlaySx },
          dialog: { sx: overlaySx },
        }}
      />
    </Box>
  );
};

/** Optional entry / exit time pickers. The exit may not precede the entry. */
const TradeTimeFields: React.FC<TradeTimeFieldsProps> = ({
  entryTime,
  exitTime,
  referenceDate,
  onEntryTimeChange,
  onExitTimeChange,
}) => {
  const theme = useTheme();
  const error = validateTradeTimes(entryTime, exitTime);
  // Midnight keeps the fields the user did not touch (minutes, seconds) at zero.
  const dayStart = useMemo(() => startOfDay(referenceDate), [referenceDate]);

  return (
    <Box sx={{ mb: 2 }}>
      <Box
        sx={{
          display: 'grid',
          // Date + time needs more room than a price, so a phone gets one column.
          gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
          gap: 1.5,
        }}
      >
        <TimeField
          label="Entry time"
          value={entryTime}
          referenceDate={dayStart}
          error={!!error}
          onChange={onEntryTimeChange}
        />
        <TimeField
          label="Exit time"
          value={exitTime}
          referenceDate={dayStart}
          error={!!error}
          onChange={onExitTimeChange}
        />
      </Box>
      {error && (
        <Typography
          role="alert"
          sx={{ mt: 0.75, fontSize: '0.74rem', lineHeight: 1.4, color: theme.palette.error.main }}
        >
          {error}
        </Typography>
      )}
    </Box>
  );
};

export default TradeTimeFields;
