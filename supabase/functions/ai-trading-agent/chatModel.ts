/**
 * ChatModel — provider-neutral seam between Orion's agent loops and the LLM.
 *
 * The loops (streamingHandler, turnPostProcess, nonStreamingHandler,
 * reminderAgentLoop) own control flow — tool execution, dedup, caps, wall
 * clock, forced synthesis, billing. A ChatModel owns everything
 * provider-shaped: the transcript format, request bodies, streaming/SSE
 * emission and response parsing.
 *
 * See .planning/architecture/orion-claude-provider.md ("Chat").
 */

import { getLlmProvider, type LlmProvider, type ThinkingLevel } from '../_shared/llm/config.ts';
import type { GeminiFunctionDeclaration } from './tools.ts';
import type { ParsedFunctionCall } from './functionCallHelpers.ts';
import { createGeminiChatModel } from './geminiChatModel.ts';
import { createAnthropicChatModel } from './anthropicChatModel.ts';

/** A tool call the model asked for (name, args, provider call id). */
export type ChatCall = ParsedFunctionCall;

/** Image attached to the user's message (data URLs are injected). */
export type ChatImage = { url: string; mimeType: string };

/** Prior conversation turn as stored in ai_conversations.messages. */
export type ChatHistoryMessage = { role: string; content: string };

declare const transcriptBrand: unique symbol;

/**
 * Opaque, provider-owned conversation state for one turn. Only the ChatModel
 * that created it may read or extend it; loops treat it as a handle.
 */
export interface ChatTranscript {
  readonly [transcriptBrand]: true;
}

export interface GenerateOpts {
  system: string;
  tools: GeminiFunctionDeclaration[];
  /**
   * 'initial'      — first request of the turn, built from history + message
   *                  (+ images) given to startTranscript.
   * 'continuation' — every later request, built from the accumulated
   *                  transcript (tool rounds, appended text).
   */
  phase: 'initial' | 'continuation';
  /** Tool-calling mode. Omit for the provider default (AUTO). */
  mode?: 'AUTO' | 'NONE';
  /** Omit to fall back to the provider/env default. */
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens: number;
  /** When set, the round streams SSE events (text/thought/reasoning). */
  writer?: WritableStreamDefaultWriter;
}

export interface ChatRound {
  /** Visible (non-thought) text. Empty string when the model produced none. */
  text: string;
  /** Tool calls requested this round, in emission order. */
  calls: ChatCall[];
  /** Usage in Gemini usageMetadata shape (billing/audit read this). */
  usage?: Record<string, unknown>;
  finishReason?: string;
  /** Gemini known empty-STOP bug (no text, no calls). Gemini-only signal. */
  emptyBug?: boolean;
  /** Provider-native response payload, echoed back by appendToolRound. */
  raw: unknown;
}

export interface ToolRoundResult {
  call: ChatCall;
  result: string;
  ok: boolean;
}

export interface ChatModel {
  readonly provider: LlmProvider;
  readonly model: string;
  /** Per-turn wall-clock budget for the agent loop + post-processing. */
  readonly wallClockBudgetMs: number;
  startTranscript(
    history: ChatHistoryMessage[],
    message: string,
    images?: ChatImage[],
  ): ChatTranscript;
  generate(t: ChatTranscript, opts: GenerateOpts): Promise<ChatRound>;
  /** Append the model's tool-call turn and the matching tool results. */
  appendToolRound(
    t: ChatTranscript,
    round: ChatRound,
    results: ToolRoundResult[],
  ): Promise<void>;
  appendText(t: ChatTranscript, role: 'user' | 'assistant', text: string): void;
  /** Copy whose appends do not affect `t` (used for forced synthesis). */
  fork(t: ChatTranscript): ChatTranscript;
}

/**
 * ChatModel for the active provider (`ORION_LLM_PROVIDER`). `googleApiKey`
 * stays required on every provider (embeddings are Gemini-only); the Claude
 * client reads ANTHROPIC_API_KEY itself.
 */
export function getChatModel(googleApiKey: string): ChatModel {
  if (getLlmProvider() === 'anthropic') return createAnthropicChatModel();
  return createGeminiChatModel(googleApiKey);
}

/**
 * Name of the first secret the active provider needs but is missing, or null.
 * GOOGLE_API_KEY is always required (embeddings); ANTHROPIC_API_KEY only when
 * ORION_LLM_PROVIDER=anthropic. Throws on an invalid provider value.
 */
export function missingChatModelKey(): string | null {
  if (!Deno.env.get('GOOGLE_API_KEY')) return 'GOOGLE_API_KEY';
  if (getLlmProvider() === 'anthropic' && !Deno.env.get('ANTHROPIC_API_KEY')) {
    return 'ANTHROPIC_API_KEY';
  }
  return null;
}
