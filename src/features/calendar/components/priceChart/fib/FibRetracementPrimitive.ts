/**
 * A hand-drawn Fibonacci retracement as a lightweight-charts series primitive (the
 * plugin pattern of TradingView's `plugin-examples/trend-line`).
 *
 * Each level is a horizontal line from anchor A's bar to the right edge of the pane,
 * labelled at the right ("61.8% 1.08345"). Lines are neutral `text.secondary`; only 0.618
 * takes the violet highlight, since green/red are reserved for win/loss. Nothing is
 * persisted: the anchors live here until the caller replaces or clears them.
 */
import type { Theme } from '@mui/material/styles';
import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  Time,
} from 'lightweight-charts';
import { fibLevels } from '../../../utils/fibonacci';

export interface FibAnchor {
  /** Unix seconds of the bar the point sits on. */
  time: number;
  price: number;
}

/** Resolved colour strings: canvas cannot read CSS variables. */
export interface FibColors {
  line: string;
  /** The 0.618 level. */
  highlight: string;
  fontFamily: string;
}

export function getFibColors(theme: Theme): FibColors {
  return {
    line: theme.palette.text.secondary,
    highlight: theme.palette.primary.main,
    fontFamily: String(theme.typography.fontFamily),
  };
}

/** The level the eye goes to first; drawn in the highlight colour. */
const GOLDEN_RATIO_LEVEL = 0.618;
/** Label metrics in CSS pixels; scaled by the pixel ratio when drawn. */
const LABEL_FONT_PX = 11;
const LABEL_RIGHT_INSET_PX = 6;
const LABEL_GAP_PX = 3;

export interface FibLineCoordinate {
  ratio: number;
  /** Media (CSS) pixels from the top of the pane. */
  y: number;
  label: string;
}

/** Every Fib level that has a y coordinate, ratio 0 (at B) first. */
export function fibLevelCoordinates(
  a: FibAnchor,
  b: FibAnchor,
  precision: number,
  priceToY: (price: number) => number | null
): FibLineCoordinate[] {
  return fibLevels(a.price, b.price, precision).flatMap((level) => {
    const y = priceToY(level.price);
    return y === null ? [] : [{ ratio: level.ratio, y, label: level.label }];
  });
}

/** What one frame draws: lines start at `startX` (media px, may be off-pane). */
interface FibFrame {
  startX: number;
  lines: FibLineCoordinate[];
  colors: FibColors;
}

type RenderTarget = Parameters<IPrimitivePaneRenderer['draw']>[0];
type BitmapScope = Parameters<Parameters<RenderTarget['useBitmapCoordinateSpace']>[0]>[0];

class FibPaneRenderer implements IPrimitivePaneRenderer {
  constructor(private readonly frame: FibFrame) {}

  draw(target: RenderTarget): void {
    target.useBitmapCoordinateSpace((scope) => this.drawLines(scope));
  }

  private drawLines(scope: BitmapScope): void {
    const { context: ctx, bitmapSize, horizontalPixelRatio: hpr, verticalPixelRatio: vpr } = scope;
    const startX = Math.max(0, Math.round(this.frame.startX * hpr));
    if (startX >= bitmapSize.width) return;
    const lineWidth = Math.max(1, Math.floor(vpr));
    const labelX = bitmapSize.width - LABEL_RIGHT_INSET_PX * hpr;
    const { colors } = this.frame;
    ctx.save();
    ctx.font = `${Math.round(LABEL_FONT_PX * vpr)}px ${colors.fontFamily}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    for (const line of this.frame.lines) {
      const y = Math.round(line.y * vpr);
      ctx.fillStyle = line.ratio === GOLDEN_RATIO_LEVEL ? colors.highlight : colors.line;
      ctx.fillRect(startX, y - Math.floor(lineWidth / 2), bitmapSize.width - startX, lineWidth);
      ctx.fillText(line.label, labelX, y - LABEL_GAP_PX * vpr);
    }
    ctx.restore();
  }
}

class FibPaneView implements IPrimitivePaneView {
  private frame: FibFrame | null = null;

  constructor(private readonly source: FibRetracementPrimitive) {}

  update(): void {
    this.frame = this.source.currentFrame();
  }

  renderer(): IPrimitivePaneRenderer | null {
    return this.frame ? new FibPaneRenderer(this.frame) : null;
  }
}

export class FibRetracementPrimitive implements ISeriesPrimitive<Time> {
  private host: SeriesAttachedParameter<Time> | null = null;
  private a: FibAnchor | null = null;
  private b: FibAnchor | null = null;
  private colors: FibColors = { line: '#888', highlight: '#888', fontFamily: 'sans-serif' };
  private precision = 2;
  private readonly views: readonly FibPaneView[] = [new FibPaneView(this)];

  attached(param: SeriesAttachedParameter<Time>): void {
    this.host = param;
  }

  detached(): void {
    this.host = null;
  }

  /** Both anchors draw the Fib; either one null hides it. */
  setAnchors(a: FibAnchor | null, b: FibAnchor | null): void {
    this.a = a;
    this.b = b;
    this.host?.requestUpdate();
  }

  setColors(colors: FibColors): void {
    this.colors = colors;
    this.host?.requestUpdate();
  }

  setPrecision(precision: number): void {
    this.precision = precision;
    this.host?.requestUpdate();
  }

  updateAllViews(): void {
    this.views.forEach((view) => view.update());
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  /**
   * The frame to draw, or null when detached or missing an anchor. A's bar off the time
   * scale (not expected: the caller clears the Fib when the candles are replaced) counts
   * as the left edge so the levels stay visible.
   */
  currentFrame(): FibFrame | null {
    const { host, a, b } = this;
    if (!host || !a || !b) return null;
    const startX = host.chart.timeScale().timeToCoordinate(a.time as Time) ?? 0;
    const lines = fibLevelCoordinates(a, b, this.precision, (price) =>
      host.series.priceToCoordinate(price)
    );
    return { startX, lines, colors: this.colors };
  }
}
