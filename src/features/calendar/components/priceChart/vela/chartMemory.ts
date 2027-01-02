/**
 * Keeps a chart's preferences and drawings in the user's account (chart_states; what goes
 * where: chartMemoryDoc).
 *
 * Restore: the preferences and the opening symbol's drawings are read as the chart opens,
 * alongside its candles, and put back with `applyState` in place (market and framing
 * untouched; usually before the first candles land, under the loading skeleton). Save: every
 * workspace `state:changed` (Vela debounces edits by 500 ms) writes what differs from what is
 * saved, and the detach writes once more. A symbol switch saves the old symbol's drawings,
 * clears the chart and loads the new symbol's. A timeframe switch records the user's pick as
 * the preferred timeframe (`loadPreferredTimeframe`); the one a chart opens on never does,
 * since the dialog may have chosen it in place of the preference.
 *
 * Nothing is written for a row whose read failed (it would overwrite the saved state with
 * the defaults), nor an empty drawings row where none is saved (so opening a chart never
 * spends one of the capped day/trade rows). What was read or written is kept for the page
 * session, so reopening a chart restores at once; changes made on another device show
 * after a reload.
 */
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import {
  loadChartState,
  saveChartState,
  type ChartStateKey,
} from 'services/repositories/ChartStateRepository';
import { logger } from 'utils/logger';
import {
  chartSymbol,
  drawingsKey,
  drawingsOf,
  EMPTY_DRAWINGS,
  hasNoDrawings,
  legacyIndicatorKey,
  legacyPrefs,
  parseDrawings,
  parsePrefs,
  prefsOf,
  PREFS_KEY,
  scriptNamesOf,
  withSaved,
  type DrawingsScope,
} from './chartMemoryDoc';

/** Reads and writes saved rows (tests inject a fake). */
export interface ChartStateStore {
  load(key: ChartStateKey): Promise<unknown | null>;
  save(userId: string, key: ChartStateKey, state: unknown): Promise<void>;
}

const accountStore: ChartStateStore = { load: loadChartState, save: saveChartState };

export interface ChartMemoryOptions {
  userId: string;
  /** Which drawings this chart keeps. */
  scope: DrawingsScope;
  /** The symbol the chart opens on. */
  symbol: string;
  /** The timeframe the chart opens on (Vela notation). */
  timeframe: string;
  /** The app's own drawings (trade markers): never saved. */
  isAppDrawing(id: string): boolean;
  /** Called once with the Pine scripts the saved indicator list puts on the chart. */
  onScriptNames?(names: string[]): void;
  store?: ChartStateStore;
  /** Where the indicator list was kept before it moved to the account. */
  legacyStorage?: Storage;
}

/** Saved rows as JSON (null: none saved), per user and key, for the page session. */
const known = new Map<string, string | null>();

const cacheKey = (userId: string, { scope, key }: ChartStateKey) => `${userId}|${scope}|${key}`;

/** Forget the page session's saved rows (tests). */
export function forgetChartMemory(): void {
  known.clear();
}

/** The saved row: from the session if known, else read (and then known). Throws on failure. */
async function read(store: ChartStateStore, userId: string, key: ChartStateKey) {
  const k = cacheKey(userId, key);
  const cached = known.get(k);
  if (cached !== undefined) return cached === null ? null : (JSON.parse(cached) as unknown);
  const state = await store.load(key);
  known.set(k, state === null ? null : JSON.stringify(state));
  return state;
}

/** Write `state` under `key` unless it is what is saved (or an empty drawings row where none is). */
function write(store: ChartStateStore, userId: string, key: ChartStateKey, state: unknown): void {
  const k = cacheKey(userId, key);
  const json = JSON.stringify(state);
  const before = known.get(k);
  if (before === json || (before == null && key.scope !== 'prefs' && hasNoDrawings(state))) return;
  known.set(k, json);
  store.save(userId, key, state).catch((err: unknown) => {
    logger.warn('Chart memory: save failed', key, err);
    if (known.get(k) === json) known.set(k, before ?? null);
  });
}

/**
 * The preferred timeframe when the session already knows the preferences (read or written),
 * so a chart can open on it at once; undefined when they have not been read yet.
 */
export function knownPreferredTimeframe(userId: string): string | null | undefined {
  const cached = known.get(cacheKey(userId, PREFS_KEY));
  if (cached === undefined) return undefined;
  return cached === null ? null : parsePrefs(JSON.parse(cached))?.timeframe ?? null;
}

