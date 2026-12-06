/**
 * Which candle size the chart opens on when it is focused on a trade or a day.
 *
 * Two limits decide it. The provider only fetches back to a per-timeframe depth cap from
 * now, so a fine timeframe cannot reach an old trade at all; and a fine timeframe over a
 * long trade would need far more than a screenful of bars. The answer is the finest
 * interval that passes both. Pure: no Vela runtime.
 */
import {
  chooseInterval,
  DAY_MS,
  INTERVAL_SECONDS,
  type ChartInterval,
} from '../../../utils/priceChartWindow';
import { DEPTH_CAP_MS } from './providerWindows';

/** Room between the focus and the depth floor, so the bars before the trade load too. */
const DEPTH_MARGIN_MS = DAY_MS;

const FINE_TO_COARSE = (Object.keys(INTERVAL_SECONDS) as ChartInterval[]).sort(
  (a, b) => INTERVAL_SECONDS[a] - INTERVAL_SECONDS[b],
);

/**
 * The finest interval whose depth cap reaches `focusStartMs` with a day to spare and whose
 * ~300 bars (`chooseInterval`) cover the focus span. '1day' when nothing reaches that far.
 *
 * @param focusEndMs end of the focus (defaults to its start: only the depth decides)
 */
export function pickFocusTimeframe(
  focusStartMs: number,
  nowMs: number,
  focusEndMs: number = focusStartMs,
): ChartInterval {
  const ageMs = Math.max(nowMs - focusStartMs, 0) + DEPTH_MARGIN_MS;
  const finestForSpan = chooseInterval(Math.max(focusEndMs - focusStartMs, 0));
  const minSeconds = INTERVAL_SECONDS[finestForSpan];
  const fits = (i: ChartInterval) => INTERVAL_SECONDS[i] >= minSeconds && DEPTH_CAP_MS[i] >= ageMs;
  return FINE_TO_COARSE.find(fits) ?? '1day';
}
