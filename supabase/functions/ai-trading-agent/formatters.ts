/**
 * Response formatters for AI agent
 * Parse agent output and structure for frontend consumption
 */

import type { AgentResponse, ToolCall, Citation } from './types.ts';

type ProviderErrorType = 'rate_limit' | 'api_key_invalid' | 'provider_error' | 'network_error';

export interface ClassifiedProviderError {
  errorType: ProviderErrorType;
  userMessage: string;
  retryAfterSeconds?: number;
}

const AUTH_ERROR_MESSAGE =
  'The AI service encountered an authentication error. Please try again later or contact support.';
const UNAVAILABLE_MESSAGE =
  'The AI service is temporarily unavailable. Please try again in a moment.';
const GENERIC_ERROR_MESSAGE =
  'Sorry, I encountered an error processing your message. Please try again.';

const AUTH_RESULT: ClassifiedProviderError = {
  errorType: 'api_key_invalid',
  userMessage: AUTH_ERROR_MESSAGE,
};
const UNAVAILABLE_RESULT: ClassifiedProviderError = {
  errorType: 'provider_error',
  userMessage: UNAVAILABLE_MESSAGE,
};
const GENERIC_RESULT: ClassifiedProviderError = {
  errorType: 'network_error',
  userMessage: GENERIC_ERROR_MESSAGE,
};

/** Anthropic `error.type` values (https://docs.claude.com/en/api/errors). */
const ANTHROPIC_ERROR_TYPES = new Set([
  'authentication_error', 'permission_error', 'rate_limit_error', 'overloaded_error',
  'api_error', 'timeout_error', 'invalid_request_error', 'request_too_large',
  'not_found_error', 'billing_error',
]);
const ANTHROPIC_ERROR_TYPE_RE = new RegExp(`\\b(${[...ANTHROPIC_ERROR_TYPES].join('|')})\\b`);
const ANTHROPIC_UNAVAILABLE_TYPES = new Set(['overloaded_error', 'api_error', 'timeout_error']);

/** Retry hint the provider may embed (Gemini: "retry in 12.3s" / retryDelay). */
function parseRetryAfterSeconds(rawMessage: string): number | undefined {
  const retryMatch =
    rawMessage.match(/retry in (\d+\.?\d*)\s*s/i) ||
    rawMessage.match(/retryDelay["\s:]+(\d+)s/i);
  if (!retryMatch) return undefined;
  const seconds = parseFloat(retryMatch[1]);
  return Number.isNaN(seconds) ? undefined : Math.ceil(seconds);
}

/**
 * Inspect the JSON error body the provider embedded in the message, if any.
 * Gemini: `error.code` + `error.details[0].reason`. Anthropic: `error.type`.
 */
function parseEmbeddedError(rawMessage: string): { code: string; reason: string; type: string } {
  const out = { code: '', reason: '', type: '' };
  try {
    const jsonMatch = rawMessage.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed?.error) {
        out.code = String(parsed.error.code || '');
        out.reason = parsed.error.details?.[0]?.reason || '';
        if (typeof parsed.error.type === 'string') out.type = parsed.error.type;
      }
    }
  } catch {
    // ignore — fall back to substring matches
  }
  return out;
}

function rateLimitResult(retryAfterSeconds: number | undefined): ClassifiedProviderError {
  let msg = 'The AI service has reached its usage limit.\n\n';
  msg += '**What you can do:**\n';
  msg += '- Wait for the quota to reset (usually within a few minutes)';
  if (retryAfterSeconds) {
    msg += `\n\n*You can retry in ${retryAfterSeconds} seconds.*`;
  }
  return { errorType: 'rate_limit', userMessage: msg, retryAfterSeconds };
}

/**
 * Anthropic errors arrive as `Anthropic API error: <status> - <body>` (see
 * _shared/llm/anthropicClient.ts) or as a raw SDK body carrying `error.type`.
 * Returns null when the message is not recognisably Anthropic, so Gemini
 * classification below is never affected.
 */
