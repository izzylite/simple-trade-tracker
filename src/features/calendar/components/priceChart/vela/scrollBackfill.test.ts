import { followScrollBackfill, STEP_BARS } from './scrollBackfill';
import { fakeVelaChart } from './testing/fakeVelaChart';

const DAY = 86_400_000;
const OLDEST = Date.UTC(2026, 10, 1);
/** A two-day view whose left edge is `fromOldest` ms after the oldest loaded bar. */
const view = (fromOldest: number) => ({
  from: OLDEST + fromOldest,
  to: OLDEST + fromOldest + 2 * DAY,
});

function setup() {
  const fake = fakeVelaChart();
  const onLoading = jest.fn();
  const unfollow = followScrollBackfill(fake.chart, onLoading);
  const complete = (reason: string, barsLoaded = 5000) =>
    fake.emit('history:complete', { reason, oldestTime: OLDEST, barsLoaded });
  return { ...fake, unfollow, complete, onLoading };
}

describe('followScrollBackfill', () => {
  it('deepens by one step when the left edge nears the oldest bar', () => {
    const { emit, setMarket, complete } = setup();
    complete('depth');
    emit('viewport:changed', view(0.5 * DAY));
    expect(setMarket).toHaveBeenCalledWith({ bars: 5000 + STEP_BARS });
  });

  it('does nothing while the view is far from the oldest bar', () => {
    const { emit, setMarket, complete } = setup();
    complete('depth');
    emit('viewport:changed', view(10 * DAY));
    expect(setMarket).not.toHaveBeenCalled();
  });

  it('asks once per load: more scrolling waits for it to land', () => {
    const { emit, setMarket, complete } = setup();
    complete('depth');
    emit('viewport:changed', view(0));
    emit('viewport:changed', view(-DAY));
    expect(setMarket).toHaveBeenCalledTimes(1);
  });

  it('keeps going after a load lands if the view is still at the edge', () => {
    const { setMarket, complete, getVisibleRange } = setup();
    getVisibleRange.mockReturnValue(view(0));
    complete('depth');
    expect(setMarket).toHaveBeenLastCalledWith({ bars: 5000 + STEP_BARS });
  });

  it('stops for good once the source has nothing older (genesis)', () => {
    const { emit, setMarket, complete } = setup();
    complete('genesis', 3000);
    emit('viewport:changed', view(0));
    expect(setMarket).not.toHaveBeenCalled();
  });

  it('after a failed load, waits for the next scroll instead of retrying at once', () => {
    const { emit, setMarket, complete, getVisibleRange } = setup();
    getVisibleRange.mockReturnValue(view(0));
    complete('aborted');
    expect(setMarket).not.toHaveBeenCalled();
    emit('viewport:changed', view(0));
    expect(setMarket).toHaveBeenCalledTimes(1);
  });

  it('never deepens during a replay (a depth change would end it)', () => {
    const { emit, setMarket, complete, replay } = setup();
    complete('depth');
    replay.state.active = true;
    emit('viewport:changed', view(0));
    expect(setMarket).not.toHaveBeenCalled();
  });

  it('a market switch clears a reached genesis', () => {
    const { emit, setMarket, complete } = setup();
    complete('genesis', 3000);
    emit('load:start', { symbol: 'XAUUSD', timeframe: '60', firstLoad: false });
    complete('depth');
    emit('viewport:changed', view(0));
    expect(setMarket).toHaveBeenCalledTimes(1);
  });

  it('stops listening once unfollowed', () => {
    const { emit, setMarket, complete, unfollow } = setup();
    complete('depth');
    unfollow();
    emit('viewport:changed', view(0));
    expect(setMarket).not.toHaveBeenCalled();
  });

  describe('loading signal (the history pill)', () => {
    it('turns on when a deepening starts and off when it lands', () => {
      const { emit, complete, onLoading } = setup();
      complete('depth');
      emit('viewport:changed', view(0));
      complete('depth');
      expect(onLoading.mock.calls).toEqual([[true], [false]]);
    });

    it('turns off when the load fails', () => {
      const { emit, complete, onLoading } = setup();
      complete('depth');
      emit('viewport:changed', view(0));
      complete('aborted');
      expect(onLoading).toHaveBeenLastCalledWith(false);
    });

    it('turns off on a market switch mid-load', () => {
      const { emit, complete, onLoading } = setup();
      complete('depth');
      emit('viewport:changed', view(0));
      emit('load:start', { symbol: 'XAUUSD', timeframe: '60', firstLoad: false });
      expect(onLoading).toHaveBeenLastCalledWith(false);
    });

    it('turns off when unfollowed mid-load', () => {
      const { emit, complete, onLoading, unfollow } = setup();
      complete('depth');
      emit('viewport:changed', view(0));
      unfollow();
      expect(onLoading).toHaveBeenLastCalledWith(false);
    });

    it('stays silent when nothing is fetched', () => {
      const { emit, complete, onLoading } = setup();
      complete('depth');
      emit('viewport:changed', view(10 * DAY));
      complete('depth');
      expect(onLoading).not.toHaveBeenCalled();
    });
  });
});
