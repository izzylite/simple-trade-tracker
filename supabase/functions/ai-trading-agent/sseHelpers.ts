/**
 * Server-Sent Events (SSE) helpers — stream creation, event framing,
 * slash-command framing, and the multimodal function-response builder.
 *
 * Enables real-time streaming of AI responses, tool calls, and results.
 */

import { log } from '../_shared/supabase.ts';
import { isAllowedImageUrl } from './tools/analyze-image.ts';
import { encodeBase64 } from "https://deno.land/std@0.208.0/encoding/base64.ts";

/**
 * SSE Event Types
 */
export type SSEEventType =
  | 'text_chunk'      // Streaming text as it's generated
  | 'text_reset'      // Reset accumulated text (narration streamed before tool call detected)
  | 'thought_chunk'   // Intermediate AI narration during tool use
  | 'reasoning_chunk' // Gemini thought summary (chain-of-thought) — from thinkingConfig.includeThoughts
  | 'tool_call'       // Tool is being called
  | 'tool_result'     // Tool execution completed
  | 'citation'        // Citation discovered
  | 'embedded_data'   // Embedded trades/events fetched
  | 'done'            // Stream complete
  | 'error';          // Error occurred

/**
 * Create SSE event string
 */
export function createSSEEvent(event: SSEEventType, data: any): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Frame a bare slash-command turn with an explicit execute directive.
 *
 * Client-side expansion emits a `[Referenced command "Title":\n<body>\n]`
 * block (title is optional; old clients may omit it). When the user's entire
 * message body is nothing but that block (bare command invocation), wrap it
 * so Gemini treats the block content as the primary directive:
 *
 *   The user wants you to execute this command:
 *
 *   [Referenced command "Weekly Outlook":
 *   <body>
 *   ]
 *
 * Mixed messages (typed text + block) are returned unchanged — the system
 * prompt's slash-command section covers how to interpret them.
 */
export function frameBareSlashCommand(message: string): string {
  // Strict: the entire trimmed body must be one or more [Referenced command:]
  // blocks separated by `\n\n`, nothing before or after. The client emits
  // this shape only when the user invoked one or more slash commands with
  // no other typed text. Mixed messages — any user text, or any
  // [Referenced note:] block — fall through unchanged.
  //
  // The inner content uses a tempered greedy token `(?:(?!\n\n\[Referenced ).)*?`
  // (with the s-flag so `.` matches newlines) to prevent the lazy match
  // from extending past a block boundary. Without this, a message like
  // `[Referenced command:\nA\n]\n\n[Referenced note:\nB\n]` would match
  // as a single bare command whose body includes the trailing note block.
  //
  // Format constants live in src/utils/chatMentions.ts (BLOCK_OPEN_PREFIX
  // etc). If you change them there, update this regex too.
  const trimmed = message.trim();
  const bareRe =
    /^(\[Referenced command(?:\s+"[^"]*")?:\n(?:(?!\n\n\[Referenced ).)*?\n\](?:\n\n\[Referenced command(?:\s+"[^"]*")?:\n(?:(?!\n\n\[Referenced ).)*?\n\])*)$/s;
  const m = bareRe.exec(trimmed);
  if (!m) return message;
  const isMulti = /\n\n\[Referenced command/.test(m[1]);
  const directive = isMulti
    ? 'The user wants you to execute these commands in order:'
    : 'The user wants you to execute this command:';
  return `${directive}\n\n${m[1]}`;
}

/**
 * Create readable stream for SSE
 */
export function createSSEStream(): { stream: ReadableStream; writer: WritableStreamDefaultWriter } {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;

  // Native ReadableStream with controller gives us direct enqueue semantics —
  // TransformStream's internal queue was being held by the Supabase/Cloudflare
  // proxy until the whole response finished. Enqueuing on the underlying source
  // forces each chunk to flush.
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      closed = true;
    },
  });

  const wrappedWriter = {
    write: async (chunk: string) => {
      if (closed) return;
      try {
        controller.enqueue(encoder.encode(chunk));
      } catch (_err) {
        closed = true;
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        controller.close();
      } catch (_err) {
        // already closed
      }
    },
  };

  return { stream, writer: wrappedWriter as any };
}

/**
 * Send SSE event to stream
 */
export async function sendSSE(writer: WritableStreamDefaultWriter, event: SSEEventType, data: any) {
  try {
    await writer.write(createSSEEvent(event, data));
  } catch (error) {
    log(`Error sending SSE event: ${error}`, 'error');
  }
}

const IMAGE_MARKER_RE = /\[IMAGE_ANALYSIS:(https?:\/\/[^\]]+)\]/;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB — cap before base64 expansion
const IMAGE_FETCH_TIMEOUT_MS = 15_000;
const DESCRIBE_FALLBACK = 'Please describe the trade based on available context.';
const UNSUPPORTED_URL_TEXT = `Image could not be loaded (unsupported URL). ${DESCRIBE_FALLBACK}`;
const TOO_LARGE_TEXT = `Image could not be loaded (file too large). ${DESCRIBE_FALLBACK}`;
const BAD_MIME_TEXT =
  `Image could not be loaded (unsupported image format). ${DESCRIBE_FALLBACK}`;

