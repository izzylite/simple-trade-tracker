import type { ExecutionHandlers, ExecutionRequest, PreparedScript } from '@luxalgo/vela';
import {
  assertPineSource,
  LazyPineEngine,
  PINE_CAPABILITIES,
  type PineEngineLoader,
  type PineWorker,
} from './lazyPineEngine';
import { acquirePineWorker, resetPineWorkerPool } from './pineWorkerPool';

/** A loader resolving to `worker` (a test fake standing in for the real engine). */
const loaderOf = (worker: unknown): PineEngineLoader => async () => worker as PineWorker;
const asLoader = (fn: jest.Mock): PineEngineLoader => fn as unknown as PineEngineLoader;

const PINE = '//@version=6\nindicator("t")\nplot(close)';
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

afterEach(resetPineWorkerPool);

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
    await expect(engine.prepare(PINE, 'id-1')).resolves.toBe(PREPARED);
    expect(worker.prepare).toHaveBeenCalledWith(PINE, 'id-1');
  });

  it('loads it once for every later script', async () => {
    const load = jest.fn(async () => fakeWorker());
    const engine = new LazyPineEngine(asLoader(load));
    await Promise.all([engine.prepare(PINE, '1'), engine.prepare(PINE, '2')]);
    await engine.prepare(PINE, '3');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('executes on the loaded engine', async () => {
    const worker = fakeWorker();
    const engine = new LazyPineEngine(loaderOf(worker));
    await engine.prepare(PINE, 'id');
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
    await expect(engine.prepare(PINE, '1')).rejects.toThrow('offline');
    await expect(engine.prepare(PINE, '2')).resolves.toBe(PREPARED);
  });

  it('closing hands the worker back warm: the next chart takes it without loading', async () => {
    const worker = fakeWorker();
    const engine = new LazyPineEngine(loaderOf(worker));
    await engine.prepare(PINE, 'id');
    engine.terminate();
    const load = jest.fn();
    await expect(acquirePineWorker(asLoader(load))).resolves.toBe(worker);
    expect(load).not.toHaveBeenCalled();
  });

  it('a new chart engine reuses the worker the last chart handed back', async () => {
    const worker = fakeWorker();
    const first = new LazyPineEngine(loaderOf(worker));
    await first.prepare(PINE, 'id');
    first.terminate();
    const load = jest.fn();
    const second = new LazyPineEngine(asLoader(load));
    await second.prepare(PINE, 'id');
    expect(load).not.toHaveBeenCalled();
  });

  it('a worker that finishes loading after the chart closed is handed back at once', async () => {
    const worker = fakeWorker();
    let resolveLoad: (w: PineWorker) => void = () => {};
    const engine = new LazyPineEngine(
      () =>
        new Promise<PineWorker>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const preparing = engine.prepare(PINE, 'id');
    engine.terminate();
    resolveLoad(worker as unknown as PineWorker);
    await preparing;
    await expect(acquirePineWorker(asLoader(jest.fn()))).resolves.toBe(worker);
  });

  it('refuses a script without a //@version line before loading anything (raw JS)', async () => {
    const load = jest.fn();
    const engine = new LazyPineEngine(asLoader(load));
    await expect(engine.prepare('fetch("https://evil.example")', 'id')).rejects.toThrow(
      'Add //@version=5 or //@version=6',
    );
    expect(load).not.toHaveBeenCalled();
  });
});

describe('assertPineSource', () => {
  it.each(['//@version=5\nplot(close)', '// @version = 6\nplot(close)', 'x\n//@version=6'])(
    'accepts %j',
    (source) => {
      expect(() => assertPineSource(source)).not.toThrow();
    },
  );

  it('refuses Pine v4 (unsupported)', () => {
    expect(() => assertPineSource('//@version=4\nstudy("x")')).toThrow('v4 is not supported');
  });

  it('refuses a version marker that is not alone on its line', () => {
    expect(() => assertPineSource('x = 1 //@version=6')).toThrow('Add //@version');
  });
});
