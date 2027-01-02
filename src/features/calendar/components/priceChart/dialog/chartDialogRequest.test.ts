import { makeTrade } from 'test-utils/makeTrade';
import {
  DAY_MS,
  dayChartWindow,
  HOUR_MS,
  localDayEndMs,
  MINUTE_MS,
  tradeChartWindow,
} from '../../../utils/priceChartWindow';
import { firstLoadReachMs } from '../vela/providerWindows';
import { MAX_DRAWN_TRADES } from '../vela/tradeDrawings';
import { chartDialogDrawings, chartDialogTrades } from './chartDialogData';
import { frameSpan } from './useChartSpan';
import {
  framedRange,
  initialView,
  MIN_FRAME_BARS,
  requestTrades,
  resolveChartRequest,
} from './chartDialogRequest';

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
      focus: tradeChartWindow(trade, NOW),
      endMs: localDayEndMs(trade.exit_time!),
    });
  });

  it('ends a trade held past midnight with the day it closed in, so its exit shows', () => {
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(2026, 10, 30, 22),
      exit_time: new Date(2026, 11, 1, 3),
    });
    expect(resolveChartRequest({ trade }, NOW, null).endMs).toBe(new Date(2026, 11, 2).getTime());
  });

  it("does not end a chart for today's trade: it runs to now, live", () => {
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(NOW - HOUR_MS),
      exit_time: new Date(NOW - MINUTE_MS),
    });
    expect(resolveChartRequest({ trade }, NOW, null).endMs).toBeNull();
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
      focus: dayChartWindow(date, NOW),
      endMs: new Date(2026, 11, 2).getTime(),
    });
  });

  it('gives a day without chartable trades no symbol', () => {
    const req = { date: new Date(2026, 11, 1), trades: [timed([])], calendarId: 'cal-9' };
    expect(resolveChartRequest(req, NOW, 'GBPUSD').symbol).toBeNull();
  });

  it('opens the toolbar on the default symbol, without a focus', () => {
    expect(resolveChartRequest({ calendarId: 'cal-9' }, NOW, 'XAUUSD')).toEqual({
      symbol: 'XAUUSD',
      calendarId: 'cal-9',
      focusTradeId: null,
      focus: null,
      endMs: null,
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

describe('initialView', () => {
  const resolved = (
    focus: ReturnType<typeof tradeChartWindow> | null,
    endMs: number | null = null,
  ) => ({ symbol: 'EURUSD', calendarId: 'c', focusTradeId: null, focus, endMs });

  it('opens the toolbar on 1-hour candles at the latest bars', () => {
    expect(initialView(resolved(null), NOW)).toEqual({ interval: '1h', timeframe: '60' });
  });

  it('opens the toolbar on the preferred timeframe, merged ones included', () => {
    expect(initialView(resolved(null), NOW, { timeframe: '240', visibleBars: null })).toEqual({ interval: '1h', timeframe: '240' });
  });

  it('ignores a preferred timeframe the chart does not offer', () => {
    expect(initialView(resolved(null), NOW, { timeframe: '3M', visibleBars: null })).toEqual({ interval: '1h', timeframe: '60' });
  });

  it('opens the toolbar at the saved zoom on its latest candles, never a clock window', () => {
    const view = initialView(resolved(null), NOW, { timeframe: null, visibleBars: 80 });
    expect(view).toEqual({ interval: '1h', timeframe: '60', latestBars: 80 });
  });

  it('frames a trade at the saved zoom, wider when the trade does not fit', () => {
    const entry = NOW - 10 * DAY_MS;
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(entry),
      exit_time: new Date(entry + 2 * HOUR_MS),
    });
    const focus = tradeChartWindow(trade, NOW);
    const zoomed = initialView(resolved(focus), NOW, { timeframe: '15', visibleBars: 120 });
    const range = zoomed.visibleRange!;
    expect(range.to - range.from).toBe(120 * 15 * MINUTE_MS);
    const tight = initialView(resolved(focus), NOW, { timeframe: '15', visibleBars: 2 }).visibleRange!;
    expect(tight.to - tight.from).toBe(focus.toMs - focus.fromMs);
  });

  it('opens a trade on the preferred timeframe when it reaches and frames the trade', () => {
    const entry = NOW - 10 * DAY_MS;
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(entry),
      exit_time: new Date(entry + 2 * HOUR_MS),
    });
    const view = initialView(resolved(tradeChartWindow(trade, NOW)), NOW, { timeframe: '15', visibleBars: null });
    expect(view).toMatchObject({ interval: '15min', timeframe: '15' });
    expect(view.visibleRange!.from).toBeLessThan(entry);
  });

  it('falls back to the automatic pick when the preference cannot reach the trade', () => {
    const entry = NOW - 40 * DAY_MS; // 1m history reaches 31 days back
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(entry),
      exit_time: new Date(entry + 2 * HOUR_MS),
    });
    const focus = tradeChartWindow(trade, NOW);
    expect(initialView(resolved(focus), NOW, { timeframe: '1', visibleBars: null })).toEqual(initialView(resolved(focus), NOW));
  });

  it('frames a recent trade on fine candles', () => {
    const entry = NOW - DAY_MS;
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(entry),
      exit_time: new Date(entry + 35 * MINUTE_MS),
    });
    const focus = tradeChartWindow(trade, NOW);
    const view = initialView(resolved(focus), NOW);
    expect(view.interval).toBe('1min');
    expect(view.visibleRange!.from).toBeLessThanOrEqual(focus.fromMs);
    expect(view.visibleRange!.to).toBeGreaterThanOrEqual(focus.toMs);
  });

  it('opens a trade 5 months old on candles whose first load reaches it, framing it', () => {
    const entry = NOW - 150 * DAY_MS;
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(entry),
      exit_time: new Date(entry + 2 * HOUR_MS),
    });
    const view = initialView(resolved(tradeChartWindow(trade, NOW)), NOW);
    expect(view.interval).toBe('1h');
    expect(NOW - firstLoadReachMs(view.interval)).toBeLessThan(view.visibleRange!.from);
    expect(view.visibleRange!.from).toBeLessThan(entry);
    expect(view.visibleRange!.to).toBeGreaterThan(entry + 2 * HOUR_MS);
  });
  it('opens an old trade whose history ends at its day on fine candles, ending there', () => {
    const entry = NOW - 150 * DAY_MS;
    const trade = timed(['Asset:EURUSD'], {
      entry_time: new Date(entry),
      exit_time: new Date(entry + 2 * HOUR_MS),
    });
    const endMs = localDayEndMs(trade.exit_time!);
    const view = initialView(resolved(tradeChartWindow(trade, NOW), endMs), NOW);
    expect(view).toMatchObject({ interval: '5min', endMs });
    expect(view.visibleRange!.to).toBeLessThanOrEqual(endMs);
    expect(view.visibleRange!.from).toBeLessThan(entry);
  });
});

