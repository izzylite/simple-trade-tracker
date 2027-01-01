/**
 * The chart's indicators, remembered per account in this browser: whatever was on the chart
 * when it closed comes back the next time a chart opens (any symbol). Only the indicator
 * list is kept — drawings, settings and comparisons are still discarded (the workspace runs
 * with `persist` off).
 *
 * The list is Vela's own indicator ledger: built-in indicators by type and Pine scripts by
 * name, each with its changed inputs and hidden flag. A script deleted from the library
 * since simply never comes back (Vela holds names it cannot resolve).
 *
 * Storage is best-effort: an unreadable store restores nothing, a failed write is dropped.
 */
import type { VelaWorkspace } from '@luxalgo/vela/workspace';

type Ledger = NonNullable<ReturnType<VelaWorkspace['active']['dehydrate']>['indicators']>;
type ManifestEntry = Ledger['manifest'][number];
type NativeEntry = Ledger['natives'][number];

const STORAGE_PREFIX = 'journotrades:chart-indicators:v1';
/** Comparisons are other symbols, not indicators: they stay with the chart they were added on. */
const COMPARE_TYPE = 'compare';

/** The localStorage key holding `userId`'s indicators. */
export const indicatorStorageKey = (userId: string) => `${STORAGE_PREFIX}:${userId}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Optional `inputs`/`props` maps and `hidden` flag, as Vela writes them. */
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

const nativeType = (entry: NativeEntry) => (typeof entry === 'string' ? entry : entry.type);

/** The stored ledger, minus anything malformed; null when there is nothing usable. */
export function parseLedger(raw: string | null): Ledger | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.manifest) || !Array.isArray(parsed.natives)) {
      return null;
    }
    const manifest = parsed.manifest.filter((e) => isEntry(e, 'name')) as ManifestEntry[];
    const natives = (parsed.natives.filter((e) => isEntry(e, 'type')) as NativeEntry[])
      .filter((e) => nativeType(e) !== COMPARE_TYPE);
    return { manifest, natives };
  } catch {
    return null;
  }
}

function read(key: string, storage: Storage): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function save(ws: VelaWorkspace, key: string, storage: Storage): void {
  const ledger = ws.active.dehydrate().indicators;
  if (!ledger) return;
  const kept = { ...ledger, natives: ledger.natives.filter((e) => nativeType(e) !== COMPARE_TYPE) };
  try {
    storage.setItem(key, JSON.stringify(kept));
  } catch {
    // Quota or private mode: the indicators just are not remembered.
  }
}

/** The names of `userId`'s remembered manifest indicators (their Pine scripts), in order. */
export function rememberedScriptNames(
  userId: string,
  storage: Storage = window.localStorage,
): string[] {
  const saved = parseLedger(read(indicatorStorageKey(userId), storage));
  return (saved?.manifest ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.name));
}

/**
 * Put `userId`'s remembered indicators on the workspace's chart and keep the memory up to
 * date as they change. The returned detach saves one last time (a change made just before
 * closing lands inside Vela's save debounce) and stops listening; call it before `destroy`.
 */
export function rememberIndicators(
  ws: VelaWorkspace,
  userId: string,
  storage: Storage = window.localStorage,
): () => void {
  const key = indicatorStorageKey(userId);
  const saved = parseLedger(read(key, storage));
  if (saved) {
    try {
      ws.active.rehydrate({ indicators: saved });
    } catch {
      // An entry this Vela no longer knows: the chart opens without them instead of failing.
    }
  }
  const off = ws.on('state:changed', () => save(ws, key, storage));
  return () => {
    off();
    save(ws, key, storage);
  };
}
