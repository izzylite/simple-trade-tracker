import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import { useChartDialog } from '../contexts/ChartDialogContext';
import TradeDetailExpanded from './TradeDetailExpanded';

// Heavy children that are irrelevant to the Entry/Exit tile (and drag in Supabase/Draft.js).
jest.mock('components/common', () => ({ TagsDisplay: () => null }));
jest.mock('components/common/RichTextEditor', () => ({ __esModule: true, default: () => null }));
jest.mock('./sharing/ShareButton', () => ({ __esModule: true, default: () => null }));
jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));
jest.mock('../contexts/ChartDialogContext', () => ({ useChartDialog: jest.fn() }));

const mockAuth = useAuthState as jest.MockedFunction<typeof useAuthState>;
const mockUseChartDialog = useChartDialog as jest.MockedFunction<typeof useChartDialog>;
const openChart = jest.fn();
const theme = createAppTheme('dark');

interface RenderOptions {
  showPriceChart?: boolean;
  readOnly?: boolean;
  signedIn?: boolean;
}

const showTrade = (
  overrides: Parameters<typeof makeTrade>[0],
  { showPriceChart = true, readOnly = false, signedIn = true }: RenderOptions = {}
) => {
  mockAuth.mockReturnValue({
    user: signedIn ? ({ id: 'user-1' } as never) : null,
    isAuthLoading: false,
  });
  const tradeData = makeTrade({ entry_price: 1.1, exit_price: 1.2, ...overrides });
  render(
    <ThemeProvider theme={theme}>
      <TradeDetailExpanded
        tradeData={tradeData}
        isExpanded
        tradeOperations={{ calendarId: 'cal-1', isReadOnly: readOnly }}
        showPriceChart={showPriceChart}
      />
    </ThemeProvider>
  );
  return tradeData;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockUseChartDialog.mockReturnValue({ openChart });
});

describe('TradeDetailExpanded entry/exit tile', () => {
  it('shows a local HH:mm caption under each price when times exist', () => {
    showTrade({
      entry_time: new Date(2026, 11, 4, 9, 42),
      exit_time: new Date(2026, 11, 4, 14, 5),
    });
    expect(screen.getByText('09:42')).toBeInTheDocument();
    expect(screen.getByText('14:05')).toBeInTheDocument();
  });

  it('shows no caption when the trade has no times', () => {
    showTrade({ entry_time: null, exit_time: undefined });
    expect(screen.getByText('1.1')).toBeInTheDocument();
    expect(screen.queryByText(/^\d{2}:\d{2}$/)).not.toBeInTheDocument();
  });
});

describe('TradeDetailExpanded chart button', () => {
  const tagged = { tags: ['Asset:EURUSD'] };

  it('opens the chart dialog on this trade', () => {
    const trade = showTrade(tagged);
    fireEvent.click(screen.getByRole('button', { name: 'Chart' }));
    expect(openChart).toHaveBeenCalledWith({ trade: expect.objectContaining({ id: trade.id }) });
  });

  it('leaves the button out when showPriceChart is false', () => {
    showTrade(tagged, { showPriceChart: false });
    expect(screen.getByText('1.1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chart' })).not.toBeInTheDocument();
  });

  it('leaves the button out when signed out', () => {
    showTrade(tagged, { signedIn: false });
    expect(screen.queryByRole('button', { name: 'Chart' })).not.toBeInTheDocument();
  });

  it('keeps the button for a signed-in viewer of a read-only view', () => {
    const trade = showTrade(tagged, { readOnly: true });
    fireEvent.click(screen.getByRole('button', { name: 'Chart' }));
    expect(openChart).toHaveBeenCalledWith({ trade: expect.objectContaining({ id: trade.id }) });
  });

  it('points an owner without an Asset tag at the tag instead of a button', () => {
    showTrade({ tags: [] });
    expect(screen.queryByRole('button', { name: 'Chart' })).not.toBeInTheDocument();
    expect(screen.getByText(/Add an Asset tag/)).toBeInTheDocument();
  });

  it('shows no tag hint to a read-only or signed-out viewer', () => {
    showTrade({ tags: [] }, { readOnly: true });
    expect(screen.queryByText(/Add an Asset tag/)).not.toBeInTheDocument();
    cleanup();
    showTrade({ tags: [] }, { signedIn: false });
    expect(screen.queryByText(/Add an Asset tag/)).not.toBeInTheDocument();
  });
});