describe('framedRange', () => {
  it('widens a short focus to MIN_FRAME_BARS bars, centred', () => {
    const fromMs = NOW - 10 * DAY_MS;
    const focus = { fromMs, toMs: fromMs + HOUR_MS, interval: '1h' as const };
    const range = framedRange(focus, '1h', NOW);
    expect(range.to - range.from).toBe(MIN_FRAME_BARS * HOUR_MS);
    expect((range.from + range.to) / 2).toBe((focus.fromMs + focus.toMs) / 2);
  });

  it('frames a focus inside the first load as it is', () => {
    const fromMs = NOW - 2 * DAY_MS;
    const focus = { fromMs, toMs: fromMs + HOUR_MS, interval: '1h' as const };
    expect(framedRange(focus, '1min', NOW).from).toBe(fromMs);
  });

  it("never starts before the candle size's first load reaches (~3.5 days at 1m)", () => {
    const fromMs = NOW - 4 * DAY_MS;
    const wide = { fromMs, toMs: fromMs + HOUR_MS, interval: '1h' as const };
    expect(framedRange(wide, '1min', NOW).from).toBe(NOW - firstLoadReachMs('1min'));
  });

  it('frames the oldest reachable bars, never an inverted range, for a focus past the cap', () => {
    const fromMs = NOW - 8000 * DAY_MS; // past the daily first load (5000 days)
    const focus = { fromMs, toMs: fromMs + HOUR_MS, interval: '1day' as const };
    const range = framedRange(focus, '1day', NOW);
    expect(range.from).toBe(NOW - firstLoadReachMs('1day'));
    expect(range.to - range.from).toBe(MIN_FRAME_BARS * DAY_MS);
  });

  it('keeps a long focus as it is, and never ends after now', () => {
    const focus = { fromMs: NOW - 5 * HOUR_MS, toMs: NOW, interval: '1min' as const };
    expect(framedRange(focus, '1min', NOW)).toEqual({ from: focus.fromMs, to: NOW });
    const recent = { fromMs: NOW - 5 * MINUTE_MS, toMs: NOW, interval: '1min' as const };
    expect(framedRange(recent, '15min', NOW)).toEqual({
      from: NOW - MIN_FRAME_BARS * 15 * MINUTE_MS,
      to: NOW,
    });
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

describe('chartDialogDrawings', () => {
  const COLORS = { win: 'green', loss: 'red', flat: 'grey', neutral: 'violet' };
  const SPAN = { from: 0, to: Date.UTC(2030, 0, 1), centerMs: Date.UTC(2026, 11, 1) };
  const focus = timed(['Asset:EURUSD'], { entry_price: 1.1, stop_loss: 1.09, take_profit: 1.12 });
  const other = timed(['Asset:EURUSD'], { entry_price: 1.2, stop_loss: 1.19 });
  const types = (trades: typeof focus[], focusId: string | null) =>
    chartDialogDrawings(trades, focusId, SPAN, '5min', COLORS).map((d) => d.type).sort();

  it("marks every trade but draws only the focused trade's levels", () => {
    expect(types([other, focus], focus.id)).toEqual(['iconstamp', 'iconstamp', 'position']);
  });

  it('draws levels for a lone trade, none for several without a focus', () => {
    expect(types([other], null)).toEqual(['hray', 'iconstamp']);
    expect(types([other, focus], null)).toEqual(['iconstamp', 'iconstamp']);
  });

  it('has nothing to draw before the chart shows bars, or without trades', () => {
    expect(chartDialogDrawings([focus], focus.id, null, '5min', COLORS)).toEqual([]);
    expect(chartDialogDrawings([], focus.id, SPAN, '5min', COLORS)).toEqual([]);
  });

  it('draws at most MAX_DRAWN_TRADES trades, the ones nearest the span centre', () => {
    const centre = Date.UTC(2026, 5, 1);
    const many = Array.from({ length: MAX_DRAWN_TRADES + 50 }, (_, i) =>
      timed(['Asset:EURUSD'], {
        entry_price: 1.1,
        entry_time: new Date(centre + (i - 100) * 3_600_000),
      })
    );
    const span = { from: centre - 86_400_000, to: centre + 86_400_000, centerMs: centre };
    const specs = chartDialogDrawings(many, null, span, '5min', COLORS);
    const drawn = new Set(specs.map((d) => d.tradeId));
    expect(drawn.size).toBe(MAX_DRAWN_TRADES);
    expect(drawn.has(many[100].id)).toBe(true);
    expect(drawn.has(many[0].id)).toBe(false);
  });

  it('keeps every on-screen trade first when the screen ends at now (span clipped by now)', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const span = frameSpan(null, now - 20 * DAY_MS, now, now)!;
    // 100 trades on screen (the newest 20 days), 200 older ones off screen to the left.
    const at = (ms: number) =>
      timed(['Asset:EURUSD'], { entry_price: 1.1, entry_time: new Date(ms) });
    const onScreen = Array.from({ length: 100 }, (_, i) => at(now - (i + 1) * 4 * HOUR_MS));
    const older = Array.from({ length: 200 }, (_, i) => at(now - 21 * DAY_MS - i * HOUR_MS));
    const specs = chartDialogDrawings([...older, ...onScreen], null, span, '5min', COLORS);
    const drawn = new Set(specs.map((d) => d.tradeId));
    expect(drawn.size).toBe(MAX_DRAWN_TRADES);
    onScreen.forEach((t) => expect(drawn.has(t.id)).toBe(true));
  });
});

describe('framedRange with an ended history', () => {
  it('never frames past where the history ends', () => {
    const endMs = NOW - 10 * DAY_MS;
    const focus = { fromMs: endMs - 2 * HOUR_MS, toMs: endMs - HOUR_MS, interval: '5min' as const };
    expect(framedRange(focus, '5min', NOW, endMs).to).toBeLessThanOrEqual(endMs);
  });
});
