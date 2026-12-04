import { makeTrade } from 'test-utils/makeTrade';
import { getSessionTimeRange } from 'utils/sessionTimeUtils';
import { CHART_SYMBOLS } from '../../../../../supabase/functions/_shared/chartSymbols';
import {
  alignMarkersToCandles,
  buildChartOverlays,
  buildTradeOverlays,
  exitMarkerTone,
  type TradeMarkerSpec,
} from '../priceChartOverlays';
import { CHARTABLE_SYMBOLS, pricePrecision, resolveChartSymbol } from '../priceChartSymbols';
import {
  INTERVAL_SECONDS,
  chooseInterval,
  currentMinuteMs,
  dayChartWindow,
  snapToBar,
  tradeChartWindow,
  type ChartWindow,
} from '../priceChartWindow';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// Explicit-zone ISO strings keep every window test independent of the runner's time zone.
const at = (iso: string) => new Date(iso);
const FAR_FUTURE = Date.UTC(2030, 0, 1);

const barCount = (w: ChartWindow) =>
  Math.ceil((w.toMs - w.fromMs) / (INTERVAL_SECONDS[w.interval] * 1000));

describe('CHARTABLE_SYMBOLS', () => {
  it('has exactly the keys of the server CHART_SYMBOLS map', () => {
    expect(Array.from(CHARTABLE_SYMBOLS).sort()).toEqual(Object.keys(CHART_SYMBOLS).sort());
    expect(CHARTABLE_SYMBOLS.size).toBe(41);
  });
});

describe('resolveChartSymbol', () => {
  it('returns the first Asset tag that has a chart mapping', () => {
    expect(resolveChartSymbol(['Asset:FOO', 'Asset:EURUSD', 'Asset:GBPUSD'])).toBe('EURUSD');
  });

  it('returns null for empty, missing, or unmapped tags', () => {
    expect(resolveChartSymbol([])).toBeNull();
    expect(resolveChartSymbol(undefined)).toBeNull();
    expect(resolveChartSymbol(['Asset:FOO', 'Setup:Breakout'])).toBeNull();
  });

  it('ignores mapped symbols that are not under the Asset group', () => {
    expect(resolveChartSymbol(['Setup:EURUSD'])).toBeNull();
  });
});

describe('pricePrecision', () => {
  it.each([
    ['USDJPY', 3],
    ['GBPJPY', 3],
    ['EURUSD', 5],
    ['AUDNZD', 5],
    ['XAUUSD', 2],
    ['XAGUSD', 3],
    ['BTCUSD', 2],
    ['ETHUSD', 2],
    ['NAS100', 1],
    ['JP225', 1],
    ['GER40', 1],
  ])('%s has %i decimal places', (symbol, decimals) => {
    expect(pricePrecision(symbol)).toBe(decimals);
  });
});

describe('chooseInterval', () => {
  it('picks the finest interval that fits within 300 bars', () => {
    expect(chooseInterval(2 * HOUR)).toBe('1min');
    expect(chooseInterval(24 * HOUR)).toBe('5min');
  });

  it('is inclusive at the bar limit and steps up just past it', () => {
    expect(chooseInterval(300 * MIN)).toBe('1min');
    expect(chooseInterval(300 * MIN + 1)).toBe('5min');
  });

  it('keeps a 26 h swing at or under 300 bars', () => {
    const interval = chooseInterval(26 * HOUR);
    expect(interval).not.toBe('1min');
    expect(Math.ceil((26 * HOUR) / (INTERVAL_SECONDS[interval] * 1000))).toBeLessThanOrEqual(300);
  });

  it("falls back to '1day' when nothing finer fits", () => {
    expect(chooseInterval(30 * DAY)).toBe('1day');
  });

  it('honours a custom bar budget', () => {
    expect(chooseInterval(2 * HOUR, 60)).toBe('5min');
  });
});

describe('snapToBar', () => {
  it('floors a UTC+1 09:42 entry onto the 08:40 UTC 5-minute bar', () => {
    const entry = new Date('2026-12-01T09:42:00+01:00');
    expect(snapToBar(entry.getTime(), '5min')).toBe(1796114400);
    expect(snapToBar(entry.getTime(), '5min')).toBe(Date.UTC(2026, 11, 1, 8, 40) / 1000);
  });

  it.each([
    ['1min', Date.UTC(2026, 11, 1, 8, 42)],
    ['15min', Date.UTC(2026, 11, 1, 8, 30)],
    ['30min', Date.UTC(2026, 11, 1, 8, 30)],
    ['1h', Date.UTC(2026, 11, 1, 8, 0)],
    ['1day', Date.UTC(2026, 11, 1, 0, 0)],
  ] as const)('floors to a %s boundary in unix seconds', (interval, expectedMs) => {
    expect(snapToBar(Date.UTC(2026, 11, 1, 8, 42, 59, 999), interval)).toBe(expectedMs / 1000);
  });

  it('leaves an already-aligned instant unchanged', () => {
    const aligned = Date.UTC(2026, 11, 1, 8, 40);
    expect(snapToBar(aligned, '5min')).toBe(aligned / 1000);
  });
});

