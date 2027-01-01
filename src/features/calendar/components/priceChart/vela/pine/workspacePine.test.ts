import { savePineScript } from './pineLibrary';
import { LazyPineEngine, loadPineWorker } from './lazyPineEngine';
import { prewarmPineWorker } from './pineWorkerPool';
import { createPineSession, PINE_CATEGORY, pineManifest } from './workspacePine';

jest.mock('./pineWorkerPool', () => ({
  ...jest.requireActual('./pineWorkerPool'),
  prewarmPineWorker: jest.fn(),
}));

const U = 'user-1';

beforeEach(() => window.localStorage.clear());

describe('pineManifest', () => {
  it('lists saved scripts as picker-only Pine entries in their own group', () => {
    savePineScript(U, 'indicator("EMA ribbon")');
    expect(pineManifest(U)).toEqual([
      {
        name: 'EMA ribbon',
        script: 'indicator("EMA ribbon")',
        language: 'pine',
        enabled: false,
        category: PINE_CATEGORY,
      },
    ]);
  });

  it('suffixes repeated names (picker rows go by name)', () => {
    savePineScript(U, 'indicator("Same")', null, window.localStorage, 1);
    savePineScript(U, 'indicator("Same") // v2', null, window.localStorage, 2);
    expect(pineManifest(U).map((e) => e.name)).toEqual(['Same', 'Same (2)']);
  });
});

describe('createPineSession', () => {
  it('creates one lazy Pine engine per chart', () => {
    const session = createPineSession(U);
    const a = session.engines.pine();
    const b = session.engines.pine();
    expect([a instanceof LazyPineEngine, a !== b]).toEqual([true, true]);
  });

  it('terminates every engine it created', () => {
    const session = createPineSession(U);
    const engines = [session.engines.pine(), session.engines.pine()] as LazyPineEngine[];
    const spies = engines.map((e) => jest.spyOn(e, 'terminate'));
    session.terminate();
    spies.forEach((spy) => expect(spy).toHaveBeenCalled());
  });

  it('resolves the indicator manifest from the saved scripts', async () => {
    savePineScript(U, 'indicator("EMA ribbon")');
    const manifest = await createPineSession(U).indicators();
    expect(manifest.map((e) => e.name)).toEqual(['EMA ribbon']);
  });

  it('prewarms the Pine worker for someone with saved scripts', () => {
    savePineScript(U, 'indicator("EMA ribbon")');
    createPineSession(U).prewarm();
    expect(prewarmPineWorker).toHaveBeenCalledWith(loadPineWorker);
  });

  it('skips the prewarm for someone without saved scripts', () => {
    createPineSession(U).prewarm();
    expect(prewarmPineWorker).not.toHaveBeenCalled();
  });

  it('prewarms regardless when asked to (the Pine panel opened)', () => {
    createPineSession(U).prewarm(true);
    expect(prewarmPineWorker).toHaveBeenCalled();
  });
  describe('precompile', () => {
    const EMA = '//@version=6\nindicator("EMA ribbon")\nplot(close)';
    const RSI = '//@version=6\nindicator("RSI bands")\nplot(close)';

    it('boots the worker with the sources of the remembered saved scripts', () => {
      savePineScript(U, EMA, null, window.localStorage, 1);
      savePineScript(U, RSI, null, window.localStorage, 2);
      createPineSession(U).precompile(['RSI bands']);
      expect(prewarmPineWorker).toHaveBeenCalledWith(loadPineWorker, [RSI]);
    });

    it('does nothing when no remembered name is a saved script', () => {
      savePineScript(U, EMA);
      createPineSession(U).precompile(['Deleted script']);
      expect(prewarmPineWorker).not.toHaveBeenCalled();
    });

    it('leaves out a saved script without a version marker (it would run as JavaScript)', () => {
      savePineScript(U, 'indicator("Old")');
      createPineSession(U).precompile(['Old']);
      expect(prewarmPineWorker).not.toHaveBeenCalled();
    });

    it("skips the chart's later prewarm: the precompiled worker is the chart's", () => {
      savePineScript(U, EMA);
      const session = createPineSession(U);
      session.precompile(['EMA ribbon']);
      session.prewarm();
      expect(prewarmPineWorker).toHaveBeenCalledTimes(1);
    });
  });
});
