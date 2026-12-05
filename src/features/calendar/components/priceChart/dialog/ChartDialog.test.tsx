import React from 'react';
import {
  act,
  fireEvent,
  render as rtlRender,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import {
  ChartDialogProvider,
  useChartDialog,
  type ChartRequest,
} from '../../../contexts/ChartDialogContext';
import { useCandleHistory, type CandleHistory } from '../../../hooks/useCandleHistory';
import { useChartTrades } from '../../../hooks/useChartTrades';
import { getTradeRepository } from '../../../services/calendarService';
import { anchoredWindow, centredWindow } from '../../../utils/chartHistory';
import { tradeChartWindow, type ChartWindow } from '../../../utils/priceChartWindow';
import type { Vela } from '@luxalgo/vela';
import { fakeVelaChart } from '../vela/testing/fakeVelaChart';
import type { DrawingSpec } from '../vela/tradeDrawings';
import { useTradeDrawings } from '../vela/useTradeDrawings';
import { useVelaFib, type FibTool } from '../vela/useVelaFib';
import type { VelaChartProps } from '../vela/VelaChart';
import { Z_INDEX } from 'styles/zIndex';
import ChartDialog, { CHART_DIALOG_Z_INDEX } from './ChartDialog';
import { windowCentreMs } from './chartDialogRequest';

const MOCK_NOW = Date.UTC(2026, 11, 4, 12);
const NOW = MOCK_NOW;

// jsdom has no canvas, and the hooks would call Supabase: mock the chart and the data.
jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));
jest.mock('../../../hooks/useCandleHistory', () => ({ useCandleHistory: jest.fn() }));
jest.mock('../../../hooks/useChartTrades', () => ({ useChartTrades: jest.fn() }));
jest.mock('../../../services/calendarService', () => ({ getTradeRepository: jest.fn() }));
jest.mock('../vela/useVelaFib', () => ({ useVelaFib: jest.fn() }));
jest.mock('../vela/useTradeDrawings', () => ({ useTradeDrawings: jest.fn() }));
jest.mock('../../../utils/priceChartWindow', () => ({
  ...jest.requireActual('../../../utils/priceChartWindow'),
  currentMinuteMs: () => MOCK_NOW,
}));
/** When set, the stand-in chart hands this over through onChartReady. */
let mockChartApi: Vela | null = null;
/** The props of the stand-in chart's last render (functions included). */
let mockChartProps: VelaChartProps | null = null;
jest.mock('../vela/VelaChart', () => {
  const { useEffect } = jest.requireActual('react');
  const StandInChart = (props: VelaChartProps) => {
    mockChartProps = props;
    useEffect(() => {
      if (!mockChartApi) return undefined;
      props.onChartReady?.(mockChartApi);
      return () => props.onChartReady?.(null);
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="price-chart" data-props={JSON.stringify(props)} />;
  };
  return { __esModule: true, default: StandInChart };
});

const mockAuth = useAuthState as jest.MockedFunction<typeof useAuthState>;
const mockHistory = useCandleHistory as jest.MockedFunction<typeof useCandleHistory>;
const mockChartTrades = useChartTrades as jest.MockedFunction<typeof useChartTrades>;
const mockRepo = getTradeRepository as jest.MockedFunction<typeof getTradeRepository>;
const mockFibTool = useVelaFib as jest.MockedFunction<typeof useVelaFib>;
const mockTradeDrawings = useTradeDrawings as jest.MockedFunction<typeof useTradeDrawings>;

const theme = createAppTheme('dark');
const start = Date.UTC(2026, 11, 1, 9) / 1000;
const BARS = Array.from({ length: 60 }, (_, i) => ({
  time: start + i * 60, open: 1.1, high: 1.2, low: 1, close: 1.15,
}));

let fib: FibTool;
let loadOlder: jest.Mock;
let getRecentTradeTags: jest.Mock;

/** The hook's result for any requested window; `servedInterval` defaults to the requested. */
function historyReturns(over: Partial<CandleHistory> = {}) {
  mockHistory.mockImplementation((_symbol, w) => ({
    candles: w ? BARS : [],
    servedInterval: w?.interval ?? null,
    source: w ? 'twelvedata' : null,
    loading: false,
    error: null,
    loadingOlder: false,
    olderStop: 'none',
    olderError: null,
    loadOlder,
    ...(w ? over : {}),
  }));
}

beforeEach(() => {
  mockChartApi = null;
  mockChartProps = null;
  mockAuth.mockReturnValue({
    user: { id: 'user-1' } as ReturnType<typeof useAuthState>['user'],
    isAuthLoading: false,
  });
  loadOlder = jest.fn();
  fib = { active: false, hasFib: false, toggle: jest.fn(), clear: jest.fn() };
  mockFibTool.mockImplementation(() => fib);
  mockTradeDrawings.mockReturnValue(new Set());
  mockChartTrades.mockReturnValue({ trades: [], error: null });
  getRecentTradeTags = jest.fn().mockResolvedValue([['Asset:GBPUSD'], ['Asset:GBPUSD']]);
  mockRepo.mockReturnValue({ getRecentTradeTags } as unknown as ReturnType<
    typeof getTradeRepository
  >);
  historyReturns();
});

const Opener: React.FC<{ request: ChartRequest }> = ({ request }) => {
  const { openChart } = useChartDialog();
  return <button onClick={() => openChart(request)}>open chart</button>;
};

function openWith(request: ChartRequest) {
  const tree = () => (
    <ThemeProvider theme={theme}>
      <ChartDialogProvider dialog={ChartDialog}>
        <Opener request={request} />
      </ChartDialogProvider>
    </ThemeProvider>
  );
  const { rerender } = rtlRender(tree());
  fireEvent.click(screen.getByText('open chart'));
  return { rerenderTree: () => rerender(tree()) };
}

const lastWindow = (): [string | null, ChartWindow | null] => {
  const [symbol, w] = mockHistory.mock.calls.at(-1)!;
  return [symbol, w];
};
const chartProps = (): VelaChartProps =>
  JSON.parse(screen.getByTestId('price-chart').getAttribute('data-props')!);
const intervalButton = (name: string) => screen.getByRole('button', { name: `${name} candles` });
/** The trade drawing specs of the latest render. */
const lastSpecs = (): DrawingSpec[] => mockTradeDrawings.mock.calls.at(-1)![1];
const specTypes = () => lastSpecs().map((d) => d.type).sort();
const anchorPrices = (d: DrawingSpec) =>
  (d.init.anchors as Array<{ price: number }>).map((a) => a.price).sort();

const trade = makeTrade({
  tags: ['Asset:EURUSD'],
  trade_type: 'loss',
  amount: -25,
  entry_price: 1.1,
  stop_loss: 1.09,
  take_profit: 1.12,
  entry_time: new Date(BARS[10].time * 1000),
  exit_time: new Date(BARS[40].time * 1000),
});
const tradeWindow = tradeChartWindow(trade, NOW);

describe('ChartDialog opened on a trade', () => {
  it("shows the trade's symbol and window", () => {
    openWith({ trade });
    expect(screen.getByRole('combobox', { name: 'Symbol' })).toHaveValue('EURUSD');
    expect(lastWindow()).toEqual(['EURUSD', tradeWindow]);
    expect(chartProps().fitKey).toBe(
      `EURUSD|${tradeWindow.interval}|${tradeWindow.fromMs}|${tradeWindow.toMs}`
    );
    expect(chartProps().interval).toBe(tradeWindow.interval);
  });

  it('re-requests a 1h window centred on the trade and clears the Fib on a new size', () => {
    openWith({ trade });
    fireEvent.click(intervalButton('1-hour'));
    expect(lastWindow()).toEqual([
      'EURUSD',
      centredWindow(windowCentreMs(tradeWindow), '1h', NOW),
    ]);
    expect(fib.clear).toHaveBeenCalledTimes(1);
  });

  it('highlights the served interval and says so when the server fell back', () => {
    historyReturns({ servedInterval: '1h' });
    openWith({ trade });
    expect(tradeWindow.interval).not.toBe('1h');
    expect(intervalButton('1-hour')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Showing 1-hour candles/)).toBeInTheDocument();
    expect(screen.getByText(/Prices may differ slightly from your broker's feed/))
      .toBeInTheDocument();
  });

  it("marks every trade on the symbol but draws only the focused trade's levels", () => {
    const other = makeTrade({
      tags: ['Asset:EURUSD'],
      entry_price: 1.3,
      stop_loss: 1.29,
      entry_time: new Date(BARS[20].time * 1000),
      exit_time: new Date(BARS[30].time * 1000),
    });
    mockChartTrades.mockReturnValue({ trades: [other], error: null });
    openWith({ trade });
    // Both entries are marked; only the focused trade gets its levels (one position).
    expect(specTypes()).toEqual(['iconstamp', 'iconstamp', 'position']);
    const position = lastSpecs().find((d) => d.type === 'position')!;
    expect(anchorPrices(position)).toEqual([1.09, 1.1, 1.12]);
    expect(mockChartTrades).toHaveBeenLastCalledWith(
      trade.calendar_id, 'EURUSD', BARS[0].time * 1000, tradeWindow.toMs
    );
  });

  it('asks for an Asset tag when the trade has no chartable symbol', () => {
    openWith({ trade: makeTrade({ tags: ['Setup:Breakout'] }) });
    expect(screen.getByText(/Add an Asset tag/)).toBeInTheDocument();
    expect(lastWindow()).toEqual([null, null]);
  });

  it('switches symbol on a centred window and clears the Fib', () => {
    openWith({ trade });
    const input = screen.getByRole('combobox', { name: 'Symbol' });
    fireEvent.change(input, { target: { value: 'GBPU' } });
    fireEvent.click(within(screen.getByRole('listbox')).getByText('GBPUSD'));
    const expected = centredWindow(windowCentreMs(tradeWindow), tradeWindow.interval, NOW);
    expect(lastWindow()).toEqual(['GBPUSD', expected]);
    expect(fib.clear).toHaveBeenCalledTimes(1);
  });
});

describe('ChartDialog states and paging notes', () => {
  it('shows "No older data" once paging is exhausted', () => {
    historyReturns({ olderStop: 'exhausted' });
    openWith({ trade });
    expect(screen.getByText('No older data')).toBeInTheDocument();
  });

  it('offers a switch to 1h when older history is only on 1-hour candles', () => {
    historyReturns({ olderStop: 'interval-limit' });
    openWith({ trade });
    expect(screen.getByText('Older history is only available on 1-hour candles'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to 1h' }));
    expect(lastWindow()).toEqual([
      'EURUSD',
      centredWindow(windowCentreMs(tradeWindow), '1h', NOW),
    ]);
    expect(fib.clear).toHaveBeenCalled();
  });

  it('shows the paging error (e.g. a 429) under the chart', () => {
    historyReturns({ olderError: 'Too many requests, try again in a minute' });
    openWith({ trade });
    expect(screen.getByText('Too many requests, try again in a minute')).toBeInTheDocument();
  });

  it('retries the older load from the Retry button next to the paging error', () => {
    historyReturns({ olderError: 'Too many requests, try again in a minute' });
    openWith({ trade });
    expect(loadOlder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry without a paging error', () => {
    openWith({ trade });
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('covers the chart with the load error', () => {
    historyReturns({ error: 'Price data is unavailable', candles: [] });
    openWith({ trade });
    expect(screen.getByText('Price data is unavailable')).toBeInTheDocument();
  });

  it('says the market was closed when no candles came back', () => {
    historyReturns({ candles: [] });
    openWith({ trade });
    expect(screen.getByText('No price data for this period: market closed')).toBeInTheDocument();
  });

  it('loads older candles when the view nears the oldest bar', () => {
    openWith({ trade });
    mockChartProps!.onNearStart!();
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it('does not page back while loading or once paging has stopped', () => {
    historyReturns({ loading: true });
    openWith({ trade });
    mockChartProps!.onNearStart!();
    historyReturns({ olderStop: 'exhausted' });
    fireEvent.click(intervalButton('1-hour'));
    mockChartProps!.onNearStart!();
    expect(loadOlder).not.toHaveBeenCalled();
  });
});

describe('ChartDialog opened from the toolbar or a day', () => {
  it("opens on the calendar's 90-day most-traded symbol, 1h bars ending now", async () => {
    openWith({ calendarId: 'cal-7' });
    expect(lastWindow()).toEqual([null, null]);
    expect(screen.queryByTestId('price-chart')).not.toBeInTheDocument();
    const expected = anchoredWindow(NOW, '1h', NOW);
    await waitFor(() => expect(lastWindow()).toEqual(['GBPUSD', expected]));
    expect(getRecentTradeTags).toHaveBeenCalledWith('cal-7', new Date(NOW - 90 * 86_400_000));
  });

  it('falls back to EURUSD when the recent trades cannot be read', async () => {
    getRecentTradeTags.mockRejectedValue(new Error('offline'));
    openWith({ calendarId: 'cal-7' });
    await waitFor(() => expect(lastWindow()[0]).toBe('EURUSD'));
  });

  it("opens a day on its most-traded symbol and marks the day's trades without lines", () => {
    const second = makeTrade({
      tags: ['Asset:EURUSD'],
      entry_price: 1.15,
      stop_loss: 1.05,
      entry_time: new Date(BARS[50].time * 1000),
    });
    openWith({ date: new Date(2026, 11, 1), trades: [trade, second], calendarId: 'cal-1' });
    expect(lastWindow()[0]).toBe('EURUSD');
    expect(specTypes()).toEqual(['iconstamp', 'iconstamp']);
  });
});

describe('ChartDialog stacking', () => {
  /**
   * The z-index MUI applies on the styled ancestor (`.MuiDialog-root`, the Autocomplete popper).
   * Testing Library has no query for it, and jsdom cannot check real stacking.
   */
  const zIndexAbove = (el: Element, className: string) => {
    // eslint-disable-next-line testing-library/no-node-access
    const styled = el.closest(`.${className}`);
    expect(styled).not.toBeNull();
    return Number(window.getComputedStyle(styled!).zIndex);
  };

  it('stacks above every dialog that can open it, below snackbars and tooltips', () => {
    expect(CHART_DIALOG_Z_INDEX).toBeGreaterThan(Z_INDEX.DIALOG_POPUP + 10); // gallery zoom
    expect(CHART_DIALOG_Z_INDEX).toBeLessThan(Z_INDEX.SNACKBAR);
    expect(CHART_DIALOG_Z_INDEX).toBeLessThan(Z_INDEX.TOOLTIP);
    openWith({ trade });
    expect(zIndexAbove(screen.getByRole('dialog'), 'MuiDialog-root')).toBe(CHART_DIALOG_Z_INDEX);
  });

  it('puts the symbol dropdown above the dialog', () => {
    openWith({ trade });
    fireEvent.change(screen.getByRole('combobox', { name: 'Symbol' }), {
      target: { value: 'GBP' },
    });
    const popper = zIndexAbove(screen.getByRole('listbox'), 'MuiAutocomplete-popper');
    expect(popper).toBeGreaterThan(CHART_DIALOG_Z_INDEX);
    expect(popper).toBeLessThan(Z_INDEX.SNACKBAR);
  });
});

describe('ChartDialog Fib, close and access', () => {
  it('keeps Fib disabled until the chart is ready', () => {
    openWith({ trade });
    expect(screen.getByRole('button', { name: 'Fibonacci retracement' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
  });

  it('wires the Fib toggle and Clear to the tool', () => {
    mockChartApi = fakeVelaChart().chart;
    fib = { ...fib, active: true, hasFib: true };
    openWith({ trade });
    const fibButton = screen.getByRole('button', { name: 'Fibonacci retracement' });
    expect(fibButton).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(fibButton);
    expect(fib.toggle).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(fib.clear).toHaveBeenCalledTimes(1);
  });

  it('leaves Fib mode on Escape without closing the dialog', () => {
    mockChartApi = fakeVelaChart().chart;
    mockFibTool.mockImplementation(jest.requireActual('../vela/useVelaFib').useVelaFib);
    const onClose = jest.fn();
    rtlRender(
      <ThemeProvider theme={theme}>
        <ChartDialog request={{ trade }} open onClose={onClose} />
      </ThemeProvider>
    );
    const fibButton = screen.getByRole('button', { name: 'Fibonacci retracement' });
    expect(fibButton).toBeEnabled();
    fireEvent.click(fibButton);
    expect(fibButton).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(fibButton).toHaveAttribute('aria-pressed', 'false');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("disarms Fib and removes the user's drawings on a new candle size", () => {
    const fake = fakeVelaChart();
    mockChartApi = fake.chart;
    mockFibTool.mockImplementation(jest.requireActual('../vela/useVelaFib').useVelaFib);
    openWith({ trade });
    const fibButton = screen.getByRole('button', { name: 'Fibonacci retracement' });
    fireEvent.click(fibButton);
    expect(fibButton).toHaveAttribute('aria-pressed', 'true');
    act(() => fake.place('user-fib'));
    fireEvent.click(intervalButton('1-hour'));
    expect(fibButton).toHaveAttribute('aria-pressed', 'false');
    expect(fake.drawings.removeMany).toHaveBeenCalledWith(['user-fib']);
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
  });

  it("centres a toolbar chart's new candle size on the visible range (ms)", async () => {
    const fake = fakeVelaChart();
    const centre = Date.UTC(2026, 10, 20, 12);
    fake.getVisibleRange.mockReturnValue({ from: centre - 3_600_000, to: centre + 3_600_000 });
    mockChartApi = fake.chart;
    openWith({ calendarId: 'cal-7' });
    const fibButton = screen.getByRole('button', { name: 'Fibonacci retracement' });
    await waitFor(() => expect(fibButton).toBeEnabled());
    fireEvent.click(intervalButton('15-minute'));
    expect(lastWindow()).toEqual(['GBPUSD', centredWindow(centre, '15min', NOW)]);
  });

  it('closes from the close button', async () => {
    openWith({ trade });
    fireEvent.click(screen.getByRole('button', { name: 'Close chart' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('opens nothing for a signed-out visitor', () => {
    mockAuth.mockReturnValue({ user: null, isAuthLoading: false });
    openWith({ trade });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockHistory).not.toHaveBeenCalled();
  });

  it.each([
    ['the same user', 'user-1'],
    ['another user', 'user-2'],
  ])('drops an open dialog on sign-out and keeps it closed when %s signs in', (_, nextId) => {
    const { rerenderTree } = openWith({ trade });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    mockAuth.mockReturnValue({ user: null, isAuthLoading: false });
    rerenderTree();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const callsBefore = mockHistory.mock.calls.length;
    mockAuth.mockReturnValue({
      user: { id: nextId } as ReturnType<typeof useAuthState>['user'],
      isAuthLoading: false,
    });
    rerenderTree();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockHistory.mock.calls.length).toBe(callsBefore);
    // A fresh request still opens.
    fireEvent.click(screen.getByText('open chart'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('useChartDialog throws outside the provider', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => renderHook(() => useChartDialog())).toThrow(/ChartDialogProvider/);
    spy.mockRestore();
  });
});