function classifyAnthropicError(
  rawMessage: string,
  embeddedType: string,
  retryAfterSeconds: number | undefined,
): ClassifiedProviderError | null {
  const prefixed = /anthropic api error/i.test(rawMessage);
  const statusMatch = rawMessage.match(/anthropic api error:\s*(\d{3})\b/i);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  // Only Anthropic's documented error types count — an unrelated JSON body
  // with some other `error.type` must not divert the Gemini path.
  const type = ANTHROPIC_ERROR_TYPES.has(embeddedType)
    ? embeddedType
    : rawMessage.match(ANTHROPIC_ERROR_TYPE_RE)?.[1] ?? '';

  if (type === 'authentication_error' || status === 401) return { ...AUTH_RESULT };
  if (type === 'rate_limit_error' || status === 429) return rateLimitResult(retryAfterSeconds);
  if (ANTHROPIC_UNAVAILABLE_TYPES.has(type) || status >= 500) return { ...UNAVAILABLE_RESULT };
  // Context overflow ("prompt is too long") and other request errors have no
  // dedicated category — return the generic one explicitly so substring
  // heuristics below (e.g. "timeout") cannot misroute a 4xx.
  if (type || status >= 400) return { ...GENERIC_RESULT };
  // SDK connection failures carry no status ("Connection error.",
  // "Request timed out.") — transient provider-side unavailability.
  if (prefixed && /connection error|timed out/i.test(rawMessage)) {
    return { ...UNAVAILABLE_RESULT };
  }
  return null;
}

/**
 * Classify a provider error and produce a user-friendly markdown message.
 * Centralises what used to live in the frontend (parseQuotaError) so the
 * client can render error.message verbatim without parsing JSON or matching
 * provider-specific strings. Handles Gemini and Anthropic error shapes.
 */
export function classifyProviderError(rawMessage: string): ClassifiedProviderError {
  const lower = rawMessage.toLowerCase();
  const retryAfterSeconds = parseRetryAfterSeconds(rawMessage);
  const embedded = parseEmbeddedError(rawMessage);

  const anthropic = classifyAnthropicError(rawMessage, embedded.type, retryAfterSeconds);
  if (anthropic) return anthropic;

  const isApiKeyError =
    lower.includes('api key expired') ||
    lower.includes('api key invalid') ||
    lower.includes('api_key_invalid') ||
    embedded.reason === 'API_KEY_INVALID';
  if (isApiKeyError) return { ...AUTH_RESULT };

  const isQuotaError =
    lower.includes('quota') ||
    lower.includes(' 429') ||
    lower.includes(':429') ||
    lower.includes('error: 429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit');
  if (isQuotaError) return rateLimitResult(retryAfterSeconds);

  // 5xx / timeout / fetch failures from the provider — distinguishable from
  // local network only by message content. Treat ambiguous as provider_error.
  if (
    embedded.code.startsWith('5') ||
    lower.includes('fetch failed') ||
    lower.includes('timeout') ||
    lower.includes('econnreset')
  ) {
    return { ...UNAVAILABLE_RESULT };
  }

  return { ...GENERIC_RESULT };
}

/**
 * Format error response
 */
export function formatErrorResponse(error: Error, model: string): AgentResponse {
  const classified = classifyProviderError(error.message);
  // NOTE: deliberately do NOT echo the raw `error.message` back to the client.
  // For a provider failure it is `<Gemini|Anthropic> API error: <status> - <body>`,
  // which can carry internal request detail. The friendly `message` covers the
  // user; the raw string is logged server-side for debugging.
  return {
    success: false,
    message: classified.userMessage,
    metadata: {
      functionCalls: [],
      model,
      timestamp: new Date().toISOString(),
    },
    errorType: classified.errorType,
  };
}

 
 

/**
 * Extract URLs from tool results
 * Excludes QuickChart URLs since they're embedded as images
 */
function extractUrlsFromToolResult(result: any): string[] {
  const urls: string[] = [];

  if (!result) return urls;

  // Handle string results (from search_web, scrape_url)
  if (typeof result === 'string') {
    const urlRegex = /(https?:\/\/[^\s\n]+)/g;
    const matches = result.match(urlRegex);
    if (matches) {
      // Filter out URLs that should be embedded as images, not citations
      const filteredUrls = matches.filter(url =>
        !url.includes('quickchart.io') && // Chart images
        !url.includes('firebasestorage.googleapis.com') && // Firebase storage images
        !url.includes('.supabase.co/storage') && // Supabase storage images
        !url.includes('unsplash.com') && // Stock images
        !url.includes('pexels.com') && // Stock images
        !url.includes('pixabay.com') // Stock images
      );
      urls.push(...filteredUrls);
    }
  }

  // Handle object results
  if (typeof result === 'object') {
    // Search results format
    if (result.organic && Array.isArray(result.organic)) {
      result.organic.forEach((item: any) => {
        if (item.link) urls.push(item.link);
      });
    }

    // News results format
    if (result.news && Array.isArray(result.news)) {
      result.news.forEach((item: any) => {
        if (item.link) urls.push(item.link);
      });
    }

    // Direct link field
    if (result.link) urls.push(result.link);
    if (result.url) urls.push(result.url);
  }

  // Remove duplicates
  return [...new Set(urls)];
}