/**
 * The timeframe the user last picked (Vela notation); null when none is saved or the read
 * failed. Shares the session's saved rows, so the chart's own restore does not read again.
 */
export async function loadPreferredTimeframe(
  userId: string,
  store: ChartStateStore = accountStore,
): Promise<string | null> {
  try {
    return parsePrefs(await read(store, userId, PREFS_KEY))?.timeframe ?? null;
  } catch (err) {
    logger.warn('Chart memory: preferred timeframe not read', err);
    return null;
  }
}

/**
 * Restore the chart's saved preferences and drawings and keep them saved. Returns the detach
 * (saves once more, stops listening); call it before `ws.destroy()`.
 */
export function rememberChart(ws: VelaWorkspace, options: ChartMemoryOptions): () => void {
  const { userId, scope, isAppDrawing, store = accountStore } = options;
  const legacyStorage = options.legacyStorage ?? window.localStorage;
  const chart = ws.active.chart;
  let disposed = false;
  let prefsReady = false;
  let drawingsSymbol = chartSymbol(options.symbol);
  let drawingsReady = false;
  let shownTimeframe = options.timeframe;
  let preferredTimeframe: string | undefined;
  let picked = false;

  const save = () => {
    const state = ws.getState();
    if (prefsReady) {
      const prefs = prefsOf(state);
      write(store, userId, PREFS_KEY, preferredTimeframe ? { ...prefs, timeframe: preferredTimeframe } : prefs);
    }
    if (drawingsReady) {
      write(store, userId, drawingsKey(scope, drawingsSymbol), drawingsOf(state.charts[0], isAppDrawing));
    }
  };

  const restore = async () => {
    const [prefsRead, drawingsRead] = await Promise.allSettled([
      read(store, userId, PREFS_KEY),
      read(store, userId, drawingsKey(scope, drawingsSymbol)),
    ]);
    if (disposed) return;
    const saved = prefsRead.status === 'fulfilled' ? parsePrefs(prefsRead.value) : null;
    const legacy = prefsRead.status === 'fulfilled' && !saved
      ? legacyPrefs(userId, legacyStorage)
      : null;
    const prefs = saved ?? legacy;
    if (!picked) preferredTimeframe = saved?.timeframe;
    const drawings = drawingsRead.status === 'fulfilled' ? parseDrawings(drawingsRead.value) : null;
    if (prefs || drawings) ws.applyState(withSaved(ws.getState(), prefs, drawings));
    prefsReady = prefsRead.status === 'fulfilled';
    drawingsReady = drawingsRead.status === 'fulfilled';
    if (prefsRead.status === 'rejected') logger.warn('Chart memory: preferences not read', prefsRead.reason);
    if (drawingsRead.status === 'rejected') logger.warn('Chart memory: drawings not read', drawingsRead.reason);
    options.onScriptNames?.(scriptNamesOf(prefs));
    if (legacy) {
      save();
      legacyStorage.removeItem(legacyIndicatorKey(userId));
    }
  };

  // A symbol switch: the old symbol's drawings are saved while still on the chart, then the
  // new symbol's come in. Until they are read, nothing is saved under the new symbol.
  const switchDrawings = (symbol: string) => {
    const next = chartSymbol(symbol);
    if (next === drawingsSymbol) return;
    save();
    drawingsSymbol = next;
    drawingsReady = false;
    chart.drawings.fromJSON(EMPTY_DRAWINGS);
    read(store, userId, drawingsKey(scope, next)).then(
      (raw) => {
        if (disposed || drawingsSymbol !== next) return;
        chart.drawings.fromJSON(parseDrawings(raw) ?? EMPTY_DRAWINGS);
        drawingsReady = true;
      },
      (err: unknown) => logger.warn('Chart memory: drawings not read', err),
    );
  };

  const offState = ws.on('state:changed', save);
  const offLoad = chart.on('load:start', ({ symbol, timeframe, firstLoad }) => {
    if (firstLoad) return;
    switchDrawings(symbol);
    if (timeframe === shownTimeframe) return;
    shownTimeframe = timeframe;
    preferredTimeframe = timeframe;
    picked = true;
    save();
  });
  void restore();
  return () => {
    save();
    disposed = true;
    offState();
    offLoad();
  };
}
