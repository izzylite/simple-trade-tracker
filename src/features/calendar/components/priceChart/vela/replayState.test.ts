import {
  REPLAY_OFF,
  REPLAY_SPEEDS,
  reduceReplay,
  toggleIntent,
  type ReplayView,
} from './replayState';

const run = (...events: Parameters<typeof reduceReplay>[1][]): ReplayView =>
  events.reduce(reduceReplay, REPLAY_OFF);

describe('reduceReplay', () => {
  it('goes off → picking → on (paused) at the picked bar', () => {
    expect(run({ type: 'pick' }).phase).toBe('picking');
    expect(run({ type: 'pick' }, { type: 'started', cursorTime: 5, remaining: 9 })).toEqual({
      ...REPLAY_OFF,
      phase: 'on',
      cursorTime: 5,
      remaining: 9,
    });
  });

  it('cancels a pick, but not a running replay', () => {
    expect(run({ type: 'pick' }, { type: 'cancel' }).phase).toBe('off');
    const on = run({ type: 'started', cursorTime: 1, remaining: 2 }, { type: 'cancel' });
    expect(on.phase).toBe('on');
  });

  it('does not pick while replaying', () => {
    const on = run({ type: 'started', cursorTime: 1, remaining: 2 });
    expect(reduceReplay(on, { type: 'pick' })).toBe(on);
  });

  it('tracks steps, play, pause and speed', () => {
    let v = run({ type: 'started', cursorTime: 1, remaining: 3 });
    v = reduceReplay(v, { type: 'play', intervalMs: 500 });
    expect(v).toMatchObject({ playing: true, intervalMs: 500 });
    v = reduceReplay(v, { type: 'step', cursorTime: 2, remaining: 2 });
    expect(v).toMatchObject({ cursorTime: 2, remaining: 2, playing: true });
    v = reduceReplay(v, { type: 'pause' });
    expect(v.playing).toBe(false);
    v = reduceReplay(v, { type: 'speed', intervalMs: 100 });
    expect(v.intervalMs).toBe(100);
  });

  it('ends back at off, keeping the chosen speed', () => {
    const v = run(
      { type: 'started', cursorTime: 1, remaining: 3 },
      { type: 'speed', intervalMs: 250 },
      { type: 'play', intervalMs: 250 },
      { type: 'end' },
    );
    expect(v).toEqual({ ...REPLAY_OFF, intervalMs: 250 });
  });
});

describe('toggleIntent', () => {
  it('picks from off, cancels a pick, stops a replay', () => {
    expect(toggleIntent('off')).toBe('pick');
    expect(toggleIntent('picking')).toBe('cancel');
    expect(toggleIntent('on')).toBe('stop');
  });
});

describe('REPLAY_SPEEDS', () => {
  it('runs slowest to fastest and includes the 1 s default', () => {
    const ms = REPLAY_SPEEDS.map((s) => s.intervalMs);
    expect([...ms].sort((a, b) => b - a)).toEqual(ms);
    expect(ms).toContain(REPLAY_OFF.intervalMs);
  });
});
