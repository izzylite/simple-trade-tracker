/**
 * What the chart remembers, cut out of (and put back into) Vela's workspace state document.
 * Pure: no Vela runtime, no I/O.
 *
 *  - Preferences, one set per account (`prefs`): the workspace's shared drawing-tool
 *    settings, favorite tools and timeframes and timezone, and the chart's own look
 *    (renderer config: background, colors, grid, scales), candle style, legend and watermark
 *    toggles, and indicator list; and the last timeframe the user picked (`timeframe`) and
 *    zoom (`visibleBars`, candles across the chart), which the chart dialog opens on when they
 *    serve. Never the symbol: a chart opens on its own.
 *  - Drawings, per symbol and per chart kind (`drawingsKey`): the main chart's by symbol, a
 *    day chart's by day and symbol, a trade chart's by trade and symbol. The app's own trade
 *    markers are left out (they are drawn afresh each time).
 */
import type { ChartState, WorkspaceState } from '@luxalgo/vela/workspace';
import type { ChartStateKey } from 'services/repositories/ChartStateRepository';

/** Which drawings a chart keeps: the main chart's, a day's, or a trade's (each per symbol). */
export type DrawingsScope =
  | { kind: 'symbol' }
  | { kind: 'day'; day: string }
  | { kind: 'trade'; tradeId: string };

const WORKSPACE_PREF_FIELDS = ['timezone', 'favorites', 'timeframeFavorites', 'drawingTools'] as const;
const CHART_PREF_FIELDS = [
  'priceStyle',
  'watermark',
  'replayWatermark',
  'indicatorTitles',
  'indicatorValues',
  'statuslineParts',
  'rendererConfig',
  'indicators',
] as const;

type WorkspacePrefs = Partial<Pick<WorkspaceState, (typeof WORKSPACE_PREF_FIELDS)[number]>>;
type ChartPrefs = Partial<Pick<ChartState, (typeof CHART_PREF_FIELDS)[number]>>;
type Indicators = NonNullable<ChartState['indicators']>;
type NativeEntry = Indicators['natives'][number];

/** The saved preferences. */
export interface SavedPrefs {
  workspace: WorkspacePrefs;
  chart: ChartPrefs;
  /** The last timeframe the user picked (Vela notation), if any. */
  timeframe?: string;
  /** The last zoom the user set: candles across the chart, if any. */
  visibleBars?: number;
}

/** The zooms a chart opens on (candles across): wider or narrower ones are clamped. */
export const MIN_VISIBLE_BARS = 20;
export const MAX_VISIBLE_BARS = 1500;

/** What the chart dialog opens on from the preferences. */
export interface ViewPrefs {
  timeframe: string | null;
  visibleBars: number | null;
}

export const NO_VIEW_PREFS: ViewPrefs = { timeframe: null, visibleBars: null };

/** The timeframe and zoom a chart opens on from `prefs` (zoom clamped). */
export function viewPrefsOf(prefs: SavedPrefs | null): ViewPrefs {
  const bars = prefs?.visibleBars;
  return {
    timeframe: prefs?.timeframe ?? null,
    visibleBars: bars === undefined ? null : Math.min(Math.max(Math.round(bars), MIN_VISIBLE_BARS), MAX_VISIBLE_BARS),
  };
}

/** A drawings document (Vela's `drawings.toJSON()`): only `drawings` is read here. */
interface DrawingsDoc {
  drawings: Array<{ id?: unknown }>;
  [field: string]: unknown;
}

/** The row holding the account's preferences. */
export const PREFS_KEY: ChartStateKey = { scope: 'prefs', key: '' };

/** A chart with no drawings. */
export const EMPTY_DRAWINGS = { version: 1, drawings: [] };

/** Comparisons are other symbols, not indicators: they stay with the chart they were added on. */
const COMPARE_TYPE = 'compare';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nativeType = (entry: NativeEntry) => (typeof entry === 'string' ? entry : entry.type);

/** A market's bare, upper-case ticker (`journotrades:eurusd` → `EURUSD`). */
export function chartSymbol(symbol: string): string {
  return symbol.slice(symbol.lastIndexOf(':') + 1).trim().toUpperCase();
}

/** The row holding `scope`'s drawings on `symbol`. */
export function drawingsKey(scope: DrawingsScope, symbol: string): ChartStateKey {
  const ticker = chartSymbol(symbol);
  if (scope.kind === 'day') return { scope: 'day', key: `${scope.day}|${ticker}` };
  if (scope.kind === 'trade') return { scope: 'trade', key: `${scope.tradeId}|${ticker}` };
  return { scope: 'symbol', key: ticker };
}

function pick<T extends object, K extends keyof T>(from: T, fields: readonly K[]): Partial<T> {
  const out: Partial<T> = {};
  for (const field of fields) if (from[field] !== undefined) out[field] = from[field];
  return out;
}

