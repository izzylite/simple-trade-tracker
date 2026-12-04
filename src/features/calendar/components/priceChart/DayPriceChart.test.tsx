import React from 'react';
import { render as rtlRender, screen, fireEvent } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import type { Trade } from '../../types/dualWrite';
import type { CandleResponse } from '../../services/candleService';
import { useCandles, type UseCandlesResult } from '../../hooks/useCandles';
import { dayChartWindow } from '../../utils/priceChartWindow';
import type { PriceChartProps } from './PriceChart';
import DayPriceChart from './DayPriceChart';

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
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <ThemeProvider theme={theme}>{children}</ThemeProvider>
);
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper });

const mockUseCandles = useCandles as jest.MockedFunction<typeof useCandles>;
const mockUseAuthState = useAuthState as jest.MockedFunction<typeof useAuthState>;
const signedIn = (yes: boolean) =>
  mockUseAuthState.mockReturnValue({
    user: yes ? ({ id: 'user-1' } as ReturnType<typeof useAuthState>['user']) : null,
    isAuthLoading: false,
  });

const STORAGE_KEY = 'jt.dayPriceChart.open';
const NOW = Date.UTC(2026, 11, 4, 12, 0);
const DAY = new Date(2026, 11, 1);
const NEXT_DAY = new Date(2026, 11, 2);

const candleAt = (time: number) => ({ time, open: 1.1, high: 1.2, low: 1, close: 1.15 });
// 1h bars at 08:00..11:00 UTC on 2026-12-01.
const HOUR_BARS = [8, 9, 10, 11].map((h) => candleAt(Date.UTC(2026, 11, 1, h) / 1000));

/** Mock the hook like the real one: a null window is idle; otherwise `data` is served. */
const result = (data: Partial<CandleResponse> | null, rest: Partial<UseCandlesResult> = {}) => {
  mockUseCandles.mockImplementation((_symbol, w) => w ? {
    data: data && { candles: [], interval: w.interval, source: 'twelvedata', ...data },
    loading: false,
    error: null,
    ...rest,
  } : { data: null, loading: false, error: null });
};

const tradeOn = (symbol: string, overrides: Partial<Trade> = {}) =>
  makeTrade({ tags: [`Asset:${symbol}`], trade_date: DAY, ...overrides });

/** A trade whose entry and exit fall on the 09:00 and 10:00 UTC bars of HOUR_BARS. */
const timedTradeOn = (symbol: string, overrides: Partial<Trade> = {}) =>
  tradeOn(symbol, {
    trade_type: 'win',
    amount: 40,
    entry_price: 1.1,
    stop_loss: 1.09,
    entry_time: new Date('2026-12-01T09:10:00Z'),
    exit_time: new Date('2026-12-01T10:20:00Z'),
    ...overrides,
  });

const header = () => screen.getByRole('button', { name: 'Price chart' });
const openChart = () => fireEvent.click(header());
const chartProps = (): PriceChartProps =>
  JSON.parse(screen.getByTestId('price-chart').getAttribute('data-props')!);
const lastSymbol = () => mockUseCandles.mock.calls[mockUseCandles.mock.calls.length - 1][0];

beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});
afterAll(() => jest.useRealTimers());
beforeEach(() => {
  signedIn(true);
  localStorage.clear();
});

