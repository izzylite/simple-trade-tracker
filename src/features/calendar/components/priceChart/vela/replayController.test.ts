import { createReplayController, type ReplayHost } from './replayController';
import type { ReplayView } from './replayState';

jest.mock('utils/logger', () => ({ logger: { error: () => undefined } }));

type Handler = (payload: unknown) => void;

function fakeReplay() {
  const handlers = new Map<string, Handler>();
  const state = { active: false, playing: false, cursorTime: null as number | null, remaining: 0 };
  const replay = {
    handlers,
    state,
    on: jest.fn((event: string, handler: Handler) => {
      handlers.set(event, handler);
      return jest.fn(() => handlers.delete(event));
    }),
    start: jest.fn(async ({ from }: { from: number }) => {
      Object.assign(state, { active: true, cursorTime: from, remaining: 10 });
    }),
    step: jest.fn(() => true),
    play: jest.fn(),
    pause: jest.fn(),
    stop: jest.fn(() => {
      state.active = false;
      handlers.get('replay:end')?.({ reason: 'stopped' });
    }),
    emit: (event: string, payload?: unknown) => handlers.get(event)?.(payload),
  };
  return replay;
}

function setup(crossTime: number | null = 5_000) {
  const replay = fakeReplay();
  const surface = document.createElement('div');
  const host = {
    replay,
    pickSurface: () => surface,
    crossTime: () => crossTime,
  } as unknown as ReplayHost;
  const views: ReplayView[] = [];
  const ctl = createReplayController(host, (v) => views.push(v));
  const last = () => views[views.length - 1];
  return { replay, surface, ctl, views, last };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createReplayController', () => {
  it('Replay → click a bar → paused replay from the bar under the crosshair', async () => {
    const { replay, surface, ctl, last } = setup(5_000);
    ctl.toggle();
    expect(last().phase).toBe('picking');

    surface.click();
    await flush();
    expect(replay.start).toHaveBeenCalledWith({ from: 5_000 });
    expect(last()).toMatchObject({ phase: 'on', playing: false, cursorTime: 5_000 });

    surface.click();
    expect(replay.start).toHaveBeenCalledTimes(1);
  });

  it('ignores a click off the bars while picking', () => {
    const { replay, surface, ctl, last } = setup(null);
    ctl.toggle();
    surface.click();
    expect(replay.start).not.toHaveBeenCalled();
    expect(last().phase).toBe('picking');
  });

  it('a second Replay press cancels the pick', () => {
    const { replay, surface, ctl, last } = setup();
    ctl.toggle();
    ctl.toggle();
    expect(last().phase).toBe('off');
    surface.click();
    expect(replay.start).not.toHaveBeenCalled();
  });

  it('starts from a right-clicked bar without picking', async () => {
    const { replay, ctl, last } = setup();
    ctl.startAt(42);
    await flush();
    expect(replay.start).toHaveBeenCalledWith({ from: 42 });
    expect(last().phase).toBe('on');
  });

  it('plays at the chosen speed, re-paces while playing, pauses and steps', async () => {
    const { replay, ctl, last } = setup();
    ctl.startAt(1);
    await flush();
    ctl.setSpeed(250);
    ctl.play();
    expect(replay.play).toHaveBeenLastCalledWith(250);
    replay.emit('replay:play', { intervalMs: 250 });
    ctl.setSpeed(100);
    expect(replay.play).toHaveBeenLastCalledWith(100);
    ctl.pause();
    expect(replay.pause).toHaveBeenCalled();
    replay.emit('replay:pause');
    ctl.step();
    expect(replay.step).toHaveBeenCalled();
    replay.emit('replay:step', { cursorTime: 9, remaining: 3 });
    expect(last()).toMatchObject({ playing: false, cursorTime: 9, remaining: 3, intervalMs: 100 });
  });

  it('exit and the Replay button both stop a running replay', async () => {
    const { replay, ctl, last } = setup();
    ctl.startAt(1);
    await flush();
    ctl.exit();
    expect(replay.stop).toHaveBeenCalledTimes(1);
    expect(last().phase).toBe('off');

    ctl.startAt(1);
    await flush();
    ctl.toggle();
    expect(replay.stop).toHaveBeenCalledTimes(2);
  });

  it('follows a replay that ends by itself', async () => {
    const { replay, ctl, last } = setup();
    ctl.startAt(1);
    await flush();
    replay.emit('replay:end', { reason: 'finished' });
    expect(last().phase).toBe('off');
  });

  it('destroy stops the replay, drops the pick and unsubscribes', async () => {
    const { replay, surface, ctl } = setup();
    ctl.startAt(1);
    await flush();
    ctl.destroy();
    expect(replay.stop).toHaveBeenCalled();
    expect(replay.handlers.size).toBe(0);

    const picking = setup();
    picking.ctl.toggle();
    picking.ctl.destroy();
    picking.surface.click();
    expect(picking.replay.start).not.toHaveBeenCalled();
    expect(picking.replay.stop).not.toHaveBeenCalled();
    expect(surface).toBeTruthy();
  });

  it('a failed start leaves replay off', async () => {
    const { replay, ctl, last } = setup();
    replay.start.mockRejectedValueOnce(new Error('no bars'));
    ctl.toggle();
    ctl.startAt(1);
    await flush();
    expect(last().phase).toBe('off');
  });
});
