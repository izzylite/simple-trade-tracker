import {
  createReplayController,
  pickedBarTime,
  type PlotClick,
  type ReplayHost,
} from './replayController';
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

/** A plot that reports clicks the way Vela's `chart.onClick` does. */
function fakePlot() {
  const subs = new Set<(e: PlotClick) => void>();
  return {
    onPlotClick: (cb: (e: PlotClick) => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    click: (time: number | null, paneKind: PlotClick['paneKind'] = 'price') =>
      Array.from(subs).forEach((cb) => cb({ time, paneKind })),
  };
}

function setup() {
  const replay = fakeReplay();
  const plot = fakePlot();
  const host = { replay, onPlotClick: plot.onPlotClick } as unknown as ReplayHost;
  const views: ReplayView[] = [];
  const ctl = createReplayController(host, (v) => views.push(v));
  const last = () => views[views.length - 1];
  return { replay, plot, ctl, views, last };
}

/** A start that stays pending until the test resolves it, as while history loads. */
function holdStart(replay: ReturnType<typeof fakeReplay>) {
  let finish: () => void = () => undefined;
  replay.start.mockImplementationOnce(
    ({ from }: { from: number }) =>
      new Promise<void>((resolve) => {
        finish = () => {
          Object.assign(replay.state, { active: true, cursorTime: from, remaining: 10 });
          replay.emit('replay:start', { cursorTime: from, remaining: 10 });
          resolve();
        };
      }),
  );
  return () => finish();
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createReplayController', () => {
  it('Replay → click a bar → paused replay from the clicked bar', async () => {
    const { replay, plot, ctl, last } = setup();
    ctl.toggle();
    expect(last().phase).toBe('picking');

    plot.click(5_000);
    await flush();
    expect(replay.start).toHaveBeenCalledWith({ from: 5_000 });
    expect(last()).toMatchObject({ phase: 'on', playing: false, cursorTime: 5_000 });

    plot.click(6_000);
    expect(replay.start).toHaveBeenCalledTimes(1);
  });

  it('ignores a click off the bars while picking', () => {
    const { replay, plot, ctl, last } = setup();
    ctl.toggle();
    plot.click(null);
    expect(replay.start).not.toHaveBeenCalled();
    expect(last().phase).toBe('picking');
  });

  it('a second Replay press cancels the pick', () => {
    const { replay, plot, ctl, last } = setup();
    ctl.toggle();
    ctl.toggle();
    expect(last().phase).toBe('off');
    plot.click(5_000);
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
    const { replay, ctl } = setup();
    ctl.startAt(1);
    await flush();
    ctl.destroy();
    expect(replay.stop).toHaveBeenCalled();
    expect(replay.handlers.size).toBe(0);

    const picking = setup();
    picking.ctl.toggle();
    picking.ctl.destroy();
    picking.plot.click(5_000);
    expect(picking.replay.start).not.toHaveBeenCalled();
    expect(picking.replay.stop).not.toHaveBeenCalled();
  });

  it('a failed start leaves replay off', async () => {
    const { replay, ctl, last } = setup();
    replay.start.mockRejectedValueOnce(new Error('no bars'));
    ctl.toggle();
    ctl.startAt(1);
    await flush();
    expect(last().phase).toBe('off');
  });

  it('cancelling while the start still loads abandons it: no replay once it lands', async () => {
    const { replay, plot, ctl, last } = setup();
    const finish = holdStart(replay);
    ctl.toggle();
    plot.click(5_000);
    expect(last().phase).toBe('picking');

    ctl.toggle();
    expect(last().phase).toBe('off');
    // Stopped at once, so Vela abandons the deepening load (a loading start is not active).
    expect(replay.stop).toHaveBeenCalledTimes(1);
    finish();
    await flush();
    expect(last().phase).toBe('off');
    expect(replay.state.active).toBe(false);
  });

  it('exit during a right-click start abandons it too', async () => {
    const { replay, ctl, views } = setup();
    const finish = holdStart(replay);
    ctl.startAt(42);
    ctl.exit();
    finish();
    await flush();
    expect(views.some((v) => v.phase === 'on')).toBe(false);
    expect(replay.state.active).toBe(false);
  });

  it('a newer start survives an abandoned one settling after it', async () => {
    const { replay, ctl, last } = setup();
    const finishOld = holdStart(replay);
    ctl.startAt(1);
    ctl.exit();
    ctl.startAt(2);
    await flush();
    expect(last()).toMatchObject({ phase: 'on', cursorTime: 2 });

    finishOld();
    await flush();
    // Only the exit stopped; the late abandoned start is sought back to the wanted bar.
    expect(replay.stop).toHaveBeenCalledTimes(1);
    expect(replay.start).toHaveBeenLastCalledWith({ from: 2 });
    expect(replay.state.cursorTime).toBe(2);
    expect(last()).toMatchObject({ phase: 'on', cursorTime: 2 });
  });

  it('a re-pick that loads first is restored when the abandoned start lands after it', async () => {
    const { replay, ctl, last } = setup();
    const finishOld = holdStart(replay);
    ctl.startAt(1);
    ctl.exit();
    const finishNew = holdStart(replay);
    ctl.startAt(2);

    finishNew();
    await flush();
    expect(last()).toMatchObject({ phase: 'on', cursorTime: 2 });
    finishOld();
    await flush();
    expect(replay.start).toHaveBeenCalledTimes(3);
    expect(replay.start).toHaveBeenLastCalledWith({ from: 2 });
    expect(replay.state.cursorTime).toBe(2);
    expect(last().cursorTime).toBe(2);
  });

  it('an abandoned start landing at the wanted bar needs no re-seek', async () => {
    const { replay, ctl } = setup();
    const finishOld = holdStart(replay);
    ctl.startAt(2);
    ctl.exit();
    ctl.startAt(2);
    await flush();
    finishOld();
    await flush();
    expect(replay.start).toHaveBeenCalledTimes(2);
  });

  it('a re-pick while the abandoned start still loads never shows the abandoned bar', async () => {
    const { replay, ctl, views, last } = setup();
    const finishOld = holdStart(replay);
    ctl.startAt(1);
    ctl.exit();
    const finishNew = holdStart(replay);
    ctl.startAt(2);

    finishOld();
    await flush();
    expect(views.some((v) => v.phase === 'on' && v.cursorTime === 1)).toBe(false);
    expect(replay.stop).toHaveBeenCalledTimes(1); // the exit, abandoning the old load

    finishNew();
    await flush();
    expect(last()).toMatchObject({ phase: 'on', cursorTime: 2 });
  });

  it('destroy abandons a pending start without touching the closed chart', async () => {
    const { replay, ctl } = setup();
    const finish = holdStart(replay);
    ctl.startAt(1);
    ctl.destroy();
    finish();
    await flush();
    expect(replay.stop).not.toHaveBeenCalled();
  });
});

describe('pickedBarTime', () => {
  it('picks the bar under the click itself, on any pane of the plot', () => {
    expect(pickedBarTime({ time: 9_000, paneKind: 'price' })).toBe(9_000);
    expect(pickedBarTime({ time: 9_000, paneKind: 'study' })).toBe(9_000);
    expect(pickedBarTime({ time: 9_000 })).toBe(9_000);
  });

  it('picks nothing off the bars or off the plot', () => {
    expect(pickedBarTime({ time: null, paneKind: 'price' })).toBeNull();
    expect(pickedBarTime({ time: 9_000, paneKind: null })).toBeNull();
  });
});
