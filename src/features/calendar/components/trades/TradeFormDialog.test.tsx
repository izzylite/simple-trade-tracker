import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { makeTrade } from 'test-utils/makeTrade';
import { Calendar, Trade } from '../../types/dualWrite';
import TradeFormDialog from './TradeFormDialog';

// The form body is stubbed: these tests drive the dialog through the props it hands the form.
let mockFormProps: any;
jest.mock('./index', () => ({
  TradeForm: (props: any) => {
    mockFormProps = props;
    return null;
  },
  DayHeader: () => null,
}));
jest.mock('components/common', () => {
  const mockReact = require('react');
  return {
    BaseDialog: ({ open, children, primaryButtonText, primaryButtonAction }: any) =>
      open
        ? mockReact.createElement(
            'div',
            null,
            children,
            mockReact.createElement('button', { onClick: primaryButtonAction }, primaryButtonText)
          )
        : null,
  };
});
// Heavy / network-backed modules the save path does not touch.
jest.mock('../../services/calendarService', () => ({}));
jest.mock('services/repositories/TradeRepository', () => ({
  TradeRepository: class {
    getTradesByDay() {
      return Promise.resolve([]);
    }
  },
}));
jest.mock('features/events/contexts/UserPinnedEventsContext', () => ({
  useUserPinnedEvents: () => ({ pins: [] }),
}));
jest.mock('../../utils/dynamicRiskUtils', () => ({
  calculateCumulativePnLToDateAsync: () => Promise.resolve(0),
  calculateEffectiveRiskPercentageAsync: () => Promise.resolve(0),
  calculateRiskAmount: () => 0,
}));

const DAY = new Date(2026, 11, 4);
const ENTRY = new Date(2026, 11, 4, 8, 40);
const EXIT = new Date(2026, 11, 4, 9, 15);
const ORDER_ERROR = 'Exit time must be after entry time';
const INCOMPLETE_ERROR = 'Enter a complete time or clear it';

const baseProps = () => ({
  open: true,
  onClose: jest.fn(),
  onCancel: jest.fn(),
  trade_date: DAY,
  account_balance: 1000,
  setZoomedImage: jest.fn(),
  setNewMainTrade: jest.fn(),
  dynamicRiskSettings: { account_balance: 1000 },
  calendar: { id: 'cal-1' } as Calendar,
  tags: [],
});

const savedTrade = (overrides: Partial<Trade> = {}) =>
  makeTrade({ trade_type: 'breakeven', session: 'London', trade_date: DAY, ...overrides });

const flush = () => act(() => Promise.resolve());

const openEdit = async (trade: Trade, onUpdateTradeProperty: jest.Mock) => {
  render(
    <TradeFormDialog
      {...baseProps()}
      showForm={{ open: true, editTrade: trade, createTempTrade: false }}
      onUpdateTradeProperty={onUpdateTradeProperty}
    />
  );
  await flush();
};

const openCreate = async (onAddTrade: jest.Mock) => {
  render(
    <TradeFormDialog
      {...baseProps()}
      showForm={{ open: true, createTempTrade: true }}
      onAddTrade={onAddTrade}
    />
  );
  await screen.findByRole('button', { name: 'Add trade' });
  act(() => {
    mockFormProps.onTypeChange({ target: { value: 'breakeven' } });
    mockFormProps.onSessionChange({ target: { value: 'London' } });
    mockFormProps.onRiskToRewardChange(2);
  });
};

const clickSave = (name: 'Save changes' | 'Add trade') =>
  fireEvent.click(screen.getByRole('button', { name }));

describe('TradeFormDialog entry/exit times: edit', () => {
  it('blocks the save and explains it when a time is only partly typed', async () => {
    const onUpdate = jest.fn().mockResolvedValue({});
    await openEdit(savedTrade(), onUpdate);
    act(() => mockFormProps.onEntryTimeChange(new Date(NaN)));
    clickSave('Save changes');
    expect(await screen.findByText(INCOMPLETE_ERROR)).toBeInTheDocument();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('blocks the save when the exit is before the entry', async () => {
    const onUpdate = jest.fn().mockResolvedValue({});
    await openEdit(savedTrade(), onUpdate);
    act(() => {
      mockFormProps.onEntryTimeChange(EXIT);
      mockFormProps.onExitTimeChange(ENTRY);
    });
    clickSave('Save changes');
    expect(await screen.findByText(ORDER_ERROR)).toBeInTheDocument();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('saves the edited times', async () => {
    const onUpdate = jest.fn().mockResolvedValue({});
    await openEdit(savedTrade(), onUpdate);
    act(() => {
      mockFormProps.onEntryTimeChange(ENTRY);
      mockFormProps.onExitTimeChange(EXIT);
    });
    clickSave('Save changes');
    await flush();
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const update = onUpdate.mock.calls[0][1];
    expect(update(savedTrade())).toMatchObject({ entry_time: ENTRY, exit_time: EXIT });
  });

  it('sends null for cleared times so the clear persists', async () => {
    const trade = savedTrade({ entry_time: ENTRY, exit_time: EXIT });
    const onUpdate = jest.fn().mockResolvedValue({});
    await openEdit(trade, onUpdate);
    act(() => {
      mockFormProps.onEntryTimeChange(null);
      mockFormProps.onExitTimeChange(null);
    });
    clickSave('Save changes');
    await flush();
    const update = onUpdate.mock.calls[0][1];
    expect(update(trade)).toMatchObject({ entry_time: null, exit_time: null });
  });

  it('shows the same message when the database rejects a swapped pair', async () => {
    const dbError = new Error(
      'new row for relation "trades" violates check constraint "trades_exit_after_entry"'
    );
    const onUpdate = jest.fn().mockRejectedValue(dbError);
    await openEdit(savedTrade(), onUpdate);
    clickSave('Save changes');
    expect(await screen.findByText(ORDER_ERROR)).toBeInTheDocument();
  });
});

describe('TradeFormDialog entry/exit times: create', () => {
  it('blocks the save when a time is only partly typed', async () => {
    const onAddTrade = jest.fn().mockResolvedValue(undefined);
    await openCreate(onAddTrade);
    act(() => mockFormProps.onExitTimeChange(new Date(NaN)));
    clickSave('Add trade');
    expect(await screen.findByText(INCOMPLETE_ERROR)).toBeInTheDocument();
    expect(onAddTrade).not.toHaveBeenCalled();
  });

  it('sends the entered times', async () => {
    const onAddTrade = jest.fn().mockResolvedValue(undefined);
    await openCreate(onAddTrade);
    act(() => {
      mockFormProps.onEntryTimeChange(ENTRY);
      mockFormProps.onExitTimeChange(EXIT);
    });
    clickSave('Add trade');
    await flush();
    expect(onAddTrade).toHaveBeenCalledWith(
      expect.objectContaining({ entry_time: ENTRY, exit_time: EXIT })
    );
  });

  it('always sends both times, as null when unset', async () => {
    const onAddTrade = jest.fn().mockResolvedValue(undefined);
    await openCreate(onAddTrade);
    clickSave('Add trade');
    await flush();
    expect(onAddTrade).toHaveBeenCalledWith(
      expect.objectContaining({ entry_time: null, exit_time: null })
    );
  });
});
