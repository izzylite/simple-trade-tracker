/**
 * Pine Script for one workspace: the engine factory and indicator manifest its options
 * take, and the teardown that stops the engines' workers when the chart closes (Vela never
 * terminates a scripting engine itself).
 */
import type { ScriptingEngine } from '@luxalgo/vela';
import type { IndicatorManifestEntry } from '@luxalgo/vela/widget';
import { LazyPineEngine } from './lazyPineEngine';
import { loadPineScripts } from './pineLibrary';

/** The Indicators-picker group the saved scripts are listed under. */
export const PINE_CATEGORY = 'My Pine scripts';

export interface PineSession {
  /** `engines` workspace option: one lazily loaded Pine engine per chart. */
  engines: Record<string, () => ScriptingEngine>;
  /** `indicators` workspace option: the saved scripts, picker-only (never auto-added). */
  indicators: () => Promise<IndicatorManifestEntry[]>;
  /** Stop every engine this workspace created. */
  terminate: () => void;
}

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
  };
}
