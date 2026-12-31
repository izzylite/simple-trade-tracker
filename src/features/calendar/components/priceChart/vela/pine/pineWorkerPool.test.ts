import {
  acquirePineWorker,
  IDLE_MS,
  prewarmPineWorker,
  releasePineWorker,
  resetPineWorkerPool,
  WARMUP_SOURCE,
} from './pineWorkerPool';

function fakeWorker() {
  return { prepare: jest.fn(async () => ({})), terminate: jest.fn() };
}
type Fake = ReturnType<typeof fakeWorker>;

const loaderOf = (worker: Fake) => jest.fn(async () => worker);

afterEach(() => {
  resetPineWorkerPool();
  jest.useRealTimers();
});

describe('pineWorkerPool', () => {
  it('loads a worker when none is warm', async () => {
    const worker = fakeWorker();
    await expect(acquirePineWorker(loaderOf(worker))).resolves.toBe(worker);
  });

  it('hands the next chart the worker the last one gave back, without loading', async () => {
    const worker = fakeWorker();
    releasePineWorker(worker);
    const load = loaderOf(fakeWorker());
    await expect(acquirePineWorker(load)).resolves.toBe(worker);
    expect(load).not.toHaveBeenCalled();
  });

  it('keeps one warm worker: a second one handed back is ended', () => {
    const second = fakeWorker();
    releasePineWorker(fakeWorker());
    releasePineWorker(second);
    expect(second.terminate).toHaveBeenCalled();
  });

  it('ends a warm worker nobody takes within IDLE_MS', async () => {
    jest.useFakeTimers();
    const worker = fakeWorker();
    releasePineWorker(worker);
    jest.advanceTimersByTime(IDLE_MS);
    await Promise.resolve();
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('does not end a worker a chart took before IDLE_MS', async () => {
    jest.useFakeTimers();
    const worker = fakeWorker();
    releasePineWorker(worker);
    await acquirePineWorker(loaderOf(fakeWorker()));
    jest.advanceTimersByTime(IDLE_MS);
    await Promise.resolve();
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it('prewarm boots a worker (spawn and first transpile) for the next chart', async () => {
    const worker = fakeWorker();
    prewarmPineWorker(loaderOf(worker));
    await expect(acquirePineWorker(loaderOf(fakeWorker()))).resolves.toBe(worker);
    expect(worker.prepare).toHaveBeenCalledWith(WARMUP_SOURCE, expect.any(String));
  });

  it('prewarm does nothing while a worker is already warm', () => {
    releasePineWorker(fakeWorker());
    const load = loaderOf(fakeWorker());
    prewarmPineWorker(load);
    expect(load).not.toHaveBeenCalled();
  });

  it('falls back to a fresh load when the warm-up download failed', async () => {
    prewarmPineWorker(jest.fn(async () => Promise.reject(new Error('offline'))));
    const worker = fakeWorker();
    await expect(acquirePineWorker(loaderOf(worker))).resolves.toBe(worker);
  });
});
