/**
 * Per-turn USD cost estimator for Orion LLM calls (Gemini + Claude), plus the
 * Gemini-equivalent token weighting used to bill Claude rounds on the Orion
 * token meter.
 *
 * Used by ai-trading-agent's `logTurnAudit` to emit a dollar figure
 * alongside the existing token counts. Cheap observability — we already
 * have the per-round `usageMetadata` from each call (Claude usage arrives
 * normalised into the same Gemini shape plus `cacheCreationTokenCount` and
 * `model`); this sums fresh/cached/output across rounds and multiplies by
 * the model's per-million-token price.
 *
 * Pricing sources: https://ai.google.dev/gemini-api/docs/pricing and
 * .planning/architecture/orion-claude-provider.md (Claude price list).
 *
 * Override per-model pricing via env var `GEMINI_PRICE_OVERRIDE` shaped
 * as JSON like `{"gemini-X": {"input": 1.50, "cached": 0.15, "output": 9.00}}`
 * — useful if pricing changes between deploys without needing a code
 * push to refresh the table. Claude keys work too and may carry
 * `cacheWrite`.
 *
 * Estimates ONLY — the providers bill from the same usage we see, but
 * rounding and unit-pricing tweaks make this directionally accurate,
 * not penny-perfect.
 */

export interface ModelPrice {
  input: number;
  cached: number;
  output: number;
  /** Claude only: 5-minute cache-write rate. */
  cacheWrite?: number;
}

const PRICES_PER_MILLION_TOKENS: Record<string, ModelPrice> = {
  // Gemini 3 preview tier (paid). Source: ai.google.dev/gemini-api/docs/pricing
  // verified 2026-05-21.
  "gemini-3-flash-preview": { input: 0.50, cached: 0.05, output: 3.00 },
  "gemini-3-pro-preview":   { input: 1.50, cached: 0.15, output: 9.00 },

  // Earlier generations kept here as fallback for anyone still on 2.5
  // models. Numbers from the same docs page (2.5 Standard tier).
  "gemini-2.5-flash":       { input: 0.30, cached: 0.075, output: 2.50 },
  "gemini-2.5-pro":         { input: 1.25, cached: 0.31, output: 10.00 },
  "gemini-2.5-flash-lite":  { input: 0.10, cached: 0.025, output: 0.40 },

  // Claude ($/MTok; cached = cache read, cacheWrite = 5-minute cache write).
  "claude-sonnet-5-5": { input: 2.00, cached: 0.10, cacheWrite: 2.50, output: 10.00 },
  "claude-opus-5-5":   { input: 4.00, cached: 0.20, cacheWrite: 5.00, output: 20.00 },
  "claude-haiku-5-5":  { input: 0.10, cached: 0.01, cacheWrite: 0.125, output: 0.50 },
};

// Conservative default when GEMINI_MODEL is unrecognized — bias HIGH so
// surprise pricing doesn't hide in the logs. Picks the Pro-tier estimate.
const FALLBACK_PRICE = { input: 1.50, cached: 0.15, output: 9.00 };

/** Claude row used when a Claude model id is not in the table. */
const CLAUDE_FALLBACK_MODEL = "claude-sonnet-5-5";
const warnedUnknownClaudeModels = new Set<string>();