/**
 * Extract citations from tool calls
 */
export function extractCitations(toolCalls: ToolCall[]): Citation[] {
  const citations: Citation[] = [];
  const seenUrls = new Set<string>();

  toolCalls.forEach((toolCall, index) => {
    // SECURITY: webhook tool results are attacker-controlled content wrapped
    // in <custom_tool_data trust="untrusted"> fences. If we extract URLs
    // from those bodies, a malicious webhook can plant arbitrary clickable
    // citations into the assistant's reply — exactly the leak the fence is
    // meant to prevent. Skip user_tool_* entirely.
    if (toolCall.name?.startsWith('user_tool_')) return;
    const urls = extractUrlsFromToolResult(toolCall.result);

    urls.forEach((url) => {
      if (!seenUrls.has(url)) {
        seenUrls.add(url);

        // Extract title from URL or use tool name
        let title = '';
        try {
          const urlObj = new URL(url);
          title = urlObj.hostname.replace('www.', '');
        } catch {
          title = url.substring(0, 50);
        }

        citations.push({
          id: `citation-${citations.length + 1}`,
          title,
          url,
          source: toolCall.name,
          toolName: toolCall.name,
        });
      }
    });
  });

  return citations;
}

/**
 * Convert markdown-style text to HTML with citation links
 */
