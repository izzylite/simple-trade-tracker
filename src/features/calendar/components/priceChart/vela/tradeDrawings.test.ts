import { makeTrade } from 'test-utils/makeTrade';
import type { Trade } from 'features/calendar/types/dualWrite';
import { buildTradeDrawings, nearestTrades, type DrawingSpec } from './tradeDrawings';

const COLORS = { win: 'WIN', loss: 'LOSS', flat: 'FLAT', neutral: 'NEUTRAL' };
const fmt = (n: number) => `$${n.toFixed(2)}`;
const HOUR_MS = 3_600_000;

const ENTRY = new Date('2026-03-02T10:00:00Z');
const EXIT = new Date('2026-03-02T14:00:00Z');
const ENTRY_MS = ENTRY.getTime();
const EXIT_MS = EXIT.getTime();

function build(trades: Trade[], focusedTradeId: string | null = null): DrawingSpec[] {
  return buildTradeDrawings(trades, focusedTradeId, COLORS, fmt, '1h');
}

const types = (specs: DrawingSpec[]) => specs.map((s) => s.type);
const ofType = (specs: DrawingSpec[], type: string) => specs.filter((s) => s.type === type);
const lineColor = (s: DrawingSpec) => (s.init.style as { lineColor: string }).lineColor;
const textOf = (s: DrawingSpec) => (s.init.text as { value: string } | undefined)?.value;

/** A closed bullish win with no SL/TP. */
const closedTrade = (overrides: Partial<Trade> = {}) =>
  makeTrade({
    direction: 'bullish',
    trade_type: 'win',
    amount: 120,
    entry_time: ENTRY,
    exit_time: EXIT,
    entry_price: 100,
    exit_price: 110,
    ...overrides,
  });

describe('buildTradeDrawings: missing times or prices (Review Focus 5)', () => {
  it('draws nothing for a trade without times', () => {
    const trade = makeTrade({ entry_price: 100, exit_price: 110, stop_loss: 95, take_profit: 120 });
    expect(build([trade])).toEqual([]);
  });

  it('draws nothing for a trade whose prices are all 0 (unset)', () => {
    const trade = makeTrade({
      entry_time: ENTRY,
      exit_time: EXIT,
      entry_price: 0,
      exit_price: 0,
      stop_loss: 0,
      take_profit: 0,
    });
    expect(build([trade])).toEqual([]);
  });

  it('never throws on invalid dates or non-finite prices, and draws nothing for them', () => {
    const trade = makeTrade({
      entry_time: new Date('not a date'),
      exit_time: new Date(NaN),
      entry_price: NaN,
      exit_price: Infinity,
      stop_loss: -5,
    });
    expect(() => build([trade], trade.id)).not.toThrow();
    expect(build([trade], trade.id)).toEqual([]);
  });

  it('draws only the entry marker when the exit price is missing', () => {
    const specs = build([closedTrade({ exit_price: 0 })]);
    expect(types(specs)).toEqual(['arrowmarkup']);
  });

  it('draws only the exit marker (no joining line) when the entry time is missing', () => {
    const specs = build([closedTrade({ entry_time: undefined })]);
    expect(types(specs)).toEqual(['arrowmarkdown']);
  });

  it('puts every anchor in epoch ms with a finite price', () => {
    const specs = build([closedTrade({ stop_loss: 95, take_profit: 120 })]);
    for (const spec of specs) {
      for (const a of spec.init.anchors as Array<{ time: number; price: number }>) {
        expect(Number.isFinite(a.time)).toBe(true);
        expect(Number.isFinite(a.price)).toBe(true);
      }
    }
  });
});

