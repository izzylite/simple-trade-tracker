/**
 * Which candle size the chart opens on when it is focused on a trade or a day.
 *
 * Two limits decide it. The chart's first load reaches only so far back from where its
 * history ends (now, or the end of a past trade's day), and never past the depth cap counted
 * from now (`firstLoadFloorMs`), and Vela can only frame
 * bars it has loaded, so a fine timeframe cannot open on an old trade; and a fine timeframe
 * over a long trade would need far more than a screenful of bars. The answer is the finest
 * interval that passes both. Pure: no Vela runtime.
 */
import {
  chooseInterval,
  DAY_MS,
  INTERVAL_SECONDS,
  type ChartInterval,
} from '../../../utils/priceChartWindow';
import { firstLoadFloorMs } from './providerWindows';

/** Room between the focus and the first load's reach, so the bars before the trade load too. */
const DEPTH_MARGIN_MS = DAY_MS;

const FINE_TO_COARSE = (Object.keys(INTERVAL_SECONDS) as ChartInterval[]).sort(
  (a, b) => INTERVAL_SECONDS[a] - INTERVAL_SECONDS[b],
);

/**
 * The finest interval whose first load reaches `focusStartMs` with a day to spare and whose
 * ~300 bars (`chooseInterval`) cover the focus span. '1day' when nothing reaches that far.
 *
 * @param focusEndMs end of the focus (defaults to its start: only the depth decides)
 * @param endMs where the chart's history ends (defaults to now)
 */
export function pickFocusTimeframe(
  focusStartMs: number,
  nowMs: number,
  focusEndMs: number = focusStartMs,
  endMs: number = nowMs,
): ChartInterval {
  const neededFromMs = focusStartMs - DEPTH_MARGIN_MS;
  const finestForSpan = chooseInterval(Math.max(focusEndMs - focusStartMs, 0));
  const minSeconds = INTERVAL_SECONDS[finestForSpan];
  const fits = (i: ChartInterval) =>
    INTERVAL_SECONDS[i] >= minSeconds && firstLoadFloorMs(i, nowMs, endMs) <= neededFromMs;
  return FINE_TO_COARSE.find(fits) ?? '1day';
}