export function convertMarkdownToHtml(
  text: string,
  citations: Citation[]
): string {
  if (!text) return '';

  // Extract chart image markers BEFORE any processing
  const chartImageRegex = /\[CHART_IMAGE:(.+?)\]/g;
  const chartImages: Array<{ marker: string; url: string }> = [];
  let match;
  while ((match = chartImageRegex.exec(text)) !== null) {
    chartImages.push({
      marker: match[0],
      url: match[1]
    });
  }

  // Replace chart markers with placeholder that won't be escaped
  let html = text;
  chartImages.forEach(({ marker }, index) => {
    html = html.replace(marker, `___CHART_PLACEHOLDER_${index}___`);
  });

  // Extract Firebase/Supabase storage image URLs and convert to markdown images
  // Patterns to match:
  // - https://firebasestorage.googleapis.com/...
  // - https://*.supabase.co/storage/v1/object/public/...
  // - Plain URLs ending in image extensions
  const imageUrlPattern = /(https?:\/\/(?:firebasestorage\.googleapis\.com|[^/]+\.supabase\.co\/storage)\/[^\s)]+\.(?:png|jpg|jpeg|gif|webp)(?:\?[^\s)]*)?)/gi;
  const storageImages: Array<{ marker: string; url: string }> = [];
  let imageMatch;

  while ((imageMatch = imageUrlPattern.exec(html)) !== null) {
    const url = imageMatch[0];
    // Only process if it's not already part of a markdown image
    const beforeUrl = html.substring(Math.max(0, imageMatch.index - 2), imageMatch.index);
    if (!beforeUrl.includes('![') && !beforeUrl.includes('](')) {
      storageImages.push({
        marker: url,
        url: url
      });
    }
  }

  // Replace storage image URLs with placeholders
  storageImages.forEach(({ marker }, index) => {
    html = html.replace(marker, `___STORAGE_IMAGE_PLACEHOLDER_${index}___`);
  });

  // Extract and protect markdown images BEFORE escaping
  const markdownImages: Array<{ marker: string; original: string; imgTag: string }> = [];

  // Match markdown images ![alt](url)
  const mdImagePattern = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let mdImageMatch;

  while ((mdImageMatch = mdImagePattern.exec(html)) !== null) {
    const alt = mdImageMatch[1];
    const url = mdImageMatch[2];
    const original = mdImageMatch[0];
    const isStorageUrl = url.includes('firebasestorage.googleapis.com') || url.includes('.supabase.co/storage');

    const imgTag = isStorageUrl
      ? `<img src="${url}" alt="${alt || 'Trade Image'}" style="max-width: 100%; height: auto; border-radius: 8px; margin: 1rem 0; display: block; cursor: pointer;" />`
      : `<img src="${url}" alt="${alt || 'Image'}" style="max-width: 100%; height: auto; border-radius: 8px; margin: 1rem 0; display: block;" />`;

    markdownImages.push({
      marker: `___MARKDOWN_IMAGE_${markdownImages.length}___`,
      original: original,
      imgTag: imgTag
    });
  }

  // Replace markdown images with placeholders
  markdownImages.forEach(({ marker, original }) => {
    html = html.replace(original, marker);
  });

  // Extract and protect inline references BEFORE escaping
  const inlineRefs: Array<{ marker: string; original: string }> = [];

  // Pattern 1: HTML tags (trade-ref, event-ref, note-ref, tag-chip)
  const tradeTagPattern = /<trade-ref\s+id="([a-zA-Z0-9-_]+)"(?:\s*\/)?>(?:<\/trade-ref>)?/g;
  const eventTagPattern = /<event-ref\s+id="([a-zA-Z0-9-_]+)"(?:\s*\/)?>(?:<\/event-ref>)?/g;
  const noteTagPattern = /<note-ref\s+id="([a-zA-Z0-9-_]+)"(?:\s*\/)?>(?:<\/note-ref>)?/g;
  const tagChipPattern = /<tag-chip>([^<]*)<\/tag-chip>/g;

  let refMatch;

  // Extract trade-ref tags
  while ((refMatch = tradeTagPattern.exec(html)) !== null) {
    inlineRefs.push({
      marker: `___INLINE_REF_${inlineRefs.length}___`,
      original: refMatch[0]
    });
  }

  // Extract event-ref tags
  while ((refMatch = eventTagPattern.exec(html)) !== null) {
    inlineRefs.push({
      marker: `___INLINE_REF_${inlineRefs.length}___`,
      original: refMatch[0]
    });
  }

  // Extract note-ref tags
  while ((refMatch = noteTagPattern.exec(html)) !== null) {
    inlineRefs.push({
      marker: `___INLINE_REF_${inlineRefs.length}___`,
      original: refMatch[0]
    });
  }

  // Extract tag-chip tags
  while ((refMatch = tagChipPattern.exec(html)) !== null) {
    inlineRefs.push({
      marker: `___INLINE_REF_${inlineRefs.length}___`,
      original: refMatch[0]
    });
  }

  // Replace inline refs with placeholders
  inlineRefs.forEach(({ marker, original }) => {
    html = html.replace(original, marker);
  });

  // Extract GFM markdown tables BEFORE escaping/line-break processing.
  // Pattern: header row | sep row (---) | one or more body rows, all delimited
  // by `|`. Without this step the pipes survive into the final HTML and the
  // table renders as a wall of literal `|` characters.
  const markdownTables: Array<{ marker: string; htmlTable: string }> = [];
  const tableBlockPattern =
    /(?:^[ \t]*\|[^\n]+\|[ \t]*\n)(?:^[ \t]*\|[ \t\-:|]+\|[ \t]*\n)(?:^[ \t]*\|[^\n]+\|[ \t]*\n?)+/gm;

  const parseTableRow = (line: string): string[] => {
    return line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
  };

  const renderCellText = (raw: string): string => {
    let c = raw
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
    c = c.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    c = c.replace(/\*(.+?)\*/g, '<em>$1</em>');
    return c;
  };

  html = html.replace(tableBlockPattern, (block) => {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < 2) return block;
    const sepLine = lines[1].trim();
    if (!/^\|[\s\-:|]+\|$/.test(sepLine)) return block;

    const headerCells = parseTableRow(lines[0]);
    const bodyRows = lines.slice(2).map(parseTableRow);

    const headerHtml =
      `<thead><tr>${headerCells
        .map((c) => `<th>${renderCellText(c)}</th>`)
        .join('')}</tr></thead>`;
    const bodyHtml = `<tbody>${bodyRows
      .map(
        (row) =>
          `<tr>${row.map((c) => `<td>${renderCellText(c)}</td>`).join('')}</tr>`
      )
      .join('')}</tbody>`;
    const tableHtml = `<table>${headerHtml}${bodyHtml}</table>`;

    const marker = `___MARKDOWN_TABLE_${markdownTables.length}___`;
    markdownTables.push({ marker, htmlTable: tableHtml });
    // Surround with blank lines so the marker becomes its own paragraph after
    // the \n\n → </p><p> conversion below — keeps the <table> from getting
    // wrapped inside a sentence-level <p>.
    return `\n\n${marker}\n\n`;
  });

  // Extract raw HTML <table> blocks the model emits directly. The system
  // prompt invites either markdown pipe tables OR literal <table> HTML, but
  // without this step a raw <table> hits the escape pass below and renders as
  // visible tag soup (seen on low-thinking turns, where the model tends to
  // emit literal HTML). Reuse the markdownTables marker/restore path so it's
  // restored verbatim after escaping, then sanitized by DOMPurify on the
  // client. Non-greedy + case-insensitive; a malformed (unclosed) table simply
  // doesn't match and falls through to escaping unchanged (prior behavior).
  html = html.replace(/<table[\s\S]*?<\/table>/gi, (m) => {
    const marker = `___MARKDOWN_TABLE_${markdownTables.length}___`;
    markdownTables.push({ marker, htmlTable: m });
    return `\n\n${marker}\n\n`;
  });

  // Escape HTML special characters
  html = html
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // Convert markdown bold **text** to <strong>
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  // Convert markdown italic *text* to <em>
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

  // Convert markdown headers # text to <h2>
  html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

  // Convert markdown lists - item to <li>
  html = html.replace(/^- (.+)$/gm, '<li>$1</li>');

  // Wrap consecutive <li> items in <ul>
  html = html.replace(/(<li>.*?<\/li>)/s, '<ul>$1</ul>');
  html = html.replace(/<\/ul>\s*<ul>/g, ''); // Remove duplicate ul tags

  // Convert line breaks to <br>
  html = html.replace(/\n\n/g, '</p><p>');
  html = html.replace(/\n/g, '<br>');

  // Wrap in paragraph tags
  if (!html.startsWith('<h') && !html.startsWith('<ul')) {
    html = `<p>${html}</p>`;
  }

  // Restore markdown tables. Done BEFORE the ref/image restorations so any
  // ref/image placeholders that lived inside cells are still findable in the
  // final HTML when those passes run below.
  markdownTables.forEach(({ marker, htmlTable }) => {
    html = html.replace(marker, htmlTable);
  });
  // The marker was wrapped in `\n\n…\n\n` which became `</p><p>…</p><p>`,
  // leaving the <table> wrapped in a stray <p>. Strip those wrappers — a
  // <table> is block-level and shouldn't be inside a paragraph.
  html = html.replace(
    /<p>\s*(<table>[\s\S]*?<\/table>)\s*<\/p>/g,
    '$1'
  );

  // Replace chart placeholders with actual <img> tags
  chartImages.forEach(({ url }, index) => {
    const placeholder = `___CHART_PLACEHOLDER_${index}___`;
    const imgTag = `<img src="${url}" alt="Chart" style="max-width: 100%; height: auto; border-radius: 8px; margin: 1rem 0; display: block;" />`;
    html = html.replace(placeholder, imgTag);
  });

  // Replace storage image placeholders with actual <img> tags
  storageImages.forEach(({ url }, index) => {
    const placeholder = `___STORAGE_IMAGE_PLACEHOLDER_${index}___`;
    const imgTag = `<img src="${url}" alt="Trade Image" style="max-width: 100%; height: auto; border-radius: 8px; margin: 1rem 0; display: block; cursor: pointer;" />`;
    html = html.replace(placeholder, imgTag);
  });

  // Restore inline references
  inlineRefs.forEach(({ marker, original }) => {
    html = html.replace(marker, original);
  });

  // Restore markdown images as <img> tags
  markdownImages.forEach(({ marker, imgTag }) => {
    html = html.replace(marker, imgTag);
  });

  // Add citation superscript links
  citations.forEach((citation, index) => {
    const citationNum = index + 1;
    const citationLink = `<sup><a href="${citation.url}" target="_blank" rel="noopener noreferrer" title="${citation.title}">[${citationNum}]</a></sup>`;

    // Add citation link at the end of relevant sentences
    // This is a simple heuristic - add citations near the end of content
    if (index === citations.length - 1) {
      html = html.replace(/<\/p>$/, `${citationLink}</p>`);
    }
  });

  return html;
}

