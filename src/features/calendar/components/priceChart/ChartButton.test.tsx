import React from 'react';
import { fireEvent, render as rtlRender, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import { useChartDialog } from '../../contexts/ChartDialogContext';
import ChartButton, { DayChartButton, TradeChartButton, TradeChartHint } from './ChartButton';

jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));
jest.mock('../../contexts/ChartDialogContext', () => ({ useChartDialog: jest.fn() }));

const mockAuth = useAuthState as jest.MockedFunction<typeof useAuthState>;
const mockUseChartDialog = useChartDialog as jest.MockedFunction<typeof useChartDialog>;
const openChart = jest.fn();

// InfoStrip reads the app theme's custom palette.
const theme = createAppTheme('dark');
const render = (ui: React.ReactElement) =>
  rtlRender(<ThemeProvider theme={theme}>{ui}</ThemeProvider>);

const signIn = (signedIn: boolean) =>
  mockAuth.mockReturnValue({
    user: signedIn ? ({ id: 'user-1' } as never) : null,
    isAuthLoading: false,
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockUseChartDialog.mockReturnValue({ openChart });
  signIn(true);
});

describe('ChartButton', () => {
  it('opens the chart dialog on its request', () => {
    render(<ChartButton request={{ calendarId: 'cal-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Chart' }));
    expect(openChart).toHaveBeenCalledWith({ calendarId: 'cal-1' });
  });

  it('is the toolbar pill when given a tooltip and its own styling', () => {
    render(<ChartButton request={{ calendarId: 'cal-1' }} tooltip="Price chart" />);
    fireEvent.click(screen.getByRole('button', { name: 'Price chart' }));
    expect(openChart).toHaveBeenCalledWith({ calendarId: 'cal-1' });
  });

  it('takes its styling from sx when given one (the toolbar pill)', () => {
    render(<ChartButton request={{ calendarId: 'cal-1' }} sx={{ minHeight: '10px' }} />);
    expect(screen.getByRole('button', { name: 'Chart' })).toHaveStyle({ minHeight: '10px' });
  });

  it('is never shown to a signed-out visitor', () => {
    signIn(false);
    render(<ChartButton request={{ calendarId: 'cal-1' }} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('TradeChartButton', () => {
  const eurusd = makeTrade({ tags: ['Asset:EURUSD'] });

  it('opens the chart on the trade', () => {
    render(<TradeChartButton trade={eurusd} />);
    fireEvent.click(screen.getByRole('button', { name: 'Chart' }));
    expect(openChart).toHaveBeenCalledWith({ trade: eurusd });
  });

  it('is left out for a trade with no chartable symbol', () => {
    const { container } = render(<TradeChartButton trade={makeTrade({ tags: ['Setup:A'] })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is left out when signed out', () => {
    signIn(false);
    const { container } = render(<TradeChartButton trade={eurusd} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('TradeChartHint', () => {
  it('asks for an Asset tag when the trade has no chartable symbol', () => {
    render(<TradeChartHint trade={makeTrade({ tags: ['Setup:Breakout'] })} />);
    expect(screen.getByText(/Add an Asset tag/)).toBeInTheDocument();
  });

  it('is left out for a chartable trade', () => {
    const { container } = render(<TradeChartHint trade={makeTrade({ tags: ['Asset:EURUSD'] })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is left out when signed out', () => {
    signIn(false);
    const { container } = render(<TradeChartHint trade={makeTrade()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('DayChartButton', () => {
  const date = new Date(2026, 11, 4);
  const eurusd = makeTrade({ tags: ['Asset:EURUSD'] });
  const untagged = makeTrade();

  it('opens the chart on the whole day, with every trade of the day', () => {
    const trades = [untagged, eurusd];
    render(<DayChartButton date={date} trades={trades} calendarId="cal-1" />);
    fireEvent.click(screen.getByRole('button', { name: /price chart for this day/i }));
    expect(openChart).toHaveBeenCalledWith({ date, trades, calendarId: 'cal-1' });
  });

  it('is hidden when no trade of the day has a chartable symbol', () => {
    const { container } = render(
      <DayChartButton date={date} trades={[untagged]} calendarId="cal-1" />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('is hidden when signed out', () => {
    signIn(false);
    const { container } = render(<DayChartButton date={date} trades={[eurusd]} calendarId="c" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is hidden on a day with no trades', () => {
    const { container } = render(<DayChartButton date={date} trades={[]} calendarId="cal-1" />);
    expect(container).toBeEmptyDOMElement();
  });
});
