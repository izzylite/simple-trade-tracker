import {
  deletePineScript,
  loadPineScripts,
  MAX_SCRIPTS,
  MAX_SOURCE_CHARS,
  pineStorageKey,
  pineScriptName,
  savePineScript,
} from './pineLibrary';

const U = 'user-1';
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
    const saved = savePineScript(U, EMA, null, window.localStorage, 1000);
    expect(saved.ok && [saved.script.name, saved.script.updatedAt]).toEqual(['EMA ribbon', 1000]);
  });

  it('lists scripts newest first', () => {
    savePineScript(U, EMA, null, window.localStorage, 1000);
    savePineScript(U, 'indicator("Second")', null, window.localStorage, 2000);
    expect(loadPineScripts(U).map((s) => s.name)).toEqual(['Second', 'EMA ribbon']);
  });

  it('updates a script in place when given its id', () => {
    const first = savePineScript(U, EMA);
    const id = first.ok ? first.script.id : '';
    savePineScript(U, 'indicator("Renamed")', id);
    expect(loadPineScripts(U).map((s) => [s.id, s.name])).toEqual([[id, 'Renamed']]);
  });

  it('refuses an empty script', () => {
    expect(savePineScript(U, '   ')).toEqual({ ok: false, error: 'Paste a script first.' });
  });

  it('refuses a script over the size limit', () => {
    expect(savePineScript(U, 'x'.repeat(MAX_SOURCE_CHARS + 1)).ok).toBe(false);
  });

  it('refuses a new script past the library limit, but still updates existing ones', () => {
    const ids = Array.from({ length: MAX_SCRIPTS }, (_, i) => {
      const saved = savePineScript(U, `indicator("S${i}")`);
      return saved.ok ? saved.script.id : '';
    });
    expect([savePineScript(U, EMA).ok, savePineScript(U, EMA, ids[0]).ok]).toEqual([false, true]);
  });

  it('reads a corrupt store as an empty library', () => {
    window.localStorage.setItem(pineStorageKey(U), '{not json');
    expect(loadPineScripts(U)).toEqual([]);
  });

  it('drops malformed entries instead of failing', () => {
    window.localStorage.setItem(pineStorageKey(U), JSON.stringify([{ id: 1 }, null]));
    expect(loadPineScripts(U)).toEqual([]);
  });

  it('reports a failed write (quota, private mode) instead of throwing', () => {
    const full = {
      getItem: () => '[]',
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    } as unknown as Storage;
    expect(savePineScript(U, EMA, null, full)).toEqual({
      ok: false,
      error: 'Could not save in this browser.',
    });
  });
});

describe('deletePineScript', () => {
  it('removes the script', () => {
    const saved = savePineScript(U, EMA);
    deletePineScript(U, saved.ok ? saved.script.id : '');
    expect(loadPineScripts(U)).toEqual([]);
  });
});

describe('per-account isolation', () => {
  it("never lists another account's scripts", () => {
    savePineScript('someone-else', EMA);
    expect(loadPineScripts(U)).toEqual([]);
  });

  it('drops the first release key that every account shared', () => {
    window.localStorage.setItem('journotrades:pine-scripts:v1', JSON.stringify([]));
    loadPineScripts(U);
    expect(window.localStorage.getItem('journotrades:pine-scripts:v1')).toBeNull();
  });
});