describe('tradeChartWindow: entry/exit times', () => {
  it('pads a short trade by 30 minutes each side at 1-minute bars', () => {
    const trade = makeTrade({
      entry_time: at('2026-12-01T09:00:00Z'),
      exit_time: at('2026-12-01T09:10:00Z'),
    });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 11, 1, 8, 30));
    expect(w.toMs).toBe(Date.UTC(2026, 11, 1, 9, 40));
    expect(w.interval).toBe('1min');
  });

  it('assumes a 1 hour span when there is no exit time', () => {
    const trade = makeTrade({ entry_time: at('2026-12-01T09:00:00Z') });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 11, 1, 8, 30));
    expect(w.toMs).toBe(Date.UTC(2026, 11, 1, 10, 30));
  });

  it('pads half the span for a longer trade', () => {
    const trade = makeTrade({
      entry_time: at('2026-12-01T08:00:00Z'),
      exit_time: at('2026-12-01T12:00:00Z'),
    });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 11, 1, 6, 0));
    expect(w.toMs).toBe(Date.UTC(2026, 11, 1, 14, 0));
  });

  it('caps the pad at one day', () => {
    const trade = makeTrade({
      entry_time: at('2026-11-20T00:00:00Z'),
      exit_time: at('2026-11-24T00:00:00Z'),
    });
    const w = tradeChartWindow(trade, FAR_FUTURE);
    expect(w.fromMs).toBe(Date.UTC(2026, 10, 19));
    expect(w.toMs).toBe(Date.UTC(2026, 10, 25));
  });

  it('spans both days of a 26 h swing at a coarser interval within 300 bars', () => {
    const entry = at('2026-12-01T20:00:00Z');
    const exit = at('2026-12-02T22:00:00Z');
    const w = tradeChartWindow(makeTrade({ entry_time: entry, exit_time: exit }), FAR_FUTURE);
    expect(w.fromMs).toBeLessThan(entry.getTime());
    expect(w.toMs).toBeGreaterThan(exit.getTime());
    expect(w.interval).not.toBe('1min');
    expect(barCount(w)).toBeLessThanOrEqual(300);
  });

  it('prefers the entry time over the session and the trade date', () => {
    const trade = makeTrade({ entry_time: at('2026-12-01T09:00:00Z'), session: 'London' });
    expect(tradeChartWindow(trade, FAR_FUTURE).fromMs).toBe(Date.UTC(2026, 11, 1, 8, 30));
  });
});

describe('tradeChartWindow: session and day fallbacks', () => {
  it('uses the session range padded by an hour when there is no entry time', () => {
    const tradeDate = new Date(2026, 0, 15);
    const range = getSessionTimeRange('London', tradeDate);
    const w = tradeChartWindow(makeTrade({ session: 'London', trade_date: tradeDate }), FAR_FUTURE);
    expect(w.fromMs).toBe(range.start.getTime() - HOUR);
    expect(w.toMs).toBe(range.end.getTime() + HOUR);
    expect(w.fromMs).toBe(Date.UTC(2026, 0, 15, 7, 0));
    expect(w.interval).toBe('5min');
  });

  it('uses the local calendar day when there is no entry time or session', () => {
    const tradeDate = new Date(2026, 5, 10, 15, 30);
    const w = tradeChartWindow(makeTrade({ trade_date: tradeDate }), FAR_FUTURE);
    expect(w.fromMs).toBe(new Date(2026, 5, 10).getTime());
    expect(w.toMs).toBe(new Date(2026, 5, 11).getTime());
    expect(w.interval).toBe('5min');
  });
});

