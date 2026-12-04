import React from 'react';
import { render as rtlRender, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import type { CandleResponse } from '../../services/candleService';
import { useCandles, type UseCandlesResult } from '../../hooks/useCandles';
import type { PriceChartProps } from './PriceChart';
import TradePriceChart from './TradePriceChart';

// jsdom has no canvas, and the hook would call the edge function: mock both.
jest.mock('../../hooks/useCandles', () => ({ useCandles: jest.fn() }));
jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));
jest.mock('./PriceChart', () => ({
  __esModule: true,
  default: (props: PriceChartProps) => (
    <div data-testid="price-chart" data-props={JSON.stringify(props)} />
  ),
}));

const theme = createAppTheme('dark');
const render = (ui: React.ReactElement) =>
  rtlRender(ui, {
    wrapper: ({ children }) => <ThemeProvider theme={theme}>{children}</ThemeProvider>,
  });

const mockUseCandles = useCandles as jest.MockedFunction<typeof useCandles>;
const mockUseAuthState = useAuthState as jest.MockedFunction<typeof useAuthState>;
const signedIn = (yes: boolean) =>
  mockUseAuthState.mockReturnValue({
    user: yes ? ({ id: 'user-1' } as ReturnType<typeof useAuthState>['user']) : null,
    isAuthLoading: false,
  });
beforeEach(() => signedIn(true));

const candleAt = (time: number) => ({ time, open: 1.1, high: 1.2, low: 1, close: 1.15 });
// 1h bars at 08:00..11:00 UTC on 2026-12-01.
const HOUR_BARS = [8, 9, 10, 11].map((h) => candleAt(Date.UTC(2026, 11, 1, h) / 1000));

/**
 * Mock the hook's result; `data.interval` defaults to the interval that was requested.
 * Like the real hook, a null window is idle.
 */
const result = (data: Partial<CandleResponse> | null, rest: Partial<UseCandlesResult> = {}) => {
  mockUseCandles.mockImplementation((_symbol, w) => w ? {
    data: data && { candles: [], interval: w.interval, source: 'twelvedata', ...data },
    loading: false,
    error: null,
    ...rest,
  } : { data: null, loading: false, error: null });
};

const timedTrade = (overrides: Parameters<typeof makeTrade>[0] = {}) =>
  makeTrade({
    tags: ['Asset:EURUSD'],
    trade_type: 'loss',
    amount: -25,
    entry_price: 1.1,
    entry_time: new Date('2026-12-01T09:42:00Z'),
    exit_time: new Date('2026-12-01T10:17:00Z'),
    ...overrides,
  });

const chartProps = (): PriceChartProps =>
  JSON.parse(screen.getByTestId('price-chart').getAttribute('data-props')!);

// Trade windows end no later than "now"; pin it after the trades below.
beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-04T12:00:00Z'));
});
afterAll(() => jest.useRealTimers());