describe('DayPriceChart: visibility', () => {
  it('renders nothing when no trade has a chartable symbol', () => {
    result({ candles: HOUR_BARS });
    const trades = [makeTrade({ tags: ['Setup:Breakout'] }), tradeOn('NOTASYMBOL'), makeTrade()];
    const { container } = render(<DayPriceChart date={DAY} trades={trades} />);
    expect(container).toBeEmptyDOMElement();
    expect(mockUseCandles).toHaveBeenLastCalledWith(null, null);
  });

  it('renders nothing for a day without trades', () => {
    result({ candles: HOUR_BARS });
    const { container } = render(<DayPriceChart date={DAY} trades={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing, and fetches nothing, for a signed-out visitor', () => {
    signedIn(false);
    localStorage.setItem(STORAGE_KEY, 'true');
    result({ candles: HOUR_BARS });
    const { container } = render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
    expect(container).toBeEmptyDOMElement();
    expect(mockUseCandles).toHaveBeenLastCalledWith(null, null);
  });
});

describe('DayPriceChart: collapsing', () => {
  it('is closed by default and fetches nothing', () => {
    result({ candles: HOUR_BARS });
    render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
    expect(header()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
    expect(mockUseCandles).toHaveBeenCalled();
    mockUseCandles.mock.calls.forEach((call) => expect(call).toEqual([null, null]));
  });

  it("fetches the day's window for the day's symbol once opened", () => {
    result({ candles: HOUR_BARS });
    render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
    openChart();
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    expect(mockUseCandles).toHaveBeenLastCalledWith('EURUSD', dayChartWindow(DAY, NOW));
    expect(chartProps().precision).toBe(5);
  });

  it('remembers the open state across mounts, and the close too', () => {
    result({ candles: HOUR_BARS });
    const trades = [tradeOn('EURUSD')];
    const { unmount: unmountFirst } = render(<DayPriceChart date={DAY} trades={trades} />);
    openChart();
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');
    unmountFirst();

    const { unmount: unmountSecond } = render(<DayPriceChart date={DAY} trades={trades} />);
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('price-chart')).toBeInTheDocument();
    openChart();
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');
    unmountSecond();

    render(<DayPriceChart date={DAY} trades={trades} />);
    expect(header()).toHaveAttribute('aria-expanded', 'false');
  });

  it('still works when localStorage throws (private mode)', () => {
    result({ candles: HOUR_BARS });
    const getItem = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    try {
      render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
      expect(header()).toHaveAttribute('aria-expanded', 'false');
      openChart();
      expect(header()).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByTestId('price-chart')).toBeInTheDocument();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it('fetches nothing while the panel is hidden, and rebuilds the window when it is shown', () => {
    result({ candles: HOUR_BARS });
    const today = new Date(NOW);
    const trades = [tradeOn('EURUSD', { trade_date: today })];
    localStorage.setItem(STORAGE_KEY, 'true');
    const { rerender } = render(<DayPriceChart date={today} trades={trades} isActive={false} />);
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
    mockUseCandles.mock.calls.forEach((call) => expect(call).toEqual([null, null]));

    jest.setSystemTime(NOW + 2 * 3600_000);
    rerender(<DayPriceChart date={today} trades={trades} isActive />);
    expect(mockUseCandles).toHaveBeenLastCalledWith(
      'EURUSD',
      dayChartWindow(today, NOW + 2 * 3600_000)
    );
    jest.setSystemTime(NOW);
  });

  it('keeps the same window across re-renders, so the fetch is not repeated', () => {
    result({ candles: HOUR_BARS });
    const trades = [tradeOn('EURUSD')];
    const { rerender } = render(<DayPriceChart date={DAY} trades={trades} />);
    openChart();
    rerender(<DayPriceChart date={new Date(DAY)} trades={[...trades, tradeOn('EURUSD')]} />);
    const windows = mockUseCandles.mock.calls.map((call) => call[1]).filter(Boolean);
    expect(windows.length).toBeGreaterThan(1);
    windows.forEach((w) => expect(w).toBe(windows[0]));
  });
});

describe('DayPriceChart: trades logged while open', () => {
  const HOUR = 3600_000;
  /** Serve 1h bars across whatever window is asked for, like the endpoint would. */
  const serveHourBars = () =>
    mockUseCandles.mockImplementation((_symbol, w) => {
      if (!w) return { data: null, loading: false, error: null };
      const candles = [];
      for (let t = Math.ceil(w.fromMs / HOUR) * HOUR; t < w.toMs; t += HOUR) {
        candles.push(candleAt(t / 1000));
      }
      return {
        data: { candles, interval: '1h', source: 'twelvedata' },
        loading: false,
        error: null,
      };
    });

  it('rebuilds the window for a newer trade, so its markers are kept', () => {
    serveHourBars();
    localStorage.setItem(STORAGE_KEY, 'true');
    const today = new Date(NOW);
    const at = (offset: number) => new Date(NOW + offset);
    const first = timedTradeOn('EURUSD', {
      trade_date: today, entry_time: at(-3 * HOUR), exit_time: at(-2 * HOUR),
    });
    const { rerender } = render(<DayPriceChart date={today} trades={[first]} />);
    expect(chartProps().markers).toHaveLength(2);

    jest.setSystemTime(NOW + 2 * HOUR);
    const later = timedTradeOn('EURUSD', {
      trade_date: today, entry_time: at(0.5 * HOUR), exit_time: at(1.5 * HOUR),
    });
    rerender(<DayPriceChart date={today} trades={[first, later]} />);
    expect(mockUseCandles).toHaveBeenLastCalledWith(
      'EURUSD',
      dayChartWindow(today, NOW + 2 * HOUR)
    );
    expect(chartProps().markers).toHaveLength(4);
    jest.setSystemTime(NOW);
  });
});

describe('DayPriceChart: symbol chips', () => {
  beforeEach(() => {
    localStorage.setItem(STORAGE_KEY, 'true');
    result({ candles: HOUR_BARS });
  });

  it('shows no chips for a single symbol', () => {
    render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD'), tradeOn('EURUSD')]} />);
    expect(screen.queryByRole('group', { name: 'Chart symbol' })).not.toBeInTheDocument();
  });

  it('defaults to the symbol with the most trades, and a click switches symbol', () => {
    const trades = [tradeOn('GBPUSD'), tradeOn('EURUSD'), tradeOn('EURUSD')];
    render(<DayPriceChart date={DAY} trades={trades} />);
    expect(lastSymbol()).toBe('EURUSD');
    expect(screen.getByRole('button', { name: 'EURUSD' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'GBPUSD' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'GBPUSD' }));
    expect(lastSymbol()).toBe('GBPUSD');
    expect(screen.getByRole('button', { name: 'GBPUSD' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'EURUSD' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('breaks a tie by the first symbol in the trades array', () => {
    render(<DayPriceChart date={DAY} trades={[tradeOn('USDJPY'), tradeOn('EURUSD')]} />);
    expect(lastSymbol()).toBe('USDJPY');
  });

  it('skips trades without a chartable symbol when counting and listing', () => {
    const trades = [tradeOn('NOTASYMBOL'), tradeOn('NOTASYMBOL'), tradeOn('XAUUSD')];
    render(<DayPriceChart date={DAY} trades={trades} />);
    expect(lastSymbol()).toBe('XAUUSD');
    expect(screen.queryByRole('group', { name: 'Chart symbol' })).not.toBeInTheDocument();
    expect(chartProps().precision).toBe(2);
  });

  it('goes back to the default symbol on another day', () => {
    const trades = [tradeOn('GBPUSD'), tradeOn('EURUSD'), tradeOn('EURUSD')];
    const { rerender } = render(<DayPriceChart date={DAY} trades={trades} />);
    fireEvent.click(screen.getByRole('button', { name: 'GBPUSD' }));
    expect(lastSymbol()).toBe('GBPUSD');
    rerender(<DayPriceChart date={NEXT_DAY} trades={[...trades]} />);
    expect(lastSymbol()).toBe('EURUSD');
  });

  it('falls back to the default when the picked symbol has no trades left', () => {
    const trades = [tradeOn('GBPUSD'), tradeOn('EURUSD'), tradeOn('EURUSD')];
    const { rerender } = render(<DayPriceChart date={DAY} trades={trades} />);
    fireEvent.click(screen.getByRole('button', { name: 'GBPUSD' }));
    rerender(<DayPriceChart date={DAY} trades={trades.slice(1)} />);
    expect(lastSymbol()).toBe('EURUSD');
    expect(screen.queryByRole('group', { name: 'Chart symbol' })).not.toBeInTheDocument();
  });
});

describe('DayPriceChart: overlays', () => {
  beforeEach(() => localStorage.setItem(STORAGE_KEY, 'true'));

  it("draws a lone trade's markers and its price lines", () => {
    result({ candles: HOUR_BARS, interval: '1h' });
    render(<DayPriceChart date={DAY} trades={[timedTradeOn('EURUSD')]} />);
    const { markers, priceLines } = chartProps();
    expect(markers.map((m) => [m.kind, m.time])).toEqual([
      ['entry', HOUR_BARS[1].time],
      ['exit', HOUR_BARS[2].time],
    ]);
    expect(priceLines.map((l) => l.kind)).toEqual(['entry', 'sl']);
  });

  it("merges every trade's markers on the symbol, in time order, with no price lines", () => {
    result({ candles: HOUR_BARS, interval: '1h' });
    const later = timedTradeOn('EURUSD', {
      entry_time: new Date('2026-12-01T10:30:00Z'),
      exit_time: new Date('2026-12-01T11:30:00Z'),
    });
    const trades = [later, timedTradeOn('EURUSD'), timedTradeOn('GBPUSD')];
    render(<DayPriceChart date={DAY} trades={trades} />);
    const { markers, priceLines } = chartProps();
    expect(markers.map((m) => m.time)).toEqual([1, 2, 2, 3].map((i) => HOUR_BARS[i].time));
    expect(priceLines).toEqual([]);
  });

  it('marks only the selected symbol', () => {
    result({ candles: HOUR_BARS, interval: '1h' });
    const gbp = timedTradeOn('GBPUSD', { entry_time: new Date('2026-12-01T08:10:00Z') });
    const trades = [timedTradeOn('EURUSD'), timedTradeOn('EURUSD'), gbp];
    render(<DayPriceChart date={DAY} trades={trades} />);
    expect(chartProps().markers.map((m) => m.time)).not.toContain(HOUR_BARS[0].time);
    fireEvent.click(screen.getByRole('button', { name: 'GBPUSD' }));
    const { markers, priceLines } = chartProps();
    expect(markers.map((m) => [m.kind, m.time])).toEqual([
      ['entry', HOUR_BARS[0].time],
      ['exit', HOUR_BARS[2].time],
    ]);
    expect(priceLines.map((l) => l.kind)).toEqual(['entry', 'sl']);
  });
});

describe('DayPriceChart: states', () => {
  beforeEach(() => localStorage.setItem(STORAGE_KEY, 'true'));

  it('shows the header over a shimmer while loading', () => {
    result(null, { loading: true });
    render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
    expect(header()).toBeInTheDocument();
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
  });

  it('shows the error message', () => {
    result(null, { error: 'Too many chart requests' });
    render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
    expect(screen.getByText('Too many chart requests')).toBeInTheDocument();
  });

  it('shows a market-closed message when the day has no candles', () => {
    result({ candles: [] });
    render(<DayPriceChart date={DAY} trades={[tradeOn('EURUSD')]} />);
    expect(screen.getByText('No price data for this period: market closed')).toBeInTheDocument();
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
  });

  it('names the source and broker caveat, and the interval it fell back to', () => {
    result({ candles: HOUR_BARS, interval: '1h' });
    render(<DayPriceChart date={DAY} trades={[timedTradeOn('EURUSD')]} />);
    expect(mockUseCandles.mock.calls.pop()?.[1]?.interval).toBe('5min');
    expect(screen.getByText(/Showing 1-hour candles/)).toBeInTheDocument();
    expect(screen.getByText(/Twelve Data/)).toBeInTheDocument();
    expect(screen.getByText(/Prices may differ slightly from your broker's feed/))
      .toBeInTheDocument();
  });
});