describe('tradeChartWindow: clamping', () => {
  it('clamps the end to now', () => {
    const entry = at('2026-12-01T09:00:00Z');
    const now = entry.getTime() + 50 * MIN;
    const w = tradeChartWindow(makeTrade({ entry_time: entry }), now);
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(entry.getTime() - 30 * MIN);
  });

  it('limits the span to 30 days after clamping the end to now', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const trade = makeTrade({
      entry_time: new Date(now - 40 * DAY),
      exit_time: new Date(now - HOUR),
    });
    const w = tradeChartWindow(trade, now);
    expect(w.toMs).toBe(now);
    expect(w.toMs - w.fromMs).toBe(30 * DAY);
    expect(w.interval).toBe('1day');
  });

  it('gives a future-dated trade a valid 1 hour window ending now', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const trade = makeTrade({ entry_time: new Date(now + 5 * DAY) });
    const w = tradeChartWindow(trade, now);
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(now - HOUR);
    expect(w.interval).toBe('1min');
  });

  it('widens a window that clamping left under an hour to one hour', () => {
    const entry = at('2026-12-01T09:00:00Z');
    const now = entry.getTime() + 10 * MIN;
    const w = tradeChartWindow(makeTrade({ entry_time: entry }), now);
    expect(w.toMs).toBe(now);
    expect(w.toMs - w.fromMs).toBe(HOUR);
  });

  it('always yields a window the server accepts', () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const trades = [
      makeTrade({ entry_time: new Date(now - 90 * DAY), exit_time: new Date(now - 80 * DAY) }),
      makeTrade({ entry_time: new Date(now + DAY) }),
      makeTrade({ session: 'Asia', trade_date: new Date(now + 3 * DAY) }),
      makeTrade({ trade_date: new Date(now - 200 * DAY) }),
    ];
    for (const trade of trades) {
      const w = tradeChartWindow(trade, now);
      expect(w.toMs).toBeGreaterThan(w.fromMs);
      expect(w.toMs).toBeLessThanOrEqual(now);
      expect(w.toMs - w.fromMs).toBeLessThanOrEqual(30 * DAY);
      expect(barCount(w)).toBeLessThanOrEqual(2000);
    }
  });
});

describe('dayChartWindow', () => {
  it('spans local midnight to the next local midnight', () => {
    const w = dayChartWindow(new Date(2026, 5, 10, 15, 30), FAR_FUTURE);
    expect(w.fromMs).toBe(new Date(2026, 5, 10).getTime());
    expect(w.toMs).toBe(new Date(2026, 5, 11).getTime());
    expect(barCount(w)).toBeLessThanOrEqual(300);
  });

  it('clamps today to now', () => {
    const now = new Date(2026, 5, 10, 15, 30).getTime();
    const w = dayChartWindow(new Date(2026, 5, 10), now);
    expect(w.fromMs).toBe(new Date(2026, 5, 10).getTime());
    expect(w.toMs).toBe(now);
  });

  it('widens to one hour right after midnight', () => {
    const now = new Date(2026, 5, 10, 0, 0, 30).getTime();
    const w = dayChartWindow(new Date(2026, 5, 10), now);
    expect(w.toMs).toBe(now);
    expect(w.toMs - w.fromMs).toBe(HOUR);
  });

  it('gives a future day a valid 1 hour window ending now', () => {
    const now = new Date(2026, 5, 10, 15, 30).getTime();
    const w = dayChartWindow(new Date(2026, 5, 20), now);
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(now - HOUR);
  });
});

const formatUsd = (n: number) => `$${n.toFixed(2)}`;

describe('buildTradeOverlays: price lines', () => {
  it('returns no lines when the trade has no prices', () => {
    expect(buildTradeOverlays(makeTrade(), formatUsd).priceLines).toEqual([]);
  });

  it('returns one titled line per price that exists, in a stable order', () => {
    const trade = makeTrade({
      entry_price: 1.1,
      exit_price: 1.12,
      stop_loss: 1.09,
      take_profit: 1.15,
    });
    expect(buildTradeOverlays(trade, formatUsd).priceLines).toEqual([
      { price: 1.1, kind: 'entry', title: 'Entry' },
      { price: 1.12, kind: 'exit', title: 'Exit' },
      { price: 1.09, kind: 'sl', title: 'SL' },
      { price: 1.15, kind: 'tp', title: 'TP' },
    ]);
  });

  it('skips only the missing prices', () => {
    const trade = makeTrade({ entry_price: 1.1, take_profit: 1.15 });
    const kinds = buildTradeOverlays(trade, formatUsd).priceLines.map((l) => l.kind);
    expect(kinds).toEqual(['entry', 'tp']);
  });

  it('treats a zero price as unset, like the rest of the app', () => {
    const trade = makeTrade({ entry_price: 0, stop_loss: 0 });
    expect(buildTradeOverlays(trade, formatUsd).priceLines).toEqual([]);
  });
});

