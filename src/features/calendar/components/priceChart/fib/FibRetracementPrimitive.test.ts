import { createTheme } from '@mui/material/styles';
import type { SeriesAttachedParameter, Time } from 'lightweight-charts';
import { FIB_RATIOS, fibLevels } from '../../../utils/fibonacci';
import {
  FibRetracementPrimitive,
  fibLevelCoordinates,
  getFibColors,
  type FibColors,
} from './FibRetracementPrimitive';

const COLORS: FibColors = { line: '#8a8f98', highlight: '#7c3aed', fontFamily: 'Inter' };
const A = { time: 100, price: 1 };
const B = { time: 200, price: 2 };

/** y = 1000 - price * 100; only bar time 100 is on the time scale (x = 40). */
function attachPrimitive(timeX: number | null = 40) {
  const priceToCoordinate = jest.fn((price: number) => 1000 - price * 100);
  const timeToCoordinate = jest.fn((time: number) => (time === A.time ? timeX : null));
  const requestUpdate = jest.fn();
  const param = {
    chart: { timeScale: () => ({ timeToCoordinate }) },
    series: { priceToCoordinate },
    requestUpdate,
  } as unknown as SeriesAttachedParameter<Time>;
  const primitive = new FibRetracementPrimitive();
  primitive.setColors(COLORS);
  primitive.setPrecision(2);
  primitive.attached(param);
  return { primitive, priceToCoordinate, timeToCoordinate, requestUpdate };
}

/** A canvas context that records each filled rectangle and text with its fill colour. */
function recordingTarget(width = 800, ratio = 2) {
  const rects: { x: number; y: number; w: number; h: number; color: string }[] = [];
  const texts: { text: string; x: number; y: number; color: string }[] = [];
  const context = {
    fillStyle: '',
    font: '',
    textAlign: '',
    textBaseline: '',
    save: jest.fn(),
    restore: jest.fn(),
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h, color: this.fillStyle });
    },
    fillText(text: string, x: number, y: number) {
      texts.push({ text, x, y, color: this.fillStyle });
    },
  };
  const scope = {
    context,
    bitmapSize: { width, height: 600 },
    mediaSize: { width: width / ratio, height: 600 / ratio },
    horizontalPixelRatio: ratio,
    verticalPixelRatio: ratio,
  };
  const target = { useBitmapCoordinateSpace: (draw: (s: typeof scope) => void) => draw(scope) };
  return { target, rects, texts, context };
}

function draw(primitive: FibRetracementPrimitive, width = 800) {
  primitive.updateAllViews();
  const recorder = recordingTarget(width);
  const [paneView] = primitive.paneViews();
  paneView.renderer()?.draw(recorder.target as never);
  return { drawsAnything: paneView.renderer() !== null, ...recorder };
}

describe('fibLevelCoordinates', () => {
  it('maps every Fib ratio to a y coordinate through the price converter', () => {
    const toY = jest.fn((price: number) => 1000 - price * 100);
    const lines = fibLevelCoordinates(A, B, 2, toY);
    const expected = fibLevels(A.price, B.price, 2);

    expect(lines.map((l) => l.ratio)).toEqual([...FIB_RATIOS]);
    expect(toY).toHaveBeenCalledTimes(FIB_RATIOS.length);
    expected.forEach((level, i) => {
      expect(toY).toHaveBeenCalledWith(level.price);
      expect(lines[i].y).toBeCloseTo(1000 - level.price * 100);
      expect(lines[i].label).toBe(level.label);
    });
  });

  it('drops levels whose price has no coordinate', () => {
    const lines = fibLevelCoordinates(A, B, 2, (price) => (price > 1.9 ? null : price));
    expect(lines.map((l) => l.ratio)).toEqual([0.236, 0.382, 0.5, 0.618, 0.786, 1]);
  });
});

