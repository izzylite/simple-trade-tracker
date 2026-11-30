/**
 * LLM provider configuration for Orion.
 *
 * Provider is chosen per call (not at import) so tests and long-lived isolates
 * see env changes. See .planning/architecture/orion-claude-provider.md.
 */

export type LlmProvider = 'gemini' | 'anthropic';

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type ClaudeEffort = 'low' | 'medium' | 'high';

/** Claude model id (server env `ANTHROPIC_MODEL`). */
export const ANTHROPIC_MODEL = Deno.env.get('ANTHROPIC_MODEL') ?? 'claude-sonnet-5-5';

/**
 * Gemini model id. MUST stay in sync with `MODEL` in
 * ai-trading-agent/agentConfig.ts (same env var, same default). Duplicated
 * because `_shared` must not import from a function directory.
 */
const GEMINI_MODEL = Deno.env.get('GEMINI_MODEL') ?? 'gemini-2.5-flash';

/** Streaming always; 32K keeps room for adaptive thinking + long answers. */
export const CLAUDE_MAX_TOKENS = 32000;

/**
 * Active provider from `ORION_LLM_PROVIDER` (default `gemini`).
 * Throws on an unknown value — a typo must not silently fall back.
 */
export function getLlmProvider(): LlmProvider {
  const raw = (Deno.env.get('ORION_LLM_PROVIDER') ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'gemini') return 'gemini';
  if (raw === 'anthropic') return 'anthropic';
  throw new Error(
    `Invalid ORION_LLM_PROVIDER "${raw}" — expected "gemini" or "anthropic"`,
  );
}

/** Model id of the active provider (for metadata / cost attribution). */
export function activeModel(): string {
  return getLlmProvider() === 'anthropic' ? ANTHROPIC_MODEL : GEMINI_MODEL;
}

/** Map Orion's Fast/Balanced/Deep thinking level to Claude `output_config.effort`. */
export function effortFor(level?: ThinkingLevel): ClaudeEffort {
  if (level === undefined) return 'medium';
  if (level === 'minimal') return 'low';
  return level;
}
