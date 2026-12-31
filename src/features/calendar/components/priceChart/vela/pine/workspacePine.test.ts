import { savePineScript } from './pineLibrary';
import { LazyPineEngine } from './lazyPineEngine';
import { createPineSession, PINE_CATEGORY, pineManifest } from './workspacePine';

beforeEach(() => window.localStorage.clear());

describe('pineManifest', () => {
  it('lists saved scripts as picker-only Pine entries in their own group', () => {
    savePineScript('indicator("EMA ribbon")');
    expect(pineManifest()).toEqual([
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
    savePineScript('indicator("Same")', null, window.localStorage, 1);
    savePineScript('indicator("Same") // v2', null, window.localStorage, 2);
    expect(pineManifest().map((e) => e.name)).toEqual(['Same', 'Same (2)']);
  });
});

describe('createPineSession', () => {
  it('creates one lazy Pine engine per chart', () => {
    const session = createPineSession();
    const a = session.engines.pine();
    const b = session.engines.pine();
    expect([a instanceof LazyPineEngine, a !== b]).toEqual([true, true]);
  });

  it('terminates every engine it created', () => {
    const session = createPineSession();
    const engines = [session.engines.pine(), session.engines.pine()] as LazyPineEngine[];
    const spies = engines.map((e) => jest.spyOn(e, 'terminate'));
    session.terminate();
    spies.forEach((spy) => expect(spy).toHaveBeenCalled());
  });

  it('resolves the indicator manifest from the saved scripts', async () => {
    savePineScript('indicator("EMA ribbon")');
    const manifest = await createPineSession().indicators();
    expect(manifest.map((e) => e.name)).toEqual(['EMA ribbon']);
  });
});
