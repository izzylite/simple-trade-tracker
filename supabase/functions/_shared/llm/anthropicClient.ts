/**
 * The ONLY runtime importer of the Anthropic SDK. Builds the single Claude
 * request shape from .planning/architecture/orion-claude-provider.md
 * ("Claude API rules") and streams it.
 *
 * Never sent (each is a 400 on claude-sonnet-5-5): temperature / top_p / top_k,
 * thinking {type:"disabled"} or budget_tokens, tool_choice any/tool, assistant prefill.
 */
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { ANTHROPIC_MODEL, CLAUDE_MAX_TOKENS, type ClaudeEffort } from "./config.ts";
import type { ClaudeTool, MessageParam } from "./anthropicTranslate.ts";

export type ClaudeMessage = Anthropic.Beta.BetaMessage;
// BetaMessageStreamParams isn't re-exported from the namespace; derive it from the method.
type StreamParams = Parameters<Anthropic['beta']['messages']['stream']>[0];
type StreamEvent = Anthropic.Beta.BetaRawMessageStreamEvent;

export interface ClaudeRequest {
  /**
   * One string = one cached system block. An array = one cached block per entry
   * (put the part shared across users/requests first so it can be reused alone).
   * At most 2 entries: with the history + automatic breakpoints that is the
   * API's limit of 4 cache breakpoints.
   */
  system: string | string[];
  messages: MessageParam[];
  tools?: ClaudeTool[];
  /** 'auto' → tool_choice omitted (API default). */
  toolChoice?: 'auto' | 'none';
  effort: ClaudeEffort;
  /** Strict JSON schema (see toStrictJsonSchema) → output_config.format. */
  jsonSchema?: Record<string, unknown>;
  maxTokens?: number;
}

export interface ClaudeStreamHooks {
  onText?(delta: string): void;
  onThinking?(delta: string): void;
}

/** Minimal surface of the SDK client we use — lets tests inject a fake. */
export interface ClaudeStreamLike extends AsyncIterable<StreamEvent> {
  finalMessage(): Promise<ClaudeMessage>;
}
export interface ClaudeClientLike {
  beta: {
    messages: {
      stream(body: StreamParams, options?: { signal?: AbortSignal }): ClaudeStreamLike;
    };
  };
}

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

let client: ClaudeClientLike | null = null;

function getClient(): ClaudeClientLike {
  if (client) return client;
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY is not set (required when ORION_LLM_PROVIDER=anthropic)');
  }
  client = new Anthropic({ apiKey });
  return client;
}

/** Test hook: inject a fake client (pass null to reset to the lazy real client). */
export function __setClientForTests(fake: ClaudeClientLike | null): void {
  client = fake;
}

const MAX_SYSTEM_BLOCKS = 2;

/** System text → cached text blocks (empty parts dropped). */
function systemBlocks(system: string | string[]): NonNullable<StreamParams['system']> {
  const parts = (Array.isArray(system) ? system : [system]).filter((p) => p.length > 0);
  if (parts.length > MAX_SYSTEM_BLOCKS) {
    const got = parts.length;
    throw new Error(`streamClaude: at most ${MAX_SYSTEM_BLOCKS} system blocks (got ${got})`);
  }
  return parts.map((text) => ({
    type: 'text' as const,
    text,
    cache_control: { type: 'ephemeral' as const },
  }));
}

/** Build the exact request body sent to `client.beta.messages.stream`. */
function buildClaudeRequest(req: ClaudeRequest): StreamParams {
  const outputConfig: NonNullable<StreamParams['output_config']> = { effort: req.effort };
  if (req.jsonSchema) outputConfig.format = { type: 'json_schema', schema: req.jsonSchema };

  const body: StreamParams = {
    model: ANTHROPIC_MODEL,
    max_tokens: req.maxTokens ?? CLAUDE_MAX_TOKENS,
    system: systemBlocks(req.system),
    cache_control: { type: 'ephemeral' },
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: outputConfig,
    messages: req.messages,
    betas: [FALLBACK_BETA],
    fallbacks: 'default',
  };
  if (req.tools && req.tools.length > 0) body.tools = req.tools;
  if (req.toolChoice === 'none') body.tool_choice = { type: 'none' };
  return body;
}

function forwardDelta(event: StreamEvent, hooks?: ClaudeStreamHooks): void {
  if (!hooks || event.type !== 'content_block_delta') return;
  const d = event.delta;
  if (d.type === 'text_delta') hooks.onText?.(d.text);
  else if (d.type === 'thinking_delta') hooks.onThinking?.(d.thinking);
}

/** Re-throw SDK API errors as `Anthropic API error: <status> - <body>` (original as cause). */
function wrapError(err: unknown): unknown {
  if (!(err instanceof Anthropic.APIError)) return err;
  const status = err.status ?? 'no-status';
  const body = err.error ? JSON.stringify(err.error) : err.message;
  return new Error(`Anthropic API error: ${status} - ${body}`, { cause: err });
}

/**
 * Stream one Claude request. Text / thinking deltas go to hooks as they
 * arrive; resolves with the final assembled message (check `stop_reason`,
 * incl. 'refusal', before reading content).
 */
export async function streamClaude(
  req: ClaudeRequest,
  hooks?: ClaudeStreamHooks,
  signal?: AbortSignal,
): Promise<ClaudeMessage> {
  const body = buildClaudeRequest(req);
  try {
    const stream = getClient().beta.messages.stream(body, signal ? { signal } : undefined);
    for await (const event of stream) forwardDelta(event, hooks);
    return await stream.finalMessage();
  } catch (err) {
    throw wrapError(err);
  }
}