export interface InjectedImage {
  mimeType: string;
  base64: string;
}

export interface LoadInjectedImageOptions {
  /** Byte cap on the raw (pre-base64) image. Default 10 MB. */
  maxBytes?: number;
  /** If set, only these (lower-case) MIME types are accepted; others fail. */
  allowedMimeTypes?: readonly string[];
}

export interface LoadedInjection {
  /** Text to hand the model as the tool result (marker always stripped). */
  text: string;
  /** Present only when the marker's image was fetched and passed every check. */
  image?: InjectedImage;
}

type ImageFetchOutcome =
  | { image: InjectedImage }
  | { failure: 'too_large' | 'bad_mime' | 'error' };

/**
 * Fetch one allowlisted image with the injection safety limits applied.
 * redirect:'manual' prevents fetch from silently following a redirect to a
 * private/internal URL that would bypass the hostname allowlist — a 3xx is
 * not ok (status outside 200-299) and is treated as a failure.
 * AbortSignal.timeout so a slow image cannot eat the wall-clock budget.
 */
async function fetchInjectedImage(
  url: string,
  maxBytes: number,
  allowedMimeTypes?: readonly string[],
): Promise<ImageFetchOutcome> {
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      log(`Failed to fetch image: ${res.status}`, 'error');
      return { failure: 'error' };
    }
    // Fast-fail on Content-Length before we read the body
    const clHeader = Number(res.headers.get('content-length') || 0);
    if (clHeader > maxBytes) {
      log(`Image too large (Content-Length: ${clHeader} bytes) — skipping`, 'warn');
      return { failure: 'too_large' };
    }
    let mimeType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
    if (allowedMimeTypes) {
      mimeType = mimeType.toLowerCase();
      if (!allowedMimeTypes.includes(mimeType)) {
        log(`Image MIME type not allowed (${mimeType}) — skipping`, 'warn');
        return { failure: 'bad_mime' };
      }
    }
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      log(`Image too large (actual: ${buffer.byteLength} bytes) — skipping`, 'warn');
      return { failure: 'too_large' };
    }
    return { image: { mimeType, base64: encodeBase64(new Uint8Array(buffer)) } };
  } catch (error) {
    log(`Error fetching image for injection: ${error}`, 'error');
    return { failure: 'error' };
  }
}

/**
 * Provider-neutral loader for the `[IMAGE_ANALYSIS:url]` marker emitted by
 * analyze_image. No marker → `{ text: result }` unchanged. With a marker the
 * marker line is always stripped, so the fallback text is honest — the model
 * must never see "IMAGE LOADED SUCCESSFULLY" if the image was not fetched.
 */
export async function loadInjectedImage(
  result: string,
  opts: LoadInjectedImageOptions = {},
): Promise<LoadedInjection> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`loadInjectedImage: invalid maxBytes ${maxBytes}`);
  }
  const markerMatch = result.match(IMAGE_MARKER_RE);
  if (!markerMatch) return { text: result };

  const imageUrl = markerMatch[1];
  log(`Injecting image into conversation: ${imageUrl.substring(0, 50)}...`, 'info');
  const textWithoutMarker = result.replace(/\[IMAGE_ANALYSIS:[^\]]+\]\n?/, '').trim();

  // Safety: re-validate using the same isAllowedImageUrl function as the tool
  // executor. Belt-and-suspenders: any code path that synthesises a marker
  // without going through executeAnalyzeImage is still blocked here.
  if (!isAllowedImageUrl(imageUrl)) {
    log('loadInjectedImage: blocked image URL not on allowlist', 'warn');
    return { text: UNSUPPORTED_URL_TEXT };
  }

  const outcome = await fetchInjectedImage(imageUrl, maxBytes, opts.allowedMimeTypes);
  if ('image' in outcome) {
    log('Image loaded for injection into conversation', 'info');
    return { text: textWithoutMarker, image: outcome.image };
  }
  if (outcome.failure === 'too_large') return { text: TOO_LARGE_TEXT };
  if (outcome.failure === 'bad_mime') return { text: BAD_MIME_TEXT };
  // Fetch failed — return the cleaned text (marker stripped) so the model
  // does NOT see "IMAGE LOADED SUCCESSFULLY" and hallucinate an analysis.
  return { text: `Image could not be loaded. ${textWithoutMarker}` };
}

/**
 * Build multimodal function response parts (Gemini shape).
 * Detects [IMAGE_ANALYSIS:url] markers and injects images as inline_data
 * ahead of the functionResponse.
 */
export async function buildFunctionResponseParts(
  toolName: string,
  result: string,
  callId?: string
): Promise<Array<Record<string, unknown>>> {
  const loaded = await loadInjectedImage(result);
  const parts: Array<Record<string, unknown>> = [];
  if (loaded.image) {
    parts.push({ inline_data: { mime_type: loaded.image.mimeType, data: loaded.image.base64 } });
  }
  // functionResponse with the optional id echoed back so Gemini 3 can map
  // this response to the original call (essential for parallel calls;
  // harmless when id is undefined on older models).
  const fr: Record<string, unknown> = { name: toolName, response: { result: loaded.text } };
  if (callId) fr.id = callId;
  parts.push({ functionResponse: fr });
  return parts;
}