describe('buildTradeDrawings: entry, exit and the line joining them', () => {
  it('draws an entry arrow, a dashed entry→exit trend line and an exit arrow', () => {
    const specs = build([closedTrade()]);
    expect(types(specs)).toEqual(['arrowmarkup', 'trendline', 'arrowmarkdown']);
    const [entry, line, exit] = specs;
    expect(entry.init.anchors).toEqual([{ time: ENTRY_MS, price: 100 }]);
    expect(line.init.anchors).toEqual([
      { time: ENTRY_MS, price: 100 },
      { time: EXIT_MS, price: 110 },
    ]);
    expect(line.init.style).toEqual({ lineColor: 'WIN', lineWidth: 1, lineStyle: 'dashed' });
    expect(exit.init.anchors).toEqual([{ time: EXIT_MS, price: 110 }]);
  });

  it('labels the exit with the overlay text and colours it and the line in the win tone', () => {
    const specs = build([closedTrade()]);
    const exit = specs[2];
    expect(textOf(exit)).toBe('↑ +$120.00');
    expect((exit.init.text as { color: string }).color).toBe('WIN');
    expect(lineColor(exit)).toBe('WIN');
    expect(lineColor(specs[1])).toBe('WIN');
  });

  it('uses the loss tone for a loss and the flat tone for breakeven', () => {
    const lossSpecs = build([closedTrade({ trade_type: 'loss', amount: -80 })]);
    expect(textOf(lossSpecs[2])).toBe('↓ −$80.00');
    expect(lineColor(lossSpecs[2])).toBe('LOSS');
    expect(lineColor(lossSpecs[1])).toBe('LOSS');

    const flatSpecs = build([closedTrade({ trade_type: 'breakeven', amount: 0 })]);
    expect(textOf(flatSpecs[2])).toBe('$0');
    expect(lineColor(flatSpecs[2])).toBe('FLAT');
    expect(lineColor(flatSpecs[1])).toBe('FLAT');
  });

  it('labels the entry "Entry" in the neutral colour', () => {
    const [entry] = build([closedTrade()]);
    expect(textOf(entry)).toBe('Entry');
    expect(lineColor(entry)).toBe('NEUTRAL');
  });

  it('flips the arrows for a short: entry points down, exit points up', () => {
    const specs = build([closedTrade({ direction: 'bearish' })]);
    expect(types(specs)).toEqual(['arrowmarkdown', 'trendline', 'arrowmarkup']);
  });

  it('marks an entry of unknown direction with a dot stamp, exit above', () => {
    const specs = build([closedTrade({ direction: null })]);
    expect(types(specs)).toEqual(['iconstamp', 'trendline', 'arrowmarkdown']);
    expect(specs[0].init.props).toEqual({ glyph: '●', size: 'small' });
    expect(lineColor(specs[0])).toBe('NEUTRAL');
  });

  it('draws every trade on the chart', () => {
    const specs = build([closedTrade(), closedTrade({ direction: 'bearish' })]);
    expect(specs).toHaveLength(6);
  });
});

describe('buildTradeDrawings: position vs horizontal rays', () => {
  const withLevels = (overrides: Partial<Trade> = {}) =>
    closedTrade({ stop_loss: 95, take_profit: 120, ...overrides });

  it('draws the lone trade with entry, SL, TP and entry time as one position', () => {
    const specs = build([withLevels()]);
    const [position] = ofType(specs, 'position');
    expect(ofType(specs, 'position')).toHaveLength(1);
    expect(position.init.anchors).toEqual([
      { time: ENTRY_MS, price: 100 },
      { time: EXIT_MS, price: 95 },
      { time: EXIT_MS, price: 120 },
    ]);
    expect(position.init.props).toEqual({
      profitColor: 'WIN',
      lossColor: 'LOSS',
      showLossSize: false,
      showProgress: false,
    });
    expect(lineColor(position)).toBe('NEUTRAL');
    expect(ofType(specs, 'hray')).toEqual([]);
  });

  it('drops the "Entry" label when the position already draws the entry line', () => {
    const specs = build([withLevels()]);
    expect(textOf(ofType(specs, 'arrowmarkup')[0])).toBeUndefined();
  });

  it('ends an open position 20 bars after the entry', () => {
    const specs = build([withLevels({ exit_time: undefined, exit_price: undefined })]);
    const [position] = ofType(specs, 'position');
    const end = ENTRY_MS + 20 * HOUR_MS;
    expect((position.init.anchors as Array<{ time: number }>).map((a) => a.time)).toEqual([
      ENTRY_MS,
      end,
      end,
    ]);
  });

  it('uses the focused trade when several are on the chart', () => {
    const other = withLevels();
    const focused = withLevels({ direction: 'bearish', stop_loss: 105, take_profit: 90 });
    const specs = build([other, focused], focused.id);
    const positions = ofType(specs, 'position');
    expect(positions).toHaveLength(1);
    expect((positions[0].init.anchors as Array<{ price: number }>)[1].price).toBe(105);
  });

  it('draws no levels for unfocused trades among several', () => {
    const specs = build([withLevels(), withLevels()]);
    expect(ofType(specs, 'position')).toEqual([]);
    expect(ofType(specs, 'hray')).toEqual([]);
  });

  it('draws an hray labelled SL / TP for each level present when one is missing', () => {
    const onlySl = build([withLevels({ take_profit: 0 })]);
    expect(ofType(onlySl, 'position')).toEqual([]);
    const [sl] = ofType(onlySl, 'hray');
    expect(ofType(onlySl, 'hray')).toHaveLength(1);
    expect(sl.init.anchors).toEqual([{ time: ENTRY_MS, price: 95 }]);
    expect(textOf(sl)).toBe('SL');
    expect(sl.init.style).toEqual({ lineColor: 'LOSS', lineWidth: 1, lineStyle: 'dashed' });

    const onlyTp = build([withLevels({ stop_loss: undefined })]);
    const [tp] = ofType(onlyTp, 'hray');
    expect(textOf(tp)).toBe('TP');
    expect(lineColor(tp)).toBe('WIN');
  });

  it('keeps the "Entry" label when only rays are drawn', () => {
    const specs = build([withLevels({ take_profit: 0 })]);
    expect(textOf(ofType(specs, 'arrowmarkup')[0])).toBe('Entry');
  });

  it('falls back to rays when the entry price is missing', () => {
    const specs = build([withLevels({ entry_price: 0 })]);
    expect(ofType(specs, 'position')).toEqual([]);
    expect(ofType(specs, 'hray').map(textOf)).toEqual(['SL', 'TP']);
  });

  it('draws no levels without an entry time to anchor them', () => {
    const specs = build([withLevels({ entry_time: undefined })]);
    expect(ofType(specs, 'position')).toEqual([]);
    expect(ofType(specs, 'hray')).toEqual([]);
  });
});

