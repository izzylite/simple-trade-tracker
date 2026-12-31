import {
  deletePineScript,
  loadPineScripts,
  MAX_SCRIPTS,
  MAX_SOURCE_CHARS,
  PINE_STORAGE_KEY,
  pineScriptName,
  savePineScript,
} from './pineLibrary';

const EMA = '//@version=6\nindicator("EMA ribbon", overlay=true)\nplot(ta.ema(close, 20))';

beforeEach(() => window.localStorage.clear());

describe('pineScriptName', () => {
  it.each([
    ['indicator("EMA ribbon", overlay=true)', 'EMA ribbon'],
    ["strategy(title='My breakout', overlay=true)", 'My breakout'],
    ['study("Old v4 name")', 'Old v4 name'],
  ])('reads the title of %s', (source, name) => {
    expect(pineScriptName(source)).toBe(name);
  });

  it('falls back to a placeholder when there is no declaration', () => {
    expect(pineScriptName('plot(close)')).toBe('Untitled script');
  });
});

describe('savePineScript / loadPineScripts', () => {
  it('saves a new script under its declared title', () => {
    const saved = savePineScript(EMA, null, window.localStorage, 1000);
    expect(saved.ok && [saved.script.name, saved.script.updatedAt]).toEqual(['EMA ribbon', 1000]);
  });

  it('lists scripts newest first', () => {
    savePineScript(EMA, null, window.localStorage, 1000);
    savePineScript('indicator("Second")', null, window.localStorage, 2000);
    expect(loadPineScripts().map((s) => s.name)).toEqual(['Second', 'EMA ribbon']);
  });

  it('updates a script in place when given its id', () => {
    const first = savePineScript(EMA);
    const id = first.ok ? first.script.id : '';
    savePineScript('indicator("Renamed")', id);
    expect(loadPineScripts().map((s) => [s.id, s.name])).toEqual([[id, 'Renamed']]);
  });

  it('refuses an empty script', () => {
    expect(savePineScript('   ')).toEqual({ ok: false, error: 'Paste a script first.' });
  });

  it('refuses a script over the size limit', () => {
    expect(savePineScript('x'.repeat(MAX_SOURCE_CHARS + 1)).ok).toBe(false);
  });

  it('refuses a new script past the library limit, but still updates existing ones', () => {
    const ids = Array.from({ length: MAX_SCRIPTS }, (_, i) => {
      const saved = savePineScript(`indicator("S${i}")`);
      return saved.ok ? saved.script.id : '';
    });
    expect([savePineScript(EMA).ok, savePineScript(EMA, ids[0]).ok]).toEqual([false, true]);
  });

  it('reads a corrupt store as an empty library', () => {
    window.localStorage.setItem(PINE_STORAGE_KEY, '{not json');
    expect(loadPineScripts()).toEqual([]);
  });

  it('drops malformed entries instead of failing', () => {
    window.localStorage.setItem(PINE_STORAGE_KEY, JSON.stringify([{ id: 1 }, null]));
    expect(loadPineScripts()).toEqual([]);
  });

  it('reports a failed write (quota, private mode) instead of throwing', () => {
    const full = {
      getItem: () => '[]',
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    } as unknown as Storage;
    expect(savePineScript(EMA, null, full)).toEqual({
      ok: false,
      error: 'Could not save in this browser.',
    });
  });
});

describe('deletePineScript', () => {
  it('removes the script', () => {
    const saved = savePineScript(EMA);
    deletePineScript(saved.ok ? saved.script.id : '');
    expect(loadPineScripts()).toEqual([]);
  });
});