describe('buildTradeOverlays: markers', () => {
  it('returns no markers when the trade has no times', () => {
    expect(buildTradeOverlays(makeTrade(), formatUsd).markers).toEqual([]);
  });

  it('adds only an entry marker when there is no exit time', () => {
    const trade = makeTrade({ entry_time: at('2026-12-01T08:42:00Z') });
    const { markers } = buildTradeOverlays(trade, formatUsd);
    expect(markers.map((m) => m.kind)).toEqual(['entry']);
  });

  it('carries the raw entry time in unix seconds, not snapped to any bar', () => {
    const trade = makeTrade({ entry_time: new Date('2026-12-01T09:42:00+01:00') });
    const [entry] = buildTradeOverlays(trade, formatUsd).markers;
    expect(entry.time).toBe(Date.UTC(2026, 11, 1, 8, 42) / 1000);
  });

  it('lands a UTC+1 09:42 entry on the 08:40 UTC candle of 5-minute data', () => {
    const trade = makeTrade({ entry_time: new Date('2026-12-01T09:42:00+01:00') });
    const fiveMin = [30, 35, 40, 45].map((m) => ({ time: Date.UTC(2026, 11, 1, 8, m) / 1000 }));
    const [entry] = alignMarkersToCandles(
      buildTradeOverlays(trade, formatUsd).markers,
      fiveMin,
      '5min'
    );
    expect(entry.time).toBe(1796114400);
  });

  it('carries direction and outcome and orders entry before exit', () => {
    const trade = makeTrade({
      trade_type: 'win',
      amount: 50,
      direction: 'bullish',
      entry_time: at('2026-12-01T08:42:00Z'),
      exit_time: at('2026-12-01T09:17:00Z'),
    });
    const { markers } = buildTradeOverlays(trade, formatUsd);
    expect(markers).toEqual([
      { kind: 'entry', time: Date.UTC(2026, 11, 1, 8, 42) / 1000, direction: 'bullish',
        outcome: 'win', text: 'Entry' },
      { kind: 'exit', time: Date.UTC(2026, 11, 1, 9, 17) / 1000, direction: 'bullish',
        outcome: 'win', text: '↑ +$50.00' },
    ]);
  });

  it('uses a null direction when the trade has none', () => {
    const trade = makeTrade({ entry_time: at('2026-12-01T08:42:00Z') });
    expect(buildTradeOverlays(trade, formatUsd).markers[0].direction).toBeNull();
  });
});

describe('buildTradeOverlays: exit marker text', () => {
  const exitText = (overrides: Parameters<typeof makeTrade>[0], format = formatUsd) => {
    const trade = makeTrade({ exit_time: at('2026-12-01T09:17:00Z'), ...overrides });
    return buildTradeOverlays(trade, format).markers[0].text;
  };

  it('shows an up arrow and plus sign for a win', () => {
    expect(exitText({ trade_type: 'win', amount: 123.5 })).toBe('↑ +$123.50');
  });

  it('shows a down arrow and a true minus sign (U+2212) for a loss', () => {
    const text = exitText({ trade_type: 'loss', amount: -25 });
    expect(text).toBe('↓ −$25.00');
    expect(text.startsWith('↓ −')).toBe(true);
    expect(text).not.toContain('-');
  });

  it('shows $0 for a breakeven trade', () => {
    expect(exitText({ trade_type: 'breakeven', amount: 0 })).toBe('$0');
  });

  it('formats the absolute amount, so the formatter never sees a negative', () => {
    const format = jest.fn(formatUsd);
    exitText({ trade_type: 'loss', amount: -25 }, format);
    expect(format).toHaveBeenCalledWith(25);
  });

  it('does not double a sign the formatter adds itself', () => {
    const signed = (n: number) => `+$${n}`;
    expect(exitText({ trade_type: 'win', amount: 5 }, signed)).toBe('↑ +$5');
  });

  it('follows the sign of the amount over the trade type', () => {
    expect(exitText({ trade_type: 'win', amount: -10 })).toBe('↓ −$10.00');
    expect(exitText({ trade_type: 'loss', amount: 10 })).toBe('↑ +$10.00');
  });

  it('falls back to the trade type only when the amount is zero', () => {
    expect(exitText({ trade_type: 'loss', amount: 0 })).toBe('↓ −$0.00');
    expect(exitText({ trade_type: 'win', amount: 0 })).toBe('↑ +$0.00');
  });
});

describe('exitMarkerTone', () => {
  it('reads win, loss and flat from the same text the marker shows', () => {
    expect(exitMarkerTone('↑ +$5.00')).toBe('win');
    expect(exitMarkerTone('↓ −$5.00')).toBe('loss');
    expect(exitMarkerTone('$0')).toBe('flat');
  });
});

