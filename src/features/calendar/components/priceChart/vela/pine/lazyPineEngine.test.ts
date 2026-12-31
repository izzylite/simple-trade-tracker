import type { ExecutionHandlers, ExecutionRequest, PreparedScript } from '@luxalgo/vela';
import {
  LazyPineEngine,
  PINE_CAPABILITIES,
  type PineEngineLoader,
  type PineWorker,
} from './lazyPineEngine';

/** A loader resolving to `worker` (a test fake standing in for the real engine). */
const loaderOf = (worker: unknown): PineEngineLoader => async () => worker as PineWorker;
const asLoader = (fn: jest.Mock): PineEngineLoader => fn as unknown as PineEngineLoader;

const PREPARED = { inputs: [] } as unknown as PreparedScript;
const SESSION = { stop: jest.fn() };

function fakeWorker() {
  return {
    language: 'pine',
    capabilities: PINE_CAPABILITIES,
    prepare: jest.fn(async () => PREPARED),
    execute: jest.fn(() => SESSION),
    terminate: jest.fn(),
  };
}

const req = {} as ExecutionRequest;
const handlers = {} as ExecutionHandlers;

describe('LazyPineEngine', () => {
  it('declares the Pine language and its capabilities without loading anything', () => {
    const load = jest.fn();
    const engine = new LazyPineEngine(asLoader(load));
    expect([engine.language, engine.capabilities, load.mock.calls.length]).toEqual([
      'pine',
      PINE_CAPABILITIES,
      0,
    ]);
  });

  it('loads the real engine on the first prepare and delegates to it', async () => {
    const worker = fakeWorker();
    const engine = new LazyPineEngine(loaderOf(worker));
    await expect(engine.prepare('src', 'id-1')).resolves.toBe(PREPARED);
    expect(worker.prepare).toHaveBeenCalledWith('src', 'id-1');
  });

  it('loads it once for every later script', async () => {
    const load = jest.fn(async () => fakeWorker());
    const engine = new LazyPineEngine(asLoader(load));
    await Promise.all([engine.prepare('a', '1'), engine.prepare('b', '2')]);
    await engine.prepare('c', '3');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('executes on the loaded engine', async () => {
    const worker = fakeWorker();
    const engine = new LazyPineEngine(loaderOf(worker));
    await engine.prepare('src', 'id');
    expect(engine.execute(req, handlers)).toBe(SESSION);
  });

  it('refuses to execute before a prepare (Vela always prepares first)', () => {
    const engine = new LazyPineEngine(loaderOf(fakeWorker()));
    expect(() => engine.execute(req, handlers)).toThrow('execute before prepare');
  });

  it('retries the download after a failed one', async () => {
    const worker = fakeWorker();
    const load = jest
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(worker);
    const engine = new LazyPineEngine(asLoader(load));
    await expect(engine.prepare('src', '1')).rejects.toThrow('offline');
    await expect(engine.prepare('src', '2')).resolves.toBe(PREPARED);
  });

  it('terminate stops the loaded engine', async () => {
    const worker = fakeWorker();
    const engine = new LazyPineEngine(loaderOf(worker));
    await engine.prepare('src', 'id');
    engine.terminate();
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('an engine that finishes downloading after the chart closed is stopped at once', async () => {
    const worker = fakeWorker();
    let resolveLoad: (w: PineWorker) => void = () => {};
    const engine = new LazyPineEngine(
      () =>
        new Promise<PineWorker>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const preparing = engine.prepare('src', 'id');
    engine.terminate();
    resolveLoad(worker as unknown as PineWorker);
    await preparing;
    expect(worker.terminate).toHaveBeenCalled();
  });
});
