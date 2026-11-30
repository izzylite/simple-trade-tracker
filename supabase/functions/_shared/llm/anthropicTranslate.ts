/**
 * Pure translation helpers between Orion's (Gemini-shaped) data and the Claude
 * Messages API. Type-only SDK import — the runtime SDK lives in
 * anthropicClient.ts. See .planning/architecture/orion-claude-provider.md.
 */
import type Anthropic from "npm:@anthropic-ai/sdk@1.14.0";

export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlock = Anthropic.Beta.BetaContentBlock;
export type ClaudeTool = Anthropic.Beta.BetaTool;
export type ClaudeUsage = Anthropic.Beta.BetaUsage;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type ImageBlockParam = Anthropic.Beta.BetaImageBlockParam;
type ToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;

export type ClaudeImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

/**
 * Structural mirror of ai-trading-agent/tools/types.ts GeminiFunctionDeclaration
 * (`_shared` must not import from a function directory).
 */
export interface FunctionDeclarationLike {
  name: string;
  description: string;
  parameters: { type: string; properties: Record<string, unknown>; required?: string[] };
}

export interface HistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ToolResultInput {
  id: string;
  name: string;
  result: string;
  ok: boolean;
  image?: { mediaType: ClaudeImageMediaType; base64: string };
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** Gemini-shaped usageMetadata so meter/gate/audit code stays provider-agnostic. */
export interface NormalizedUsage {
  promptTokenCount: number;
  cachedContentTokenCount: number;
  candidatesTokenCount: number;
  thoughtsTokenCount: number;
  totalTokenCount: number;
  cacheCreationTokenCount: number;
  model: string;
}

export type NormalizedStop = 'STOP' | 'MAX_TOKENS' | 'REFUSAL' | 'TOOL_USE' | string;

const STUB_USER_TURN = '(conversation continued)';
const DATA_URL_RE = /^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/s;

/** Gemini function declarations → Claude tool definitions (order preserved for caching). */
export function toClaudeTools(decls: FunctionDeclarationLike[]): ClaudeTool[] {
  return decls.map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: d.parameters as ClaudeTool['input_schema'],
  }));
}

/** Parse an image data URL; null for unsupported types or malformed input. */
export function parseImageDataUrl(url: string): ImageBlockParam | null {
  const m = DATA_URL_RE.exec(url);
  if (!m) return null;
  return {
    type: 'image',
    source: { type: 'base64', media_type: m[1] as ClaudeImageMediaType, data: m[2] },
  };
}

/** Collapse consecutive same-role turns; drop empty assistant turns (API rejects them). */
function mergeTurns(turns: HistoryTurn[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const t of turns) {
    if (t.role === 'assistant' && t.content.trim() === '') continue;
    const last = out[out.length - 1];
    if (last && last.role === t.role) {
      last.content = joinText(last.content, t.content);
    } else {
      out.push({ role: t.role, content: t.content });
    }
  }
  return out;
}

function joinText(a: string, b: string): string {
  if (a.trim() === '') return b;
  if (b.trim() === '') return a;
  return `${a}\n\n${b}`;
}

/**
 * Chat history + new user message (+ optional data-URL images) → Claude messages.
 * Guarantees: first message is `user`, roles alternate, no empty text content,
 * images precede the text in the final user message.
 */
export function historyToMessages(
  history: HistoryTurn[],
  message: string,
  images?: string[],
): MessageParam[] {
  const turns = mergeTurns([...history, { role: 'user', content: message }]);
  if (turns[0].role === 'assistant') turns.unshift({ role: 'user', content: STUB_USER_TURN });

  const imageBlocks = (images ?? [])
    .map(parseImageDataUrl)
    .filter((b): b is ImageBlockParam => b !== null);

  return turns.map((t, i): MessageParam => {
    const isFinal = i === turns.length - 1;
    if (t.role === 'assistant') return { role: 'assistant', content: t.content };
    const placeholder = isFinal && imageBlocks.length > 0 ? '[image]' : '(empty)';
    const text = t.content.trim() === '' ? placeholder : t.content;
    if (!isFinal || imageBlocks.length === 0) return { role: 'user', content: text };
    const content: ContentBlockParam[] = [...imageBlocks, { type: 'text', text }];
    return { role: 'user', content };
  });
}

/** One user message carrying a tool_result for every tool_use of the round. */
export function toolResultMessage(results: ToolResultInput[]): MessageParam {
  const blocks: ToolResultBlockParam[] = results.map((r) => {
    const text = r.result === '' ? '(empty)' : r.result;
    const block: ToolResultBlockParam = {
      type: 'tool_result',
      tool_use_id: r.id,
      content: r.image
        ? [
          { type: 'text', text },
          {
            type: 'image',
            source: { type: 'base64', media_type: r.image.mediaType, data: r.image.base64 },
          },
        ]
        : text,
    };
    if (!r.ok) block.is_error = true;
    return block;
  });
  return { role: 'user', content: blocks };
}

/** tool_use blocks → provider-neutral calls. */
export function extractCalls(content: ContentBlock[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const b of content) {
    if (b.type !== 'tool_use') continue;
    const args = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<
      string,
      unknown
    >;
    calls.push({ id: b.id, name: b.name, args });
  }
  return calls;
}

/** Concatenated visible text (thinking blocks excluded). */
export function extractText(content: ContentBlock[]): string {
  let text = '';
  for (const b of content) if (b.type === 'text') text += b.text;
  return text;
}

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Keywords whose values are data, not sub-schemas — copied without rewriting. */
const VERBATIM_KEYS = new Set(['enum', 'const', 'required', 'default', 'examples']);

function strictNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictNode);
  if (!isObj(node)) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'properties' && isObj(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, strictNode(pv)]));
    } else if (VERBATIM_KEYS.has(k)) {
      out[k] = structuredClone(v);
    } else {
      out[k] = strictNode(v);
    }
  }
  if (out.type === 'object') {
    out.additionalProperties = false;
    if (!isObj(out.properties)) out.properties = {};
    if (!Array.isArray(out.required)) out.required = Object.keys(out.properties as Json);
  }
  return out;
}

/**
 * Deep-copied schema made valid for Claude structured outputs: every object
 * (root, nested properties, array items, anyOf/allOf/$defs members) gets
 * `additionalProperties: false`; an object without `required` gets all its
 * properties listed (an explicit `required` is kept — optional fields are legal).
 */
export function toStrictJsonSchema(schema: Json): Json {
  return strictNode(structuredClone(schema)) as Json;
}

/** Claude usage → Gemini-shaped usageMetadata (plan §"Normalised Claude usage"). */
export function normalizeUsage(usage: ClaudeUsage, model: string): NormalizedUsage {
  const input = usage.input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const prompt = input + cacheRead + cacheCreation;
  return {
    promptTokenCount: prompt,
    cachedContentTokenCount: cacheRead,
    candidatesTokenCount: output,
    thoughtsTokenCount: 0,
    totalTokenCount: prompt + output,
    cacheCreationTokenCount: cacheCreation,
    model,
  };
}

/** Claude stop_reason → Gemini-style finishReason. Unknown values pass through upper-cased. */
export function normalizeStop(stop: string | null | undefined): NormalizedStop {
  switch (stop) {
    case 'end_turn':
    case 'stop_sequence':
      return 'STOP';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'MAX_TOKENS';
    case 'refusal':
      return 'REFUSAL';
    case 'tool_use':
      return 'TOOL_USE';
    case null:
    case undefined:
      return 'UNKNOWN';
    default:
      return stop.toUpperCase();
  }
}