describe('alignMarkersToCandles', () => {
  const H = 3600;
  // Index 1h bars stamped at :30, like Yahoo's.
  const candles = [0, 1, 2].map((i) => ({ time: 1800 + i * H }));
  const marker = (time: number, kind: TradeMarkerSpec['kind'] = 'entry'): TradeMarkerSpec => ({
    time, kind, direction: null, outcome: 'win', text: kind,
  });

  it('moves a marker onto the last candle at or before its time', () => {
    expect(alignMarkersToCandles([marker(H)], candles, '1h').map((m) => m.time)).toEqual([1800]);
    expect(alignMarkersToCandles([marker(1800)], candles, '1h')[0].time).toBe(1800);
  });

  it('drops markers before the first candle or past the last candle plus one interval', () => {
    const last = candles[2].time;
    const kept = alignMarkersToCandles(
      [marker(0), marker(last + H - 1, 'exit'), marker(last + H)],
      candles,
      '1h'
    );
    expect(kept.map((m) => [m.kind, m.time])).toEqual([['exit', last]]);
  });

  it('returns markers sorted by time', () => {
    const out = alignMarkersToCandles([marker(2 * H, 'exit'), marker(H)], candles, '1h');
    expect(out.map((m) => m.kind)).toEqual(['entry', 'exit']);
  });

  it('puts a first-hour entry on the :30 index bar it falls in', () => {
    const utc = (h: number, m: number) => Date.UTC(2026, 11, 1, h, m) / 1000;
    const indexBars = [14, 15, 16].map((h) => ({ time: utc(h, 30) }));
    const out = alignMarkersToCandles([marker(utc(14, 45))], indexBars, '1h');
    expect(out.map((m) => m.time)).toEqual([utc(14, 30)]);
  });

  it('puts a 10:45 entry on the 10:30 bar, and on the 10:00 bar of on-the-hour data', () => {
    const utc = (h: number, m: number) => Date.UTC(2026, 11, 1, h, m) / 1000;
    const at30 = [9, 10, 11].map((h) => ({ time: utc(h, 30) }));
    const onHour = [9, 10, 11].map((h) => ({ time: utc(h, 0) }));
    expect(alignMarkersToCandles([marker(utc(10, 45))], at30, '1h')[0].time).toBe(utc(10, 30));
    expect(alignMarkersToCandles([marker(utc(10, 45))], onHour, '1h')[0].time).toBe(utc(10, 0));
  });

  it('returns nothing when there are no candles', () => {
    expect(alignMarkersToCandles([marker(H)], [], '1h')).toEqual([]);
  });
});

describe('buildChartOverlays', () => {
  const H = 3600;
  const hourBars = [0, 1, 2, 3].map((i) => ({ time: i * H }));
  const timed = (entry: number, exit: number, extra = {}) =>
    makeTrade({
      amount: 10,
      trade_type: 'win',
      entry_price: 1.1,
      stop_loss: 1.09,
      entry_time: new Date(entry * 1000),
      exit_time: new Date(exit * 1000),
      ...extra,
    });

  it("keeps a lone trade's price lines and puts its markers on candles", () => {
    const out = buildChartOverlays([timed(H + 600, 2 * H + 600)], hourBars, '1h', formatUsd);
    expect(out.markers.map((m) => [m.kind, m.time])).toEqual([['entry', H], ['exit', 2 * H]]);
    expect(out.priceLines.map((l) => l.kind)).toEqual(['entry', 'sl']);
  });

  it("merges every trade's markers in time order, with no price lines for several", () => {
    const late = timed(2 * H + 60, 3 * H + 60);
    const early = timed(60, H + 60);
    const out = buildChartOverlays([late, early], hourBars, '1h', formatUsd);
    expect(out.markers.map((m) => m.time)).toEqual([0, H, 2 * H, 3 * H]);
    expect(out.priceLines).toEqual([]);
  });

  it('returns nothing for no trades', () => {
    expect(buildChartOverlays([], hourBars, '1h', formatUsd)).toEqual({
      markers: [],
      priceLines: [],
    });
  });
});

describe('currentMinuteMs', () => {
  afterEach(() => jest.useRealTimers());

  it('floors the clock to the minute, so a window built twice in a minute is identical', () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.UTC(2026, 11, 4, 12, 7, 41, 500));
    expect(currentMinuteMs()).toBe(Date.UTC(2026, 11, 4, 12, 7));
    jest.setSystemTime(Date.UTC(2026, 11, 4, 12, 7, 59, 999));
    expect(currentMinuteMs()).toBe(Date.UTC(2026, 11, 4, 12, 7));
  });
});
