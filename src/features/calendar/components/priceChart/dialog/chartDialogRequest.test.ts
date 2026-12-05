import { makeTrade } from 'test-utils/makeTrade';
import { anchoredWindow } from '../../../utils/chartHistory';
import { dayChartWindow, tradeChartWindow } from '../../../utils/priceChartWindow';
import { chartDialogOverlays, chartDialogTrades, chartFitKey } from './chartDialogData';
import { requestTrades, resolveChartRequest, windowCentreMs } from './chartDialogRequest';

const NOW = Date.UTC(2026, 11, 4, 12);

const timed = (tags: string[], overrides: Parameters<typeof makeTrade>[0] = {}) =>
  makeTrade({
    tags,
    entry_time: new Date('2026-12-01T09:42:00Z'),
    exit_time: new Date('2026-12-01T10:17:00Z'),
    ...overrides,
  });

describe('resolveChartRequest', () => {
  it('focuses a trade: its symbol, its own calendar, the window around it', () => {
    const trade = timed(['Setup:Breakout', 'Asset:GBPUSD'], { calendar_id: 'cal-other' });
    expect(resolveChartRequest({ trade }, NOW, 'EURUSD')).toEqual({
      symbol: 'GBPUSD',
      calendarId: 'cal-other',
      focusTradeId: trade.id,
      window: tradeChartWindow(trade, NOW),
    });
  });

  it('gives a trade with no chartable tag no symbol (the default is not used)', () => {
    const trade = timed(['Setup:Breakout']);
    expect(resolveChartRequest({ trade }, NOW, 'EURUSD').symbol).toBeNull();
  });

  it("opens a day on its most-traded chartable symbol and the day's window", () => {
    const date = new Date(2026, 11, 1);
    const trades = [
      timed(['Asset:XAUUSD']),
      timed(['Asset:EURUSD']),
      timed(['Asset:EURUSD']),
      timed(['Setup:Breakout']),
    ];
    expect(resolveChartRequest({ date, trades, calendarId: 'cal-9' }, NOW, 'GBPUSD')).toEqual({
      symbol: 'EURUSD',
      calendarId: 'cal-9',
      focusTradeId: null,
      window: dayChartWindow(date, NOW),
    });
  });

  it('gives a day without chartable trades no symbol', () => {
    const req = { date: new Date(2026, 11, 1), trades: [timed([])], calendarId: 'cal-9' };
    expect(resolveChartRequest(req, NOW, 'GBPUSD').symbol).toBeNull();
  });

  it('opens the toolbar on the default symbol, 1-hour bars ending now', () => {
    expect(resolveChartRequest({ calendarId: 'cal-9' }, NOW, 'XAUUSD')).toEqual({
      symbol: 'XAUUSD',
      calendarId: 'cal-9',
      focusTradeId: null,
      window: anchoredWindow(NOW, '1h', NOW),
    });
    expect(resolveChartRequest({ calendarId: 'cal-9' }, NOW, null).symbol).toBeNull();
  });
});

describe('requestTrades', () => {
  it("is the focused trade, the day's trades, or none for the toolbar", () => {
    const trade = timed(['Asset:EURUSD']);
    const trades = [trade, timed(['Asset:GBPUSD'])];
    expect(requestTrades({ trade })).toEqual([trade]);
    expect(requestTrades({ date: new Date(), trades, calendarId: 'c' })).toBe(trades);
    expect(requestTrades({ calendarId: 'c' })).toEqual([]);
  });
});

describe('windowCentreMs and chartFitKey', () => {
  it('centres a window and keys it by symbol, interval and bounds', () => {
    const w = { fromMs: 1000, toMs: 3000, interval: '5min' as const };
    expect(windowCentreMs(w)).toBe(2000);
    expect(chartFitKey('EURUSD', w)).toBe('EURUSD|5min|1000|3000');
  });
});

describe('chartDialogTrades', () => {
  it("lays the request's full trades on the symbol over the lean rows, by id", () => {
    const full = timed(['Asset:EURUSD'], { stop_loss: 1.09 });
    const leanCopy = { ...full, stop_loss: undefined };
    const other = timed(['Asset:EURUSD']);
    const offSymbol = timed(['Asset:GBPUSD']);
    const result = chartDialogTrades([full, offSymbol], [leanCopy, other], 'EURUSD');
    expect(result).toEqual([full, other]);
    expect(chartDialogTrades([full], [other], null)).toEqual([]);
  });
});

describe('chartDialogOverlays', () => {
  // 5-min bars covering both trades' times.
  const start = Date.UTC(2026, 11, 1, 9) / 1000;
  const candles = Array.from({ length: 30 }, (_, i) => ({ time: start + i * 300 }));
  const focus = timed(['Asset:EURUSD'], { entry_price: 1.1, stop_loss: 1.09, take_profit: 1.12 });
  const other = timed(['Asset:EURUSD'], { entry_price: 1.2, stop_loss: 1.19 });

  it("marks every trade but draws only the focused trade's lines", () => {
    const overlays = chartDialogOverlays([other, focus], focus.id, candles, '5min');
    expect(overlays.markers).toHaveLength(4);
    expect(overlays.priceLines.map((l) => l.price).sort()).toEqual([1.09, 1.1, 1.12]);
  });

  it('draws lines for a lone trade, none for several without a focus', () => {
    expect(chartDialogOverlays([other], null, candles, '5min').priceLines).toHaveLength(2);
    expect(chartDialogOverlays([other, focus], null, candles, '5min').priceLines).toEqual([]);
  });

  it('has nothing to draw before candles arrive', () => {
    expect(chartDialogOverlays([focus], focus.id, [], '5min')).toEqual({
      markers: [],
      priceLines: [],
    });
    expect(chartDialogOverlays([focus], focus.id, candles, null).markers).toEqual([]);
  });
});
