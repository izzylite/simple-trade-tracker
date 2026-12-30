import { registerWidgetAction } from '@luxalgo/vela/plugin';
import {
  attachReplayHandle,
  ensureReplayActions,
  REPLAY_ACTION_ID,
  REPLAY_HERE_ACTION_ID,
} from './replayAction';

jest.mock('@luxalgo/vela/plugin', () => ({ registerWidgetAction: jest.fn() }), {
  virtual: true,
});

interface Action {
  id: string;
  target: string;
  when: (ctx: unknown) => boolean;
  run: (ctx: unknown) => void;
}

const register = registerWidgetAction as unknown as jest.Mock;
// Registration happens once per module: read it before CRA resets the mock between tests.
ensureReplayActions();
ensureReplayActions();
const calls = register.mock.calls.map(([action]) => action as Action);
const action = (id: string) => calls.find((a) => a.id === id)!;

const handle = () => ({ toggle: jest.fn(), startAt: jest.fn() });

describe('replay actions', () => {
  it('registers the topbar button and the right-click row once per page', () => {
    expect(calls.map((a) => [a.id, a.target])).toEqual([
      [REPLAY_ACTION_ID, 'topbar'],
      [REPLAY_HERE_ACTION_ID, 'context:body'],
    ]);
    expect(calls[0]).toMatchObject({ label: 'Replay', icon: 'replay', align: 'left' });
  });

  it('routes a press to the controller of the workspace that projected it', () => {
    const rootA = document.createElement('div');
    const rootB = document.createElement('div');
    const a = handle();
    const b = handle();
    const detachA = attachReplayHandle(rootA, a);
    const detachB = attachReplayHandle(rootB, b);

    action(REPLAY_ACTION_ID).run({ host: rootB });
    expect(b.toggle).toHaveBeenCalledTimes(1);
    expect(a.toggle).not.toHaveBeenCalled();
    detachA();
    detachB();
  });

  it('hides both entries on a workspace with no controller, or once detached', () => {
    const root = document.createElement('div');
    const top = action(REPLAY_ACTION_ID);
    const here = action(REPLAY_HERE_ACTION_ID);
    const pointer = { time: 1000, price: 1, paneKind: 'price', paneId: 'main' };
    expect(top.when({ host: root })).toBe(false);

    const detach = attachReplayHandle(root, handle());
    expect(top.when({ host: root })).toBe(true);
    expect(here.when({ host: root, pointer })).toBe(true);
    detach();
    expect(top.when({ host: root })).toBe(false);
    expect(here.when({ host: root, pointer })).toBe(false);
  });

  it('starts from the right-clicked bar, and only on a bar', () => {
    const root = document.createElement('div');
    const h = handle();
    const detach = attachReplayHandle(root, h);
    const here = action(REPLAY_HERE_ACTION_ID);

    expect(here.when({ host: root, pointer: { time: null } })).toBe(false);
    here.run({ host: root, pointer: { time: 1234 } });
    expect(h.startAt).toHaveBeenCalledWith(1234);
    detach();
  });

  it('a stale detach does not remove a newer controller', () => {
    const root = document.createElement('div');
    const first = handle();
    const second = handle();
    const detachFirst = attachReplayHandle(root, first);
    const detachSecond = attachReplayHandle(root, second);
    detachFirst();
    action(REPLAY_ACTION_ID).run({ host: root });
    expect(second.toggle).toHaveBeenCalled();
    detachSecond();
  });
});
