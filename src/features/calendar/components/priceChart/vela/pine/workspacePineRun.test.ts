import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { pineEntry, refreshPineManifest, runPineOnWorkspace } from './workspacePineRun';
import { savePineScript } from './pineLibrary';
import { PINE_CATEGORY } from './workspacePine';

const EMA = '//@version=6\nindicator("EMA ribbon", overlay=true)\nplot(ta.ema(close, 20))';

type Listener = (payload?: unknown) => void;

/** A handle whose first run the test ends with `ready()` or `fail(error)`. */
function fakeHandle() {
  const listeners = new Map<string, Listener>();
  return {
    remove: jest.fn(),
    on: jest.fn((event: string, fn: Listener) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    }),
    ready: () => listeners.get('ready')?.(),
    fail: (error: Error) => listeners.get('error')?.({ error }),
    listening: () => listeners.size,
  };
}

/** The slice of a workspace a Pine run touches; `added: false` mimics a failed mount. */
function fakeWorkspace(added = true) {
  const handle = fakeHandle();
  const silently = jest.fn((fn: () => void) => fn());
  const active = {
    instances: [] as Array<{ entry: unknown; handle: unknown }>,
    addManifestInstance: jest.fn((entry: unknown) => {
      if (added) active.instances.push({ entry, handle });
    }),
    setManifest: jest.fn(),
    history: { silently },
  };
  return { ws: { active } as unknown as VelaWorkspace, active, handle, silently };
}

beforeEach(() => window.localStorage.clear());

describe('pineEntry', () => {
  it('names a script by its declared title, as the Indicators picker lists it', () => {
    expect(pineEntry(EMA)).toEqual({
      name: 'EMA ribbon',
      script: EMA,
      language: 'pine',
      enabled: false,
      category: PINE_CATEGORY,
    });
  });
});

describe('runPineOnWorkspace', () => {
  it("adds the script through the chart's indicator list", () => {
    const { ws, active } = fakeWorkspace();
    void runPineOnWorkspace(ws, EMA);
    expect(active.addManifestInstance).toHaveBeenCalledWith(pineEntry(EMA));
  });

  it('resolves ok after the first run', async () => {
    const { ws, handle } = fakeWorkspace();
    const result = runPineOnWorkspace(ws, EMA);
    handle.ready();
    await expect(result).resolves.toEqual({ ok: true, error: null });
  });

  it('keeps a script that ran on the chart', async () => {
    const { ws, handle } = fakeWorkspace();
    const result = runPineOnWorkspace(ws, EMA);
    handle.ready();
    await result;
    expect(handle.remove).not.toHaveBeenCalled();
  });

  it('reports the error of a script that fails', async () => {
    const { ws, handle } = fakeWorkspace();
    const boom = new Error('line 3: undeclared identifier');
    const result = runPineOnWorkspace(ws, EMA);
    handle.fail(boom);
    await expect(result).resolves.toEqual({ ok: false, error: boom });
  });

  it('takes a failed script off quietly (outside undo/redo)', async () => {
    const { ws, handle, silently } = fakeWorkspace();
    const result = runPineOnWorkspace(ws, EMA);
    handle.fail(new Error('x'));
    await result;
    expect([handle.remove.mock.calls.length, silently.mock.calls.length]).toEqual([1, 1]);
  });

  it('stops listening once the first run ended', async () => {
    const { ws, handle } = fakeWorkspace();
    const result = runPineOnWorkspace(ws, EMA);
    handle.ready();
    await result;
    expect(handle.listening()).toBe(0);
  });

  it('fails when the chart could not mount the script', async () => {
    const { ws } = fakeWorkspace(false);
    await expect(runPineOnWorkspace(ws, EMA)).resolves.toMatchObject({ ok: false });
  });
});

describe('refreshPineManifest', () => {
  it("lists the user's saved scripts in the chart's Indicators picker", () => {
    savePineScript('user-1', EMA);
    const { ws, active } = fakeWorkspace();
    refreshPineManifest(ws, 'user-1');
    expect(active.setManifest).toHaveBeenCalledWith(
      [expect.objectContaining({ name: 'EMA ribbon', script: EMA })],
      false,
    );
  });
});