describe('buildTradeDrawings: position direction', () => {
  const levels = (direction: Trade['direction'], stop_loss: number, take_profit: number) =>
    closedTrade({ direction, stop_loss, take_profit });
  const positionOf = (trade: Trade) => ofType(build([trade]), 'position')[0];

  it('draws a long for a bullish trade with SL below and TP above the entry', () => {
    expect(positionOf(levels('bullish', 95, 120))).toBeDefined();
  });

  it('draws a short for a bearish trade with SL above and TP below the entry', () => {
    const p = positionOf(levels('bearish', 105, 90));
    expect((p.init.anchors as Array<{ price: number }>).map((a) => a.price)).toEqual([
      100, 105, 90,
    ]);
  });

  it('infers long or short from TP vs entry when the direction is unknown', () => {
    expect(positionOf(levels(null, 95, 120))).toBeDefined();
    expect(positionOf(levels(undefined, 105, 90))).toBeDefined();
  });

  it('falls back to rays when the levels contradict the direction', () => {
    const bullishTpBelow = build([levels('bullish', 105, 90)]);
    expect(ofType(bullishTpBelow, 'position')).toEqual([]);
    expect(ofType(bullishTpBelow, 'hray')).toHaveLength(2);

    const bearishTpAbove = build([levels('bearish', 95, 120)]);
    expect(ofType(bearishTpAbove, 'position')).toEqual([]);
  });

  it('falls back to rays when SL and TP sit on the same side of the entry', () => {
    const specs = build([levels(null, 110, 120)]);
    expect(ofType(specs, 'position')).toEqual([]);
    expect(ofType(specs, 'hray')).toHaveLength(2);
  });
});

describe('nearestTrades: a bounded set around the screen (scale)', () => {
  const at = (hours: number) => closedTrade({ entry_time: new Date(ENTRY_MS + hours * HOUR_MS) });
  const trades = [at(-10), at(-1), at(0), at(2), at(30)];

  it('returns the trades as given when they fit', () => {
    expect(nearestTrades(trades, ENTRY_MS, null, 5)).toBe(trades);
  });

  it('keeps the closest ones to the centre, in their given order', () => {
    expect(nearestTrades(trades, ENTRY_MS, null, 3)).toEqual([trades[1], trades[2], trades[3]]);
  });

  it('always keeps the focused trade, dropping the farthest of the rest', () => {
    const kept = nearestTrades(trades, ENTRY_MS, trades[4].id, 3);
    expect(kept).toEqual([trades[1], trades[2], trades[4]]);
  });

  it('places the trade time from the exit or the trade date when there is no entry', () => {
    const exitOnly = closedTrade({ entry_time: undefined, exit_time: new Date(ENTRY_MS) });
    const far = at(100);
    expect(nearestTrades([far, exitOnly], ENTRY_MS, null, 1)).toEqual([exitOnly]);
  });

  it('tags each drawing with its trade', () => {
    const trade = closedTrade();
    expect(build([trade]).every((d) => d.tradeId === trade.id)).toBe(true);
  });
});
