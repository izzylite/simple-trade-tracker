import { makeTrade } from 'test-utils/makeTrade';
import {
  buildTradeOverlays,
  exitMarkerTone,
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