describe('TradePriceChart', () => {
  it('asks for an Asset tag, and fetches nothing, when the trade has no chart symbol', () => {
    result(null);
    render(<TradePriceChart trade={makeTrade({ tags: ['Setup:Breakout'] })} />);
    expect(
      screen.getByText('Add an Asset tag (e.g. EURUSD) to see this trade on the chart')
    ).toBeInTheDocument();
    expect(mockUseCandles).toHaveBeenLastCalledWith(null, null);
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
  });

  it('renders nothing, and fetches nothing, for a signed-out visitor (public shared pages)', () => {
    signedIn(false);
    result({ candles: HOUR_BARS });
    const { container } = render(<TradePriceChart trade={timedTrade()} />);
    expect(container).toBeEmptyDOMElement();
    expect(mockUseCandles).toHaveBeenLastCalledWith(null, null);
  });

  it('shows a market-closed message when the period has no candles', () => {
    result({ candles: [] });
    render(<TradePriceChart trade={timedTrade()} />);
    expect(screen.getByText('No price data for this period: market closed')).toBeInTheDocument();
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
  });

  it('shows the error message', () => {
    result(null, { error: 'Too many chart requests' });
    render(<TradePriceChart trade={timedTrade()} />);
    expect(screen.getByText('Too many chart requests')).toBeInTheDocument();
  });

  it('shows only the section label (over a shimmer) while loading', () => {
    result(null, { loading: true });
    const { container } = render(<TradePriceChart trade={timedTrade()} />);
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
    expect(container).toHaveTextContent(/^Price chart$/);
  });

  it('draws the chart and asks for times when the trade has none', () => {
    result({ candles: HOUR_BARS, interval: '1day' });
    render(<TradePriceChart trade={timedTrade({ entry_time: null, exit_time: null })} />);
    expect(chartProps().markers).toEqual([]);
    expect(
      screen.getByText('Add entry and exit times to mark where you got in and out')
    ).toBeInTheDocument();
  });

  it('read-only (a shared calendar viewer): no owner hints, chart still drawn', () => {
    result({ candles: HOUR_BARS });
    const { container } = render(
      <TradePriceChart trade={makeTrade({ tags: ['Setup:Breakout'] })} readOnly />
    );
    expect(container).toBeEmptyDOMElement();
    render(<TradePriceChart trade={makeTrade({ tags: ['Asset:EURUSD'] })} readOnly />);
    expect(screen.getByTestId('price-chart')).toBeInTheDocument();
    expect(screen.queryByText(/Add entry and exit times/)).not.toBeInTheDocument();
  });

  it('names the source and the broker-feed caveat', () => {
    result({ candles: HOUR_BARS });
    render(<TradePriceChart trade={timedTrade()} />);
    expect(screen.getByText(/Twelve Data/)).toBeInTheDocument();
    expect(screen.getByText(/Prices may differ slightly from your broker's feed/))
      .toBeInTheDocument();
    expect(screen.queryByText(/Showing .* candles/)).not.toBeInTheDocument();
  });

  it('says which interval it fell back to, and marks the bars of that interval', () => {
    result({ candles: HOUR_BARS, interval: '1h' });
    render(<TradePriceChart trade={timedTrade()} />);
    expect(mockUseCandles.mock.calls[0][1]?.interval).toBe('1min');
    expect(screen.getByText(/Showing 1-hour candles/)).toBeInTheDocument();
    const { markers, priceLines, precision } = chartProps();
    expect(markers.map((m) => [m.kind, m.time])).toEqual([
      ['entry', HOUR_BARS[1].time],
      ['exit', HOUR_BARS[2].time],
    ]);
    expect(markers[1].text).toBe('↓ −$25.00');
    expect(priceLines.map((l) => l.kind)).toEqual(['entry']);
    expect(precision).toBe(5);
  });

  it('puts a first-hour index entry on the :30 bar after a 1h fallback', () => {
    const utc = (h: number, m: number) => Date.UTC(2026, 11, 1, h, m) / 1000;
    const indexBars = [14, 15, 16].map((h) => candleAt(utc(h, 30)));
    result({ candles: indexBars, interval: '1h', source: 'yahoo' });
    const trade = timedTrade({
      tags: ['Asset:NAS100'],
      entry_time: new Date('2026-12-01T14:45:00Z'),
      exit_time: new Date('2026-12-01T15:40:00Z'),
    });
    render(<TradePriceChart trade={trade} />);
    expect(chartProps().markers.map((m) => [m.kind, m.time])).toEqual([
      ['entry', utc(14, 30)],
      ['exit', utc(15, 30)],
    ]);
  });

  it('keeps the same window across re-renders, so the fetch is not repeated', () => {
    result({ candles: HOUR_BARS });
    const trade = timedTrade();
    const { rerender } = render(<TradePriceChart trade={trade} />);
    rerender(<TradePriceChart trade={{ ...trade, notes: 'edited' }} />);
    const windows = mockUseCandles.mock.calls.map((call) => call[1]);
    expect(windows.length).toBeGreaterThan(1);
    windows.forEach((w) => expect(w).toBe(windows[0]));
  });
});