function loadOverrides(): Record<string, ModelPrice> {
  const raw = Deno.env.get("GEMINI_PRICE_OVERRIDE");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function isClaudeModel(model: string): boolean {
  return model.startsWith("claude");
}

/** Resolve a Claude price row; unknown ids fall back to Sonnet (warned once per id). */
function getClaudePrice(model: string, overrides: Record<string, ModelPrice>): ModelPrice {
  const exact = overrides[model] ?? PRICES_PER_MILLION_TOKENS[model];
  if (exact) return exact;
  // Dated snapshot ids (e.g. "claude-sonnet-5-5-20261001") match their base row.
  const base = Object.keys(PRICES_PER_MILLION_TOKENS).find((k) => model.startsWith(`${k}-`));
  if (base) return overrides[base] ?? PRICES_PER_MILLION_TOKENS[base];
  if (!warnedUnknownClaudeModels.has(model)) {
    warnedUnknownClaudeModels.add(model);
    console.warn(
      `[geminiCost] unknown Claude model "${model}"; pricing as ${CLAUDE_FALLBACK_MODEL}`,
    );
  }
  return overrides[CLAUDE_FALLBACK_MODEL] ?? PRICES_PER_MILLION_TOKENS[CLAUDE_FALLBACK_MODEL];
}

function getPriceForModel(model: string): ModelPrice {
  const overrides = loadOverrides();
  if (isClaudeModel(model)) return getClaudePrice(model, overrides);
  return overrides[model] ?? PRICES_PER_MILLION_TOKENS[model] ?? FALLBACK_PRICE;
}

/** Cache-write rate; Anthropic's 5-minute write is 1.25× input when a row omits it. */
function cacheWriteRate(p: ModelPrice): number {
  return p.cacheWrite ?? p.input * 1.25;
}

export interface UsageRound {
  promptTokenCount?: number | string;
  cachedContentTokenCount?: number | string;
  candidatesTokenCount?: number | string;
  thoughtsTokenCount?: number | string;
  /** Claude only (normalised usage). Presence marks the round as Claude. */
  cacheCreationTokenCount?: number | string;
  /** Model that actually served the round (Claude server-side fallback can differ). */
  model?: string;
}

export interface TurnCostBreakdown {
  /** Tokens charged at the full input rate. */
  freshInputTokens: number;
  /** Tokens charged at the cached-input rate (typically 1/4 to 1/10). */
  cachedInputTokens: number;
  /** Claude only: tokens charged at the cache-write rate. 0 for Gemini turns. */
  cacheWriteTokens: number;
  /** Output + thinking. Thinking is billed at output rate. */
  outputTokens: number;
  /** Estimated USD cost, rounded to 4 decimal places. */
  usd: number;
  /** Model used for pricing — included for clarity in logs. */
  model: string;
  /** Resolved per-million pricing (after override lookup). */
  pricePerMillion: ModelPrice;
}

/** Non-negative finite number from a usage field (string or number). */
function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** True when a usage snapshot is a normalised Claude round. */
export function isClaudeRound(r: UsageRound): boolean {
  return r.cacheCreationTokenCount !== undefined && r.cacheCreationTokenCount !== null;
}

interface ClaudeRoundParts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** Split a normalised Claude round back into Anthropic's billing components. */
function claudeParts(r: UsageRound): ClaudeRoundParts {
  const prompt = num(r.promptTokenCount);
  const cacheRead = num(r.cachedContentTokenCount);
  const cacheWrite = num(r.cacheCreationTokenCount);
  return {
    input: Math.max(0, prompt - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: num(r.candidatesTokenCount) + num(r.thoughtsTokenCount),
  };
}

interface TokenTotals {
  fresh: number;
  cached: number;
  cacheWrite: number;
  output: number;
  usd: number;
}

/**
 * Claude rounds are costed exactly, per round: Anthropic bills every request's
 * full prompt (fresh + cache read + cache write) — there is no shared-prefix
 * discount beyond the cache-read rate, so no cross-round delta applies. Each
 * round is priced by its OWN model (server-side fallback can switch models).
 */
function sumClaudeRounds(rounds: UsageRound[], defaultModel: string): TokenTotals {
  const t: TokenTotals = { fresh: 0, cached: 0, cacheWrite: 0, output: 0, usd: 0 };
  for (const r of rounds) {
    const parts = claudeParts(r);
    const p = getPriceForModel(r.model ?? defaultModel);
    t.fresh += parts.input;
    t.cached += parts.cacheRead;
    t.cacheWrite += parts.cacheWrite;
    t.output += parts.output;
    t.usd +=
      (parts.input / 1_000_000) * p.input +
      (parts.cacheRead / 1_000_000) * p.cached +
      (parts.cacheWrite / 1_000_000) * cacheWriteRate(p) +
      (parts.output / 1_000_000) * p.output;
  }
  return t;
}

/**
 * Gemini rounds (unchanged since before Claude support).
 *
 * Why delta-billing the prompt across rounds:
 * Each continuation round's promptTokenCount includes the full growing prefix
 * (system prompt + history + all prior tool results). Summing raw
 * promptTokenCount across rounds would charge the shared prefix N times.
 * Instead we bill only the delta: the new context added since the previous
 * round.
 *
 * Why "fresh = prompt - cached" on the first round instead of raw prompt:
 * Gemini's billing splits the prompt into the cached prefix (cheap) and the
 * uncached portion (full rate). Charging the full input rate on the cached
 * portion overcounts cost ~4–10×.
 */
function sumGeminiRounds(rounds: UsageRound[], model: string): TokenTotals {
  let freshInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let prevPrompt = 0;
  for (const r of rounds) {
    const prompt = Number(r.promptTokenCount ?? 0);
    const cached = Number(r.cachedContentTokenCount ?? 0);
    const promptDelta = Math.max(0, prompt - prevPrompt);
    const isFirstRound = prevPrompt === 0;
    prevPrompt = Math.max(prevPrompt, prompt);
    if (isFirstRound) {
      // First round: the shared prefix (system + history) may be cache-eligible.
      freshInputTokens += Math.max(0, promptDelta - cached);
      cachedInputTokens += cached;
    } else {
      // Continuation deltas are new tail content (tool results) — not part of
      // any cache prefix, so all billed at the full input rate.
      freshInputTokens += promptDelta;
    }
    outputTokens += Number(r.candidatesTokenCount ?? 0) + Number(r.thoughtsTokenCount ?? 0);
  }
  const p = getPriceForModel(model);
  const usd =
    (freshInputTokens / 1_000_000) * p.input +
    (cachedInputTokens / 1_000_000) * p.cached +
    (outputTokens / 1_000_000) * p.output;
  return {
    fresh: freshInputTokens, cached: cachedInputTokens, cacheWrite: 0, output: outputTokens, usd,
  };
}

/**
 * Compute the USD cost of a turn from the per-round usage snapshots.
 * Gemini rounds use the delta model (sumGeminiRounds); Claude rounds —
 * identified by `cacheCreationTokenCount` — are costed exactly per round
 * (sumClaudeRounds). `model` prices Gemini rounds and any Claude round that
 * lacks its own `model` field.
 */
export function estimateTurnCost(
  rounds: UsageRound[],
  model: string,
): TurnCostBreakdown {
  const gemini = sumGeminiRounds(rounds.filter((r) => !isClaudeRound(r)), model);
  const claude = sumClaudeRounds(rounds.filter(isClaudeRound), model);
  // `gemini.usd + 0` is bit-identical to the pre-Claude estimator for Gemini turns.
  const usd = gemini.usd + claude.usd;
  return {
    freshInputTokens: gemini.fresh + claude.fresh,
    cachedInputTokens: gemini.cached + claude.cached,
    cacheWriteTokens: claude.cacheWrite,
    outputTokens: gemini.output + claude.output,
    usd: Math.round(usd * 10_000) / 10_000,
    model,
    pricePerMillion: getPriceForModel(model),
  };
}

/** Format a TurnCostBreakdown as a single greppable log line suffix. */
export function formatCostLine(c: TurnCostBreakdown): string {
  const hasWrite = c.cacheWriteTokens > 0;
  const writeTokens = hasWrite ? ` cacheWrite=${c.cacheWriteTokens}` : "";
  const writeRate = hasWrite ? ` cacheWrite=$${cacheWriteRate(c.pricePerMillion)}` : "";
  const p = c.pricePerMillion;
  return (
    `[USAGE_DOLLARS] model=${c.model} ` +
    `fresh=${c.freshInputTokens} cached=${c.cachedInputTokens}${writeTokens} ` +
    `output=${c.outputTokens} usd=$${c.usd.toFixed(4)} ` +
    `(rates per 1M: in=$${p.input} cached=$${p.cached}${writeRate} out=$${p.output})`
  );
}

/**
 * Convert one Claude round into Gemini-equivalent tokens for the Orion meter:
 * tokens priced at the reference Gemini model's rates that cost the same USD.
 *
 *   weighted = newFresh × cIn/gIn + reSent × cRead/gIn + newWrite × cWrite/gIn
 *            + output × cOut/gOut                                   (ceil)
 *
 * Delta / cache mapping (mirrors the Gemini meter's delta convention):
 * `promptDelta` (= promptTokenCount − previous round's prompt, from the caller)
 * is the NEW context this round. New tokens are billed at the rate Anthropic
 * actually charged for them — first allocated to cache-write (the auto
 * breakpoint writes the new tail), the remainder to fresh input. Everything
 * else in the prompt is the RE-SENT prefix: billed at the cache-read weight
 * every round, never again at the full input/write rate. With caching working
 * reSent == cacheRead exactly (the plan formula); on a cache miss or a
 * mid-turn re-write the prefix still costs only the read weight, so a cold
 * cache can't bill the prefix N times at full price. The first round of a
 * turn has promptDelta = whole prompt, so its input/write/read are all billed
 * at their own weights.
 */
export function geminiEquivalentTokens(
  usage: UsageRound,
  promptDelta: number,
  referenceGeminiModel: string,
): number {
  const parts = claudeParts(usage);
  const c = getPriceForModel(usage.model ?? CLAUDE_FALLBACK_MODEL);
  const g = getPriceForModel(referenceGeminiModel);
  const prompt = parts.input + parts.cacheRead + parts.cacheWrite;
  const delta = Math.min(prompt, Math.max(0, promptDelta));
  const newWrite = Math.min(parts.cacheWrite, delta);
  const newFresh = Math.min(parts.input, delta - newWrite);
  const reSent = prompt - newWrite - newFresh;
  const weighted =
    (newFresh * c.input + reSent * c.cached + newWrite * cacheWriteRate(c)) / g.input +
    (parts.output * c.output) / g.output;
  // Epsilon guards float noise (e.g. 1000.0000000002) from bumping an exact integer.
  return Math.max(0, Math.ceil(weighted - 1e-9));
}