const withoutCompares = (indicators: Indicators): Indicators => ({
  ...indicators,
  natives: indicators.natives.filter((e) => nativeType(e) !== COMPARE_TYPE),
});

/** The preferences in `state` (its first, and in the app only, chart's). */
export function prefsOf(state: WorkspaceState): SavedPrefs {
  const chart = pick(state.charts[0] ?? ({} as ChartState), CHART_PREF_FIELDS);
  if (chart.indicators) chart.indicators = withoutCompares(chart.indicators);
  return { workspace: pick(state, WORKSPACE_PREF_FIELDS), chart };
}

/** Saved preferences read back; null for anything that is not one (Vela checks the rest). */
export function parsePrefs(raw: unknown): SavedPrefs | null {
  if (!isRecord(raw) || !isRecord(raw.workspace) || !isRecord(raw.chart)) return null;
  const prefs: SavedPrefs = { workspace: raw.workspace as WorkspacePrefs, chart: raw.chart as ChartPrefs };
  if (typeof raw.timeframe === 'string') prefs.timeframe = raw.timeframe;
  if (typeof raw.visibleBars === 'number' && Number.isFinite(raw.visibleBars) && raw.visibleBars > 0) {
    prefs.visibleBars = raw.visibleBars;
  }
  return prefs;
}

const isDrawingsDoc = (v: unknown): v is DrawingsDoc => isRecord(v) && Array.isArray(v.drawings);

/** The user's drawings in `chart`: its drawings document minus the app's (`isAppDrawing`). */
export function drawingsOf(chart: ChartState | undefined, isAppDrawing: (id: string) => boolean) {
  const doc = chart?.drawings;
  if (!isDrawingsDoc(doc)) return EMPTY_DRAWINGS;
  const drawings = doc.drawings.filter((d) => typeof d.id !== 'string' || !isAppDrawing(d.id));
  return { ...doc, drawings };
}

/** True for a drawings document with no drawings (nothing worth a saved row). */
export const hasNoDrawings = (doc: unknown): boolean => isDrawingsDoc(doc) && doc.drawings.length === 0;

/** Saved drawings read back; null for anything that is not a drawings document. */
export const parseDrawings = (raw: unknown): DrawingsDoc | null => (isDrawingsDoc(raw) ? raw : null);

/**
 * `current` with the saved preferences and drawings put in: its layout and market stay, so
 * `applyState` restores in place (the chart and its framing survive).
 */
export function withSaved(
  current: WorkspaceState,
  prefs: SavedPrefs | null,
  drawings: DrawingsDoc | null,
): WorkspaceState {
  const [chart, ...rest] = current.charts;
  if (!chart) return current;
  const restored: ChartState = {
    ...chart,
    ...(prefs?.chart ?? {}),
    ...(drawings ? { drawings } : {}),
  };
  return { ...current, ...(prefs?.workspace ?? {}), charts: [restored, ...rest] };
}

/** The Pine scripts (indicator-list names) the preferences put on a chart. */
export function scriptNamesOf(prefs: SavedPrefs | null): string[] {
  const manifest = prefs?.chart.indicators?.manifest ?? [];
  return manifest.map((entry) => (typeof entry === 'string' ? entry : entry.name));
}

// --- The indicator list kept in this browser before it moved to the account. ---

const LEGACY_PREFIX = 'journotrades:chart-indicators:v1';

/** The localStorage key that held `userId`'s indicator list. */
export const legacyIndicatorKey = (userId: string) => `${LEGACY_PREFIX}:${userId}`;

function hasValidExtras(entry: Record<string, unknown>): boolean {
  return (
    (entry.inputs === undefined || isRecord(entry.inputs)) &&
    (entry.props === undefined || isRecord(entry.props)) &&
    (entry.hidden === undefined || typeof entry.hidden === 'boolean')
  );
}

function isEntry(v: unknown, key: 'name' | 'type'): boolean {
  if (typeof v === 'string') return v.length > 0;
  return isRecord(v) && typeof v[key] === 'string' && hasValidExtras(v);
}

/** A stored indicator list, minus anything malformed; null when there is nothing usable. */
export function parseLedger(raw: string | null): Indicators | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.manifest) || !Array.isArray(parsed.natives)) {
      return null;
    }
    const manifest = parsed.manifest.filter((e) => isEntry(e, 'name')) as Indicators['manifest'];
    const natives = parsed.natives.filter((e) => isEntry(e, 'type')) as NativeEntry[];
    return withoutCompares({ manifest, natives });
  } catch {
    return null;
  }
}

/** Preferences made of the indicator list this browser kept for `userId`, if any. */
export function legacyPrefs(userId: string, storage: Storage): SavedPrefs | null {
  let raw: string | null = null;
  try {
    raw = storage.getItem(legacyIndicatorKey(userId));
  } catch {
    return null;
  }
  const indicators = parseLedger(raw);
  return indicators ? { workspace: {}, chart: { indicators } } : null;
}
