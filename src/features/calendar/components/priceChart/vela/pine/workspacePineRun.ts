/**
 * Running a script from the Pine panel through the workspace's own indicator list, so it
 * counts like one picked from Vela's Indicators menu: it enters undo/redo and the topbar
 * count, and the chart's indicator memory (indicatorMemory) records it by name, so it comes
 * back on the next chart. (`chart.runIndicator` would mount it beside that list, invisible to
 * all three.)
 *
 * The name is the script's declared title, the name the Indicators picker lists a saved
 * script under (pineManifest), which is what a remembered chart is restored by.
 */
import type { ChartCell, VelaWorkspace } from '@luxalgo/vela/workspace';
import { pineScriptName } from './pineLibrary';
import { PINE_CATEGORY, pineManifest } from './workspacePine';

type ResolvedIndicator = Parameters<ChartCell['addManifestInstance']>[0];

/** How the first run of a script ended. */
export interface PineRunResult {
  ok: boolean;
  /** The compile or runtime error; null on success. */
  error: Error | null;
}

/** Runs `source` on the chart; resolves after its first run. */
export type RunPineScript = (source: string) => Promise<PineRunResult>;

const NOT_ADDED = new Error('The script failed to run.');

/** The picker entry a script runs under. */
export function pineEntry(source: string): ResolvedIndicator {
  return {
    name: pineScriptName(source),
    script: source,
    language: 'pine',
    enabled: false,
    category: PINE_CATEGORY,
  };
}

/**
 * Add `source` to the workspace's active chart and resolve once it has run. A script that
 * fails is taken off again, quietly (its removal stays out of undo/redo).
 */
export function runPineOnWorkspace(ws: VelaWorkspace, source: string): Promise<PineRunResult> {
  const cell = ws.active;
  const entry = pineEntry(source);
  cell.addManifestInstance(entry);
  const handle = cell.instances.find((it) => it.entry === entry)?.handle;
  if (!handle) return Promise.resolve({ ok: false, error: NOT_ADDED });
  return new Promise((resolve) => {
    const offs: Array<() => void> = [];
    const finish = (error: Error | null) => {
      offs.forEach((off) => off());
      if (error) cell.history.silently(() => handle.remove());
      resolve({ ok: !error, error });
    };
    offs.push(handle.on('ready', () => finish(null)));
    offs.push(handle.on('error', ({ error }) => finish(error)));
  });
}

/** After the library changed: the Indicators picker lists `userId`'s scripts as they are now. */
export function refreshPineManifest(ws: VelaWorkspace, userId: string): void {
  ws.active.setManifest(pineManifest(userId) as ResolvedIndicator[], false);
}
