import { makeTrade } from 'test-utils/makeTrade';
import {
  alignMarkersToCandles,
  buildChartOverlays,
  buildTradeOverlays,
  exitMarkerTone,
  type TradeMarkerSpec,
} from '../priceChartOverlays';

// Explicit-zone ISO strings keep every test independent of the runner's time zone.
const at = (iso: string) => new Date(iso);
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
