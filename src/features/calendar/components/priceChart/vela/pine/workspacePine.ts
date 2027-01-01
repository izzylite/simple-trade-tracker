/**
 * Pine Script for one workspace: the engine factory and indicator manifest its options
 * take, the teardown that hands the engines' workers back when the chart closes (Vela never
 * terminates a scripting engine itself), and the prewarm that boots a worker ahead of need.
 */
import type { ScriptingEngine } from '@luxalgo/vela';
import type { IndicatorManifestEntry } from '@luxalgo/vela/widget';
import { assertPineSource, LazyPineEngine, loadPineWorker } from './lazyPineEngine';
import { loadPineScripts } from './pineLibrary';
import { prewarmPineWorker } from './pineWorkerPool';

/** The Indicators-picker group the saved scripts are listed under. */
export const PINE_CATEGORY = 'My Pine scripts';

export interface PineSession {
  /** `engines` workspace option: one lazily loaded Pine engine per chart. */
  engines: Record<string, () => ScriptingEngine>;
  /** `indicators` workspace option: the saved scripts, picker-only (never auto-added). */
  indicators: () => Promise<IndicatorManifestEntry[]>;
  /** Hand back every engine this workspace created (the chart closed). */
  terminate: () => void;
  /**
   * Boot the Pine worker ahead of need, when Pine is likely: `always` (the Pine panel
   * opened), or else only for someone with saved scripts (a chart opened).
   */
  prewarm: (always?: boolean) => void;
  /**
   * The chart is about to restore the saved scripts named `names`: boot the worker now, while
   * the candles load, and compile those scripts on it, so they run as soon as the candles are
   * in. Once done, the chart's own later `prewarm()` is skipped: its worker is this one.
   */
  precompile: (names: readonly string[]) => void;
}

/** The sources of `userId`'s saved scripts listed by `names` (as pineManifest names them). */
function scriptSources(userId: string, names: readonly string[]): string[] {
  const wanted = new Set(names);
  return pineManifest(userId)
    .filter((entry) => wanted.has(entry.name) && isPine(entry.script))
    .map((entry) => entry.script as string);
}

const isPine = (source: unknown): source is string => {
  if (typeof source !== 'string') return false;
  try {
    assertPineSource(source);
    return true;
  } catch {
    return false;
  }
};

/** The manifest Vela resolves once per workspace. Rows go by name: repeats get a suffix. */
export function pineManifest(userId: string): IndicatorManifestEntry[] {
  const seen = new Map<string, number>();
  return loadPineScripts(userId).map((script) => {
    const count = (seen.get(script.name) ?? 0) + 1;
    seen.set(script.name, count);
    return {
      name: count === 1 ? script.name : `${script.name} (${count})`,
      script: script.source,
      language: 'pine',
      enabled: false,
      category: PINE_CATEGORY,
    };
  });
}

/** Pine for one workspace, listing `userId`'s saved scripts. */
export function createPineSession(userId: string): PineSession {
  const created: LazyPineEngine[] = [];
  let precompiled = false;
  return {
    engines: {
      pine: () => {
        const engine = new LazyPineEngine();
        created.push(engine);
        return engine;
      },
    },
    indicators: async () => pineManifest(userId),
    terminate: () => created.forEach((engine) => engine.terminate()),
    prewarm: (always = false) => {
      if (!always && precompiled) return;
      if (always || loadPineScripts(userId).length > 0) prewarmPineWorker(loadPineWorker);
    },
    precompile: (names) => {
      const sources = scriptSources(userId, names);
      if (sources.length === 0) return;
      precompiled = true;
      prewarmPineWorker(loadPineWorker, sources);
    },
  };
}
