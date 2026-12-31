/**
 * The user's saved Pine scripts, kept in this browser (localStorage). A small, self-owned
 * list: every chart lists them in Vela's Indicators picker and in the Pine panel.
 *
 * Storage is best-effort: a corrupt or unavailable store reads as an empty library and a
 * failed write (quota, private mode) reports `false` instead of throwing.
 */

export interface PineScript {
  id: string;
  /** From the script's `indicator("…")` / `strategy("…")` title. */
  name: string;
  source: string;
  /** Epoch ms of the last save; the list shows newest first. */
  updatedAt: number;
}

export const PINE_STORAGE_KEY = 'journotrades:pine-scripts:v1';
export const MAX_SCRIPTS = 50;
/** Generous for hand-written indicators (TradingView caps a script near 100k characters). */
export const MAX_SOURCE_CHARS = 100_000;
const UNTITLED = 'Untitled script';

/** A unique id: `crypto.randomUUID` exists only on secure (HTTPS / localhost) pages. */
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** `indicator("Name", …)` / `strategy(title="Name", …)` → Name. */
const DECLARATION = /\b(?:indicator|strategy|study)\s*\(\s*(?:title\s*=\s*)?(["'])(.+?)\1/;

/** The script's declared title, or a placeholder. */
export function pineScriptName(source: string): string {
  return DECLARATION.exec(source)?.[2].trim() || UNTITLED;
}

function isPineScript(v: unknown): v is PineScript {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.id === 'string' &&
    typeof s.name === 'string' &&
    typeof s.source === 'string' &&
    typeof s.updatedAt === 'number'
  );
}

/** Saved scripts, newest first. Never throws. */
export function loadPineScripts(storage: Storage = window.localStorage): PineScript[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(PINE_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPineScript).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function write(scripts: PineScript[], storage: Storage): boolean {
  try {
    storage.setItem(PINE_STORAGE_KEY, JSON.stringify(scripts));
    return true;
  } catch {
    return false;
  }
}

export type SaveResult =
  | { ok: true; script: PineScript }
  | { ok: false; error: string };

/**
 * Save `source`: a new script, or an update of `id`. Titles come from the source.
 * Errors are short sentences for the panel to show.
 */
export function savePineScript(
  source: string,
  id: string | null = null,
  storage: Storage = window.localStorage,
  now: number = Date.now(),
): SaveResult {
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, error: 'Paste a script first.' };
  if (trimmed.length > MAX_SOURCE_CHARS) {
    const limit = MAX_SOURCE_CHARS.toLocaleString();
    return { ok: false, error: `Scripts are limited to ${limit} characters.` };
  }
  const scripts = loadPineScripts(storage);
  const existing = id ? scripts.find((s) => s.id === id) : undefined;
  if (!existing && scripts.length >= MAX_SCRIPTS) {
    return { ok: false, error: `You can save up to ${MAX_SCRIPTS} scripts. Delete one first.` };
  }
  const script: PineScript = {
    id: existing?.id ?? newId(),
    name: pineScriptName(trimmed),
    source: trimmed,
    updatedAt: now,
  };
  const next = [script, ...scripts.filter((s) => s.id !== script.id)];
  if (!write(next, storage)) return { ok: false, error: 'Could not save in this browser.' };
  return { ok: true, script };
}

/** Remove a saved script. False when the store could not be written. */
export function deletePineScript(id: string, storage: Storage = window.localStorage): boolean {
  return write(loadPineScripts(storage).filter((s) => s.id !== id), storage);
}
