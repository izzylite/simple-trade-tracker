/**
 * The chart's Pine Script engine, loaded on first use.
 *
 * `@luxalgo/vela-pinets` (PineTS, AGPL-3.0) is ~1 MB plus the PineTS runtime, so it is
 * imported only when a chart first prepares a Pine script; a chart without Pine never
 * downloads it. Scripts then run in the package's Web Worker (`PineWorkerEngine`), so a
 * heavy indicator does not freeze the chart.
 *
 * Vela calls only `prepare` and `execute` on a scripting engine, and always `prepare`
 * first (it executes a prepared script; @luxalgo/vela 0.11.1), so the real engine exists
 * by the time `execute` runs.
 *
 * The real engine comes from the warm-worker pool (pineWorkerPool) and goes back to it when
 * the chart closes, so the next chart's scripts skip the download and the worker's boot.
 *
 * Every script must declare `//@version=5` or later. PineTS runs a source WITHOUT that
 * marker as raw JavaScript (vela-pinets does not expose PineTS's `pineOnly`), so a markerless
 * script is refused here, before the engine even loads: whatever reaches the worker is Pine.
 */
import type {
  EngineCapabilities,
  ExecutionHandlers,
  ExecutionRequest,
  ExecutionSession,
  PreparedScript,
  ScriptingEngine,
} from '@luxalgo/vela';
import { acquirePineWorker, releasePineWorker } from './pineWorkerPool';

/** What this wrapper needs of the real engine. */
export interface PineWorker extends ScriptingEngine {
  terminate(): void;
}

/** Loads the real engine (tests inject a fake). */
export type PineEngineLoader = () => Promise<PineWorker>;

export const loadPineWorker: PineEngineLoader = async () => {
  const { PineWorkerEngine } = await import('@luxalgo/vela-pinets');
  return new PineWorkerEngine();
};

/**
 * The capabilities `PineWorkerEngine` declares (vela-pinets 0.3.10). Vela reads them before
 * the engine is loaded, so they are copied here; keep them in step on upgrade.
 */
export const PINE_CAPABILITIES: EngineCapabilities = {
  streaming: true,
  visibleRange: true,
  inputs: true,
  props: true,
};

/** PineTS's own version detector (pinets 0.13.2). */
const VERSION_MARKER = /^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im;
const MIN_VERSION = 5;

/** Throw unless `source` declares Pine v5+ (see the header: markerless means JavaScript). */
export function assertPineSource(source: string): void {
  const version = Number(VERSION_MARKER.exec(source)?.[1]);
  if (!version) throw new Error('Add //@version=5 or //@version=6 as the first line.');
  if (version < MIN_VERSION) {
    throw new Error(`Pine Script v${version} is not supported. Use v5 or v6.`);
  }
}

export class LazyPineEngine implements ScriptingEngine {
  readonly language = 'pine';
  readonly capabilities = PINE_CAPABILITIES;
  private engine: PineWorker | null = null;
  private loading: Promise<PineWorker> | null = null;
  private terminated = false;

  constructor(private readonly load: PineEngineLoader = loadPineWorker) {}

  async prepare(source: string, instanceId: string): Promise<PreparedScript> {
    assertPineSource(source);
    const engine = await this.real();
    return engine.prepare(source, instanceId);
  }

  execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
    if (!this.engine) throw new Error('Pine engine: execute before prepare');
    return this.engine.execute(req, handlers);
  }

  /**
   * The chart closed (Vela has stopped its scripts): hand the worker back to the pool, now
   * or once it finishes loading. A later run takes a worker again.
   */
  terminate(): void {
    this.terminated = true;
    this.handBack();
  }

  private handBack(): void {
    const { engine } = this;
    if (!engine) return;
    this.engine = null;
    this.loading = null;
    releasePineWorker(engine);
  }

  private real(): Promise<PineWorker> {
    this.terminated = false;
    this.loading ??= acquirePineWorker(this.load).then(
      (engine) => {
        this.engine = engine;
        // The chart closed while the engine was loading: hand it straight back.
        if (this.terminated) this.handBack();
        return engine;
      },
      (err: unknown) => {
        this.loading = null; // a failed download (offline) retries on the next script
        throw err;
      },
    );
    return this.loading;
  }
}