describe('FibRetracementPrimitive', () => {
  it('draws nothing without both anchors', () => {
    const { primitive, priceToCoordinate } = attachPrimitive();
    expect(draw(primitive).drawsAnything).toBe(false);
    primitive.setAnchors(A, null);
    expect(draw(primitive).drawsAnything).toBe(false);
    expect(priceToCoordinate).not.toHaveBeenCalled();
  });

  it('computes each level y via series.priceToCoordinate', () => {
    const { primitive, priceToCoordinate } = attachPrimitive();
    primitive.setAnchors(A, B);
    draw(primitive);
    fibLevels(A.price, B.price, 2).forEach((level) => {
      expect(priceToCoordinate).toHaveBeenCalledWith(level.price);
    });
  });

  it("draws a line per level from A's time to the right edge, in bitmap pixels", () => {
    const { primitive } = attachPrimitive();
    primitive.setAnchors(A, B);
    const { rects } = draw(primitive);
    const levels = fibLevels(A.price, B.price, 2);

    expect(rects).toHaveLength(levels.length);
    rects.forEach((rect, i) => {
      expect(rect.x).toBe(80); // A at x = 40 media px, pixel ratio 2
      expect(rect.x + rect.w).toBe(800);
      expect(rect.y).toBe(Math.round((1000 - levels[i].price * 100) * 2) - 1);
      expect(rect.h).toBe(2);
    });
  });

  it('colours 0.618 with the highlight and every other level neutral', () => {
    const { primitive } = attachPrimitive();
    primitive.setAnchors(A, B);
    const { rects, texts } = draw(primitive);
    const ratios = [...FIB_RATIOS];

    rects.forEach((rect, i) => {
      expect(rect.color).toBe(ratios[i] === 0.618 ? COLORS.highlight : COLORS.line);
    });
    texts.forEach((text, i) => {
      expect(text.color).toBe(ratios[i] === 0.618 ? COLORS.highlight : COLORS.line);
    });
  });

  it('writes right-aligned labels near the right edge in the given font', () => {
    const { primitive } = attachPrimitive();
    primitive.setAnchors(A, B);
    const { texts, context } = draw(primitive);

    expect(texts.map((t) => t.text)).toEqual(fibLevels(A.price, B.price, 2).map((l) => l.label));
    texts.forEach((t) => expect(t.x).toBeLessThan(800));
    expect(context.textAlign).toBe('right');
    expect(context.font).toContain('Inter');
  });

  it("starts at the left edge when A's bar is scrolled off to the left", () => {
    const { primitive } = attachPrimitive(-120);
    primitive.setAnchors(A, B);
    draw(primitive).rects.forEach((rect) => expect(rect.x).toBe(0));
  });

  it("draws nothing when A's bar is right of the view", () => {
    const { primitive } = attachPrimitive(500);
    primitive.setAnchors(A, B);
    const { rects, texts } = draw(primitive);
    expect(rects).toHaveLength(0);
    expect(texts).toHaveLength(0);
  });

  it('uses the new precision in its labels', () => {
    const { primitive } = attachPrimitive();
    primitive.setPrecision(4);
    primitive.setAnchors(A, B);
    expect(draw(primitive).texts[0].text).toBe('0% 2.0000');
  });

  it('requests a redraw on every change once attached', () => {
    const { primitive, requestUpdate } = attachPrimitive();
    requestUpdate.mockClear();
    primitive.setAnchors(A, B);
    primitive.setColors(COLORS);
    primitive.setPrecision(3);
    expect(requestUpdate).toHaveBeenCalledTimes(3);
  });

  it('stops drawing and requesting updates once detached', () => {
    const { primitive, requestUpdate } = attachPrimitive();
    primitive.setAnchors(A, B);
    primitive.detached();
    requestUpdate.mockClear();
    primitive.setAnchors(B, A);
    expect(requestUpdate).not.toHaveBeenCalled();
    expect(draw(primitive).drawsAnything).toBe(false);
  });
});

describe('getFibColors', () => {
  it('uses text.secondary for lines and primary.main for the 0.618 highlight', () => {
    const theme = createTheme({ palette: { primary: { main: '#7c3aed' } } });
    const colors = getFibColors(theme);
    expect(colors.line).toBe(theme.palette.text.secondary);
    expect(colors.highlight).toBe('#7c3aed');
    expect(colors.fontFamily).toBe(String(theme.typography.fontFamily));
  });
});
