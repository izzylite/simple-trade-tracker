/**
 * One warm Pine worker kept between charts, so a script does not wait for the engine.
 *
 * Starting Pine costs the engine download (~1.9 MB, then cached), a Web Worker parsing the
 * ~1 MB inlined PineTS runtime, and PineTS's first transpile. Paid on every chart dialog,
 * that is the wait before an indicator shows. Instead:
 *  - a chart that closes hands its worker back (`releasePineWorker`) rather than ending it;
 *    the next chart takes it (`acquirePineWorker`) already booted
 *  - `prewarmPineWorker` boots one ahead of need (a chart opens for someone with saved
 *    scripts, or the Pine panel opens), so even the first script finds it ready. Given the
 *    scripts a chart is about to restore, it also prepares them, which compiles them into
 *    the worker's cache (tools/patch-vela-pinets.js), so a chart that boots the worker while
 *    its candles load runs them without compiling after the candles arrive
 *  - a worker nobody takes for IDLE_MS is ended, so an idle tab holds no worker
 *
 * Reuse is safe: a destroyed Vela chart stops every script session it ran, and a worker
 * keeps no per-chart state between sessions. At most one worker is kept: a second one
 * handed back while one waits is ended.
 */

/** What the pool needs of a Pine engine. */
export interface PooledPineWorker {
  prepare(source: string, instanceId: string): Promise<unknown>;
  terminate(): void;
}

/** How long a warm worker waits for a chart before it is ended. */
export const IDLE_MS = 10 * 60_000;

/** A trivial script: preparing it spawns the worker and runs PineTS's first transpile. */
export const WARMUP_SOURCE = '//@version=6\nindicator("warm-up")\nplot(close)';
const WARMUP_ID = 'journotrades-warm-up';
const PRECOMPILE_ID = 'journotrades-precompile';

let parked: Promise<PooledPineWorker> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = null;
}

const endWhenReady = (worker: Promise<PooledPineWorker>) =>
  void worker.then((w) => w.terminate(), () => undefined);

/** Keep `worker` warm until a chart takes it or IDLE_MS passes. */
function park(worker: Promise<PooledPineWorker>): void {
  parked = worker;
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    if (parked === worker) parked = null;
    idleTimer = null;
    endWhenReady(worker);
  }, IDLE_MS);
}

/** The warm worker if there is one (still booting is fine), else a freshly loaded one. */
export function acquirePineWorker<W extends PooledPineWorker>(load: () => Promise<W>): Promise<W> {
  const warm = parked as Promise<W> | null;
  parked = null;
  clearIdleTimer();
  // A warm-up that failed (offline) falls back to loading afresh.
  return warm ? warm.catch(load) : load();
}

/** A chart is done with `worker`: keep it warm for the next one, or end it. */
export function releasePineWorker(worker: PooledPineWorker): void {
  if (parked) {
    worker.terminate();
    return;
  }
  park(Promise.resolve(worker));
}

/** Prepare each of `sources` on `worker`, one after another; a script that fails is skipped. */
async function precompile(worker: PooledPineWorker, sources: readonly string[]): Promise<void> {
  for (const source of sources) await worker.prepare(source, PRECOMPILE_ID).catch(() => undefined);
}

/**
 * Boot a worker ahead of need, unless one is already warm, and prepare `sources` on the warm
 * worker (the one booted here or the one already waiting).
 */
export function prewarmPineWorker(
  load: () => Promise<PooledPineWorker>,
  sources: readonly string[] = [],
): void {
  if (parked) {
    if (sources.length > 0) void parked.then((worker) => precompile(worker, sources), () => undefined);
    return;
  }
  const warming = load().then(async (worker) => {
    await worker.prepare(WARMUP_SOURCE, WARMUP_ID).catch(() => undefined);
    await precompile(worker, sources);
    return worker;
  });
  park(warming);
  warming.catch(() => {
    if (parked !== warming) return;
    parked = null;
    clearIdleTimer();
  });
}

/** End the warm worker and forget it (tests, and nothing else). */
export function resetPineWorkerPool(): void {
  if (parked) endWhenReady(parked);
  parked = null;
  clearIdleTimer();
}
