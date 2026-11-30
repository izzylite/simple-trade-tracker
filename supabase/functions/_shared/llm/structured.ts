/**
 * One-shot structured-JSON generation on the active LLM provider.
 * See .planning/architecture/orion-claude-provider.md (Phase 4).
 *
 * gemini    → `_shared/gemini.ts callGemini` with exactly the params the
 *             callers passed before this helper existed (request bodies are
 *             pinned by _shared/gemini.golden.test.ts).
 * anthropic → `streamClaude` with `output_config.format` (strict schema),
 *             tool_choice none, low effort by default.
 */
import { callGemini } from '../gemini.ts';
import { getLlmProvider, type ClaudeEffort } from './config.ts';
import { streamClaude, type ClaudeMessage } from './anthropicClient.ts';
import { extractText, normalizeUsage, toStrictJsonSchema } from './anthropicTranslate.ts';
import type { NormalizedUsage } from './anthropicTranslate.ts';

export interface StructuredJsonParams {
  system: string;
  prompt: string;
  /** Gemini-style JSON schema (made strict for Claude automatically). */
  schema: Record<string, unknown>;
  /**
   * Gemini `maxOutputTokens` (callGemini default 8192 when omitted). Not
   * applied to Claude: adaptive thinking counts against `max_tokens`, so a
   * small cap there truncates the JSON — Claude uses CLAUDE_MAX_TOKENS.
   */
  maxOutputTokens?: number;
  /** Claude `output_config.effort` (default 'low' — one-shot extraction). */
  effort?: ClaudeEffort;
}

export interface StructuredJsonResult {
  /** Raw JSON text (callers parse + validate). */
  text: string;
  /** Gemini usageMetadata, or Claude usage normalised to the same shape. */
  usage?: Record<string, unknown> | NormalizedUsage;
}

/**
 * Throw on Claude stop reasons whose content must not be used: a refusal has
 * no answer, and max_tokens means the JSON / tool calls may be truncated.
 */
export function assertUsableClaudeStop(msg: ClaudeMessage, label: string): void {
  if (msg.stop_reason === 'refusal') {
    throw new Error(`${label}: Claude refused the request (stop_reason=refusal)`);
  }
  if (msg.stop_reason === 'max_tokens') {
    throw new Error(`${label}: Claude output truncated (stop_reason=max_tokens)`);
  }
}

export async function generateStructuredJson(
  params: StructuredJsonParams,
): Promise<StructuredJsonResult> {
  if (getLlmProvider() === 'anthropic') return await generateWithClaude(params);
  const result = await callGemini({
    systemInstruction: params.system,
    contents: [{ role: 'user', parts: [{ text: params.prompt }] }],
    responseSchema: params.schema,
    maxOutputTokens: params.maxOutputTokens,
  });
  return { text: result.text, usage: result.usageMetadata };
}

async function generateWithClaude(params: StructuredJsonParams): Promise<StructuredJsonResult> {
  const msg = await streamClaude({
    system: params.system,
    messages: [{ role: 'user', content: params.prompt }],
    toolChoice: 'none',
    effort: params.effort ?? 'low',
    jsonSchema: toStrictJsonSchema(params.schema),
  });
  assertUsableClaudeStop(msg, 'generateStructuredJson');
  return { text: extractText(msg.content), usage: normalizeUsage(msg.usage, msg.model) };
}
