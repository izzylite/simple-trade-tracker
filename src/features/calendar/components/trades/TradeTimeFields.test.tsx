import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDateFns } from '@mui/x-date-pickers/AdapterDateFns';
import TradeTimeFields from './TradeTimeFields';

const REFERENCE = new Date(2026, 11, 4);
const ENTRY = new Date(2026, 11, 4, 8, 40);
const EXIT = new Date(2026, 11, 4, 9, 15);
const ORDER_ERROR = 'Exit time must be after entry time';

type Props = React.ComponentProps<typeof TradeTimeFields>;

const renderFields = (overrides: Partial<Props> = {}) => {
  const props: Props = {
    entryTime: null,
    exitTime: null,
    referenceDate: REFERENCE,
    onEntryTimeChange: jest.fn(),
    onExitTimeChange: jest.fn(),
    ...overrides,
  };
  render(
    <LocalizationProvider dateAdapter={AdapterDateFns}>
      <TradeTimeFields {...props} />
    </LocalizationProvider>
  );
  return props;
};

describe('TradeTimeFields', () => {
  it('renders the Entry time and Exit time labels', () => {
    renderFields();
    expect(screen.getByText('Entry time')).toBeInTheDocument();
    expect(screen.getByText('Exit time')).toBeInTheDocument();
  });

  it('shows both times in 24-hour local format', () => {
    renderFields({ entryTime: ENTRY, exitTime: EXIT });
    expect(screen.getByRole('textbox', { name: 'Entry time' })).toHaveValue('12/04/2026 08:40');
    expect(screen.getByRole('textbox', { name: 'Exit time' })).toHaveValue('12/04/2026 09:15');
  });

  it('shows the validation message when the exit is before the entry', () => {
    renderFields({ entryTime: EXIT, exitTime: ENTRY });
    expect(screen.getByRole('alert')).toHaveTextContent(ORDER_ERROR);
  });

  it('treats an equal entry and exit as valid', () => {
    renderFields({ entryTime: ENTRY, exitTime: ENTRY });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows no message when only one time is set', () => {
    renderFields({ entryTime: ENTRY, exitTime: null });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears the entry time with its clear button', () => {
    const { onEntryTimeChange, onExitTimeChange } = renderFields({ entryTime: ENTRY });
    fireEvent.click(screen.getByRole('button', { name: /clear/i, hidden: true }));
    expect(onEntryTimeChange).toHaveBeenCalledWith(null);
    expect(onExitTimeChange).not.toHaveBeenCalled();
  });

  it('clears the exit time with its clear button', () => {
    const { onEntryTimeChange, onExitTimeChange } = renderFields({ exitTime: EXIT });
    fireEvent.click(screen.getByRole('button', { name: /clear/i, hidden: true }));
    expect(onExitTimeChange).toHaveBeenCalledWith(null);
    expect(onEntryTimeChange).not.toHaveBeenCalled();
  });
});
