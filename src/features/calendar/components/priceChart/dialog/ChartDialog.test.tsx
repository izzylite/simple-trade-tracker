import React from 'react';
import {
  act,
  fireEvent,
  render as rtlRender,
  renderHook,
  screen,
  waitFor,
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
import { useChartTrades } from '../../../hooks/useChartTrades';
import { getTradeRepository } from '../../../services/calendarService';
import type { Trade } from '../../../types/dualWrite';
import { DAY_MS, HOUR_MS } from '../../../utils/priceChartWindow';
import type { Vela } from '@luxalgo/vela';
import { fakeVelaChart } from '../vela/testing/fakeVelaChart';
import type { ChartWorkspaceProps } from '../vela/ChartWorkspace';
import type { DrawingSpec } from '../vela/tradeDrawings';
import { useTradeDrawings } from '../vela/useTradeDrawings';
import type { EscapeClaim, EscapeGuard } from '../vela/workspaceEscape';
import { Z_INDEX } from 'styles/zIndex';
import ChartDialog, { CHART_DIALOG_Z_INDEX } from './ChartDialog';
import ChartDialogContent from './ChartDialogContent';
import { initialView, resolveChartRequest } from './chartDialogRequest';

const MOCK_NOW = Date.UTC(2026, 11, 4, 12);
const NOW = MOCK_NOW;

// jsdom cannot run Vela, and the hooks would call Supabase: mock the workspace and the data.
jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));
jest.mock('../../../hooks/useChartTrades', () => ({ useChartTrades: jest.fn() }));
jest.mock('../../../services/calendarService', () => ({ getTradeRepository: jest.fn() }));
jest.mock('../vela/useTradeDrawings', () => ({ useTradeDrawings: jest.fn() }));
// CRA resets jest.fn implementations before each test: a plain function survives.
/** The saved timeframe preference the stand-in chart memory reports (null: none). */
let mockPreferred: string | null = null;
jest.mock('../vela/chartMemory', () => ({
  knownViewPrefs: () => ({ timeframe: mockPreferred, visibleBars: null }),
  loadViewPrefs: () => Promise.resolve({ timeframe: mockPreferred, visibleBars: null }),
}));
jest.mock('../../../utils/priceChartWindow', () => ({
  ...jest.requireActual('../../../utils/priceChartWindow'),
  currentMinuteMs: () => MOCK_NOW,
}));
/** When set, the stand-in workspace hands this chart over through onChartReady. */
let mockChartApi: Vela | null = null;
/** When set, the stand-in workspace hands this guard over through onEscapeGuard. */
let mockGuard: EscapeGuard | null = null;
/** The props of the stand-in workspace's last render (functions included). */
let mockWorkspaceProps: ChartWorkspaceProps | null = null;
jest.mock('../vela/ChartWorkspace', () => {
  const { useEffect } = jest.requireActual('react');
  const StandInWorkspace = (props: ChartWorkspaceProps) => {
    mockWorkspaceProps = props;
    useEffect(() => {
      if (mockChartApi) props.onChartReady?.(mockChartApi);
      if (mockGuard) props.onEscapeGuard?.(mockGuard);
      return () => {
        props.onChartReady?.(null);
        props.onEscapeGuard?.(null);
      };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="chart-workspace" />;
  };
  return { __esModule: true, default: StandInWorkspace };
});

const mockAuth = useAuthState as jest.MockedFunction<typeof useAuthState>;
const mockChartTrades = useChartTrades as jest.MockedFunction<typeof useChartTrades>;
const mockRepo = getTradeRepository as jest.MockedFunction<typeof getTradeRepository>;
const mockTradeDrawings = useTradeDrawings as jest.MockedFunction<typeof useTradeDrawings>;

const theme = createAppTheme('dark');
const ENTRY = Date.UTC(2026, 11, 1, 9);

let getRecentTradeTags: jest.Mock;

beforeEach(() => {
  mockChartApi = null;
  mockGuard = null;
  mockWorkspaceProps = null;
  mockAuth.mockReturnValue({
    user: { id: 'user-1' } as ReturnType<typeof useAuthState>['user'],
    isAuthLoading: false,
  });
  mockTradeDrawings.mockReturnValue(new Set());
  mockChartTrades.mockReturnValue({ trades: [], error: null });
  getRecentTradeTags = jest.fn().mockResolvedValue([['Asset:GBPUSD'], ['Asset:GBPUSD']]);
  mockRepo.mockReturnValue({ getRecentTradeTags } as unknown as ReturnType<
    typeof getTradeRepository
  >);
});

const Opener: React.FC<{ request: ChartRequest }> = ({ request }) => {
  const { openChart } = useChartDialog();
  return <button onClick={() => openChart(request)}>open chart</button>;
};

function openWith(request: ChartRequest) {
  const tree = () => (
    <ThemeProvider theme={theme}>
      <ChartDialogProvider content={ChartDialogContent}>
        <Opener request={request} />
      </ChartDialogProvider>
    </ThemeProvider>
  );
  const { rerender } = rtlRender(tree());
  fireEvent.click(screen.getByText('open chart'));
  return { rerenderTree: () => rerender(tree()) };
}

/** A stand-in chart that already shows `range` (epoch ms). */
function chartShowing(range = { from: ENTRY - DAY_MS, to: ENTRY + DAY_MS }) {
  const fake = fakeVelaChart();
  fake.getVisibleRange.mockReturnValue(range);
  mockChartApi = fake.chart;
  return fake;
}

/** The trade drawing specs of the latest render. */
const lastSpecs = (): DrawingSpec[] => mockTradeDrawings.mock.calls.at(-1)![1];
const specTypes = () => lastSpecs().map((d) => d.type).sort();
const anchorPrices = (d: DrawingSpec) =>
  (d.init.anchors as Array<{ price: number }>).map((a) => a.price).sort();
/** Every price any drawing is anchored at. */
const drawnPrices = () => lastSpecs().flatMap(anchorPrices);
const switchMarket = (symbol: string, interval: ChartWorkspaceProps['interval'] = '1h') =>
  act(() => mockWorkspaceProps!.onMarketChange!({ symbol, interval }));

const trade = makeTrade({
  tags: ['Asset:EURUSD'],
  trade_type: 'loss',
  amount: -25,
  entry_price: 1.1,
  stop_loss: 1.09,
  take_profit: 1.12,
  entry_time: new Date(ENTRY),
  exit_time: new Date(ENTRY + 30 * 60_000),
});
const tradeAt = (symbol: string, price: number, offsetMs: number): Trade =>
  makeTrade({
    tags: [`Asset:${symbol}`],
    entry_price: price,
    entry_time: new Date(ENTRY + offsetMs),
    exit_time: new Date(ENTRY + offsetMs + HOUR_MS),
  });

describe('ChartDialog opened on a trade', () => {
  it("opens the workspace on the trade's symbol, a candle size that reaches it, framed", () => {
    openWith({ trade });
    const expected = initialView(resolveChartRequest({ trade }, NOW, null), NOW);
    expect(mockWorkspaceProps).toMatchObject({
      symbol: 'EURUSD',
      interval: expected.interval,
      visibleRange: expected.visibleRange,
    });
    expect(expected.visibleRange!.from).toBeLessThan(ENTRY);
    expect(expected.visibleRange!.to).toBeGreaterThan(ENTRY + 30 * 60_000);
  });

  it('has only a title and close in the header (the chart has its own controls)', () => {
    openWith({ trade });
    expect(screen.getByRole('heading', { name: 'Price chart' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Symbol' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Fibonacci retracement' }))
      .not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close chart' })).toBeInTheDocument();
  });

  it("marks every trade on the symbol but draws only the focused trade's levels", () => {
    chartShowing();
    const other = makeTrade({
      tags: ['Asset:EURUSD'],
      entry_price: 1.3,
      stop_loss: 1.29,
      entry_time: new Date(ENTRY + 2 * HOUR_MS),
      exit_time: new Date(ENTRY + 3 * HOUR_MS),
    });
    mockChartTrades.mockReturnValue({ trades: [other], error: null });
    openWith({ trade });
    expect(specTypes()).toEqual(['iconstamp', 'iconstamp', 'position']);
    const position = lastSpecs().find((d) => d.type === 'position')!;
    expect(anchorPrices(position)).toEqual([1.09, 1.1, 1.12]);
    // The query covers the range on screen plus a screen each side, in whole days (to now).
    expect(mockChartTrades).toHaveBeenLastCalledWith(
      trade.calendar_id, 'EURUSD', Date.UTC(2026, 10, 28), NOW
    );
  });

  it('draws nothing until the chart shows bars', () => {
    openWith({ trade });
    expect(lastSpecs()).toEqual([]);
    expect(mockChartTrades).toHaveBeenLastCalledWith(trade.calendar_id, 'EURUSD', null, null);
  });

  it('moves the trades query with the screen, not with the history Vela loaded', () => {
    const fake = chartShowing();
    openWith({ trade });
    act(() => fake.emit('history:complete', {
      reason: 'depth', oldestTime: ENTRY - 3000 * DAY_MS, barsLoaded: 5000,
    }));
    expect(mockChartTrades).toHaveBeenLastCalledWith(
      trade.calendar_id, 'EURUSD', Date.UTC(2026, 10, 28), NOW
    );
    act(() => fake.emit('viewport:changed', { from: ENTRY - 40 * DAY_MS, to: ENTRY }));
    expect(mockChartTrades).toHaveBeenLastCalledWith(
      trade.calendar_id, 'EURUSD', Date.UTC(2026, 8, 12), NOW
    );
  });

  it('asks for an Asset tag when the trade has no chartable symbol', () => {
    openWith({ trade: makeTrade({ tags: ['Setup:Breakout'] }) });
    expect(screen.getByText(/Add an Asset tag/)).toBeInTheDocument();
    expect(screen.queryByTestId('chart-workspace')).not.toBeInTheDocument();
  });

  it("keeps the broker caveat and says when the trades can't be marked", () => {
    mockChartTrades.mockReturnValue({ trades: [], error: 'Network error' });
    openWith({ trade });
    expect(screen.getByText("Prices may differ slightly from your broker's feed"))
      .toBeInTheDocument();
    expect(screen.getByText('Your trades could not be marked: Network error'))
      .toBeInTheDocument();
  });
});

describe('ChartDialog trades follow the market (Review Focus 4)', () => {
  const eur = tradeAt('EURUSD', 1.3, 2 * HOUR_MS);
  const gbp = tradeAt('GBPUSD', 1.27, 4 * HOUR_MS);

  beforeEach(() => {
    const bySymbol: Record<string, Trade[]> = { EURUSD: [eur], GBPUSD: [gbp] };
    mockChartTrades.mockImplementation((_cal, symbol) => ({
      trades: (symbol && bySymbol[symbol]) || [],
      error: null,
    }));
  });

  it("redraws the new symbol's trades only, and none for a symbol without trades", () => {
    chartShowing();
    openWith({ trade });
    expect(drawnPrices()).toEqual(expect.arrayContaining([1.1, 1.3]));

    switchMarket('GBPUSD');
    expect(mockChartTrades).toHaveBeenLastCalledWith(
      trade.calendar_id, 'GBPUSD', expect.any(Number), expect.any(Number)
    );
    // The focused EURUSD trade (a request seed) and EURUSD's rows are gone.
    expect(drawnPrices()).toEqual([1.27]);

    switchMarket('XAUUSD');
    expect(lastSpecs()).toEqual([]);

    switchMarket('EURUSD', '5min');
    expect(drawnPrices()).toEqual(expect.arrayContaining([1.1, 1.3]));
    expect(drawnPrices()).not.toContain(1.27);
  });
});

describe('ChartDialog during a symbol switch', () => {
  it('drops the old trades as the switch starts and draws the new ones once bars land', () => {
    const gbp = tradeAt('GBPUSD', 1.27, 4 * HOUR_MS);
    mockChartTrades.mockImplementation((_cal, symbol) => ({
      trades: symbol === 'GBPUSD' ? [gbp] : [],
      error: null,
    }));
    const fake = chartShowing();
    openWith({ trade });
    expect(drawnPrices()).toContain(1.1);

    // Vela blanks the chart as the load starts (load:start reported as the market).
    fake.getVisibleRange.mockReturnValue(null);
    switchMarket('GBPUSD');
    expect(lastSpecs()).toEqual([]);
    expect(mockChartTrades).toHaveBeenLastCalledWith(trade.calendar_id, 'GBPUSD', null, null);

    fake.getVisibleRange.mockReturnValue({ from: ENTRY - DAY_MS, to: ENTRY + DAY_MS });
    act(() => fake.emit('load:end', { symbol: 'GBPUSD', timeframe: '60', bars: 300 }));
    expect(drawnPrices()).toEqual([1.27]);
  });
});

describe('ChartDialog opened from the toolbar or a day', () => {
  it('shows the chart skeleton while the default symbol loads', () => {
    getRecentTradeTags.mockReturnValue(new Promise(() => {}));
    openWith({ calendarId: 'cal-7' });
    expect(screen.getByRole('status', { name: 'Loading chart' })).toBeInTheDocument();
  });

  it("opens on the calendar's 90-day most-traded symbol, 1h at the latest bars", async () => {
    openWith({ calendarId: 'cal-7' });
    expect(screen.queryByTestId('chart-workspace')).not.toBeInTheDocument();
    await waitFor(() => expect(mockWorkspaceProps?.symbol).toBe('GBPUSD'));
    expect(mockWorkspaceProps!.interval).toBe('1h');
    expect(mockWorkspaceProps!.visibleRange).toBeUndefined();
    expect(getRecentTradeTags).toHaveBeenCalledWith('cal-7', new Date(NOW - 90 * 86_400_000));
  });

  it('opens on the saved timeframe preference', async () => {
    mockPreferred = '240';
    openWith({ calendarId: 'cal-7' });
    await waitFor(() => expect(mockWorkspaceProps?.symbol).toBe('GBPUSD'));
    expect([mockWorkspaceProps!.interval, mockWorkspaceProps!.timeframe]).toEqual(['1h', '240']);
    mockPreferred = null;
  });

  it('falls back to EURUSD when the recent trades cannot be read', async () => {
    getRecentTradeTags.mockRejectedValue(new Error('offline'));
    openWith({ calendarId: 'cal-7' });
    await waitFor(() => expect(mockWorkspaceProps?.symbol).toBe('EURUSD'));
  });

  it("opens a day on its most-traded symbol and marks the day's trades without lines", () => {
    chartShowing();
    const second = makeTrade({
      tags: ['Asset:EURUSD'],
      entry_price: 1.15,
      stop_loss: 1.05,
      entry_time: new Date(ENTRY + 5 * HOUR_MS),
    });
    openWith({ date: new Date(2026, 11, 1), trades: [trade, second], calendarId: 'cal-1' });
    expect(mockWorkspaceProps!.symbol).toBe('EURUSD');
    expect(mockWorkspaceProps!.visibleRange).toBeDefined();
    expect(specTypes()).toEqual(['iconstamp', 'iconstamp']);
  });
});

describe('ChartDialog Escape', () => {
  function renderDialog(claims: EscapeClaim[]) {
    const claim = jest.fn((e: KeyboardEvent) => (e.key === 'Escape' ? claims.shift()! : 'free'));
    mockGuard = { claim };
    const onClose = jest.fn();
    rtlRender(
      <ThemeProvider theme={theme}>
        <ChartDialog content={ChartDialogContent} request={{ trade }} open onClose={onClose} />
      </ThemeProvider>
    );
    const escape = () => fireEvent.keyDown(screen.getByTestId('chart-workspace'), {
      key: 'Escape',
    });
    return { claim, onClose, escape };
  }

  it('spends an Escape the chart consumed (tool, mode, selection, replay pick)', () => {
    const { claim, onClose, escape } = renderDialog(['consumed', 'free']);
    escape();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when Vela uses the Escape (an open menu, full screen)', () => {
    const { onClose, escape } = renderDialog(['vela', 'free']);
    escape();
    expect(onClose).not.toHaveBeenCalled();
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape when the chart has no use for it', () => {
    const { onClose, escape } = renderDialog(['free']);
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ChartDialog stacking, close and access', () => {
  it('stacks above every dialog that can open it, below snackbars and tooltips', () => {
    expect(CHART_DIALOG_Z_INDEX).toBeGreaterThan(Z_INDEX.DIALOG_POPUP + 10); // gallery zoom
    expect(CHART_DIALOG_Z_INDEX).toBeLessThan(Z_INDEX.SNACKBAR);
    expect(CHART_DIALOG_Z_INDEX).toBeLessThan(Z_INDEX.TOOLTIP);
    openWith({ trade });
    // The z-index MUI applies on `.MuiDialog-root`; jsdom cannot check real stacking.
    // eslint-disable-next-line testing-library/no-node-access
    const root = screen.getByRole('dialog').closest('.MuiDialog-root');
    expect(Number(window.getComputedStyle(root!).zIndex)).toBe(CHART_DIALOG_Z_INDEX);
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
    expect(mockWorkspaceProps).toBeNull();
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
    mockWorkspaceProps = null;
    mockAuth.mockReturnValue({
      user: { id: nextId } as ReturnType<typeof useAuthState>['user'],
      isAuthLoading: false,
    });
    rerenderTree();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockWorkspaceProps).toBeNull();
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