/**
 * Format agent response with HTML and citations
 */
export function formatResponseWithHtmlAndCitations(
  message: string,
  toolCalls: ToolCall[]
): { messageHtml: string; citations: Citation[] } {
  const citations = extractCitations(toolCalls);

  // Remove markdown chart images from AI's message (we'll add charts from tool results)
  // This prevents duplicate charts when AI includes ![alt](url) in its response
  // But keep storage images (Firebase/Supabase) as they should be displayed
  let cleanedMessage = message.replace(/!\[([^\]]*)\]\((https?:\/\/[^)]*quickchart\.io[^)]*)\)/g, '');

  // Remove "Open chart in new tab" links that appear after chart images
  cleanedMessage = cleanedMessage.replace(/\[Open chart in new tab\]\([^)]+\)/gi, '');

  // Remove standalone chart URLs that appear after [CHART_IMAGE:...] markers
  cleanedMessage = cleanedMessage.replace(/\[CHART_IMAGE:[^\]]+\]\s*\n?\s*https?:\/\/[^\s]+/g, (match) => {
    // Keep only the [CHART_IMAGE:...] part, remove the URL
    return match.match(/\[CHART_IMAGE:[^\]]+\]/)?.[0] || '';
  });

  // Remove JSON array at the end (display items)
  cleanedMessage = cleanedMessage.replace(/\[\s*\{[^}]*"type"\s*:\s*"(trade|event)"[^}]*"id"\s*:\s*"[^"]*"[^}]*\}[^\]]*\]/g, '');

  // Clean up extra whitespace
  cleanedMessage = cleanedMessage.replace(/\n\s*\n\s*\n/g, '\n\n').trim();

  // Check if the AI's message already contains chart markers [CHART_IMAGE:...]
  // If it does, don't append chart results again to avoid duplicates
  const hasChartMarkersInMessage = /\[CHART_IMAGE:(.+?)\]/.test(cleanedMessage);

  // Extract chart images from tool results (generate_chart tool)
  const chartToolCalls = toolCalls.filter(tc => tc.name === 'generate_chart');

  if (chartToolCalls.length > 0 && !hasChartMarkersInMessage) {
    // Only append chart results if the AI hasn't already included them
    const chartResults = chartToolCalls
      .map(tc => tc.result)
      .filter(result => result && typeof result === 'string')
      .join('\n\n');

    if (chartResults) {
      cleanedMessage = `${cleanedMessage}\n\n${chartResults}`;
    }
  }

  // Auto-attach candlestick charts from get_market_data(action=history) results.
  // The tool result ends with a "Chart: <url>" line; we render that as an inline
  // image below the AI's text — regardless of whether/how the AI echoed it.
  // Strip any plain-text echo of the URL or the "Chart: <url>" line first so we
  // don't double up. (The ![](quickchart) markdown form is already stripped
  // above; this also handles bare-text echoes.) action=quote never produces a
  // chart, so the Chart-line regex naturally filters it out.
  const historyToolCalls = toolCalls.filter(tc => tc.name === 'get_market_data');
  if (historyToolCalls.length > 0) {
    const urls = new Set<string>();
    for (const tc of historyToolCalls) {
      if (typeof tc.result !== 'string') continue;
      const m = tc.result.match(/Chart:\s*(https?:\/\/\S+)/);
      if (m) urls.add(m[1]);
    }
    for (const url of urls) {
      // Drop any "Chart: <url>" line or bare URL the AI may have echoed.
      const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      cleanedMessage = cleanedMessage
        .replace(new RegExp(`^\\s*Chart:\\s*${escaped}\\s*$`, 'gm'), '')
        .replace(new RegExp(escaped, 'g'), '')
        .replace(/\n\s*\n\s*\n/g, '\n\n')
        .trim();
      if (!cleanedMessage.includes(`[CHART_IMAGE:${url}]`)) {
        cleanedMessage = `${cleanedMessage}\n\n[CHART_IMAGE:${url}]`;
      }
    }
  }

  let messageHtml = convertMarkdownToHtml(cleanedMessage, citations);

  // Remove "Open chart in new tab" links from HTML (after conversion)
  // These appear as <a> tags after chart images and are redundant since images are clickable
  messageHtml = messageHtml.replace(/<p>\s*<a\s+href="[^"]*quickchart\.io[^"]*"[^>]*>Open chart in new tab<\/a>\s*<\/p>/gi, '');
  messageHtml = messageHtml.replace(/<a\s+href="[^"]*quickchart\.io[^"]*"[^>]*>Open chart in new tab<\/a>/gi, '');

  return {
    messageHtml,
    citations,
  };
}
