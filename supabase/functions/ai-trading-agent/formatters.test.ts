/**
 * classifyProviderError — Gemini golden cases (must never change) plus
 * Anthropic error classification.
 *
 * Run with: deno test --allow-env ai-trading-agent/formatters.test.ts
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { classifyProviderError, formatErrorResponse } from './formatters.ts';

const AUTH_MSG =
  'The AI service encountered an authentication error. Please try again later or contact support.';
const RATE_MSG =
  'The AI service has reached its usage limit.\n\n' +
  '**What you can do:**\n' +
  '- Wait for the quota to reset (usually within a few minutes)';
const UNAVAILABLE_MSG = 'The AI service is temporarily unavailable. Please try again in a moment.';
const GENERIC_MSG = 'Sorry, I encountered an error processing your message. Please try again.';

const gemini = (status: number, body: unknown) =>
  `Gemini API error: ${status} - ${JSON.stringify(body)}`;
const anthropic = (status: number, type: string, message: string) =>
  `Anthropic API error: ${status} - ` +
  JSON.stringify({ type: 'error', error: { type, message }, request_id: 'req_011' });

// ---------------------------------------------------------------------------
// Gemini — golden (behaviour frozen)
// ---------------------------------------------------------------------------

Deno.test('gemini: API_KEY_INVALID reason → api_key_invalid', () => {
  const raw = gemini(400, {
    error: {
      code: 400,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'INVALID_ARGUMENT',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
    },
  });
  assertEquals(classifyProviderError(raw), { errorType: 'api_key_invalid', userMessage: AUTH_MSG });
});

Deno.test('gemini: "API key expired" substring → api_key_invalid', () => {
  const raw = 'Gemini API error: 400 - API key expired. Please renew the API key.';
  assertEquals(classifyProviderError(raw).errorType, 'api_key_invalid');
});

Deno.test('gemini: 429 RESOURCE_EXHAUSTED with retryDelay → rate_limit + retry', () => {
  const raw = gemini(429, {
    error: {
      code: 429,
      message: 'You exceeded your current quota.',
      status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' }],
    },
  });
  assertEquals(classifyProviderError(raw), {
    errorType: 'rate_limit',
    userMessage: `${RATE_MSG}\n\n*You can retry in 37 seconds.*`,
    retryAfterSeconds: 37,
  });
});

Deno.test('gemini: "retry in 12.3s" rounds up', () => {
  const out = classifyProviderError('Quota exceeded for metric. Please retry in 12.3s.');
  assertEquals(out.retryAfterSeconds, 13);
  assertEquals(out.errorType, 'rate_limit');
});

Deno.test('gemini: plain rate limit without retry hint', () => {
  assertEquals(classifyProviderError('rate limit hit'), {
    errorType: 'rate_limit',
    userMessage: RATE_MSG,
    retryAfterSeconds: undefined,
  });
});

Deno.test('gemini: 503 JSON code → provider_error', () => {
  const raw = gemini(503, {
    error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' },
  });
  assertEquals(classifyProviderError(raw), {
    errorType: 'provider_error',
    userMessage: UNAVAILABLE_MSG,
  });
});

Deno.test('gemini: fetch failed / timeout / econnreset → provider_error', () => {
  for (const raw of ['TypeError: fetch failed', 'Request timeout after 30s', 'read ECONNRESET']) {
    assertEquals(classifyProviderError(raw).errorType, 'provider_error', raw);
  }
});

Deno.test('gemini: 500 with non-JSON body → generic (existing behaviour)', () => {
  assertEquals(classifyProviderError('Gemini API error: 500 - <html>oops</html>'), {
    errorType: 'network_error',
    userMessage: GENERIC_MSG,
  });
});

Deno.test('gemini: 401 with non-JSON body → generic (existing behaviour)', () => {
  assertEquals(classifyProviderError('Gemini API error: 401 - Unauthorized').errorType,
    'network_error');
});

Deno.test('unknown error → generic', () => {
  assertEquals(classifyProviderError('Something odd happened'), {
    errorType: 'network_error',
    userMessage: GENERIC_MSG,
  });
});

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

Deno.test('anthropic: 401 authentication_error → api_key_invalid', () => {
  const raw = anthropic(401, 'authentication_error', 'invalid x-api-key');
  assertEquals(classifyProviderError(raw), { errorType: 'api_key_invalid', userMessage: AUTH_MSG });
});

Deno.test('anthropic: 401 with non-JSON body → api_key_invalid', () => {
  const out = classifyProviderError('Anthropic API error: 401 - Unauthorized');
  assertEquals(out.errorType, 'api_key_invalid');
});

Deno.test('anthropic: 429 rate_limit_error → rate_limit', () => {
  const raw = anthropic(429, 'rate_limit_error', 'Number of request tokens has exceeded your limit');
  assertEquals(classifyProviderError(raw), {
    errorType: 'rate_limit',
    userMessage: RATE_MSG,
    retryAfterSeconds: undefined,
  });
});

Deno.test('anthropic: 529 overloaded_error → provider_error', () => {
  const raw = anthropic(529, 'overloaded_error', 'Overloaded');
  assertEquals(classifyProviderError(raw), {
    errorType: 'provider_error',
    userMessage: UNAVAILABLE_MSG,
  });
});

Deno.test('anthropic: 500 api_error → provider_error', () => {
  const raw = anthropic(500, 'api_error', 'Internal server error');
  assertEquals(classifyProviderError(raw).errorType, 'provider_error');
});

Deno.test('anthropic: 5xx non-JSON body → provider_error', () => {
  const raw = 'Anthropic API error: 502 - <html>Bad Gateway</html>';
  assertEquals(classifyProviderError(raw).errorType, 'provider_error');
});

Deno.test('anthropic: prompt too long (400) → generic', () => {
  const raw = anthropic(400, 'invalid_request_error', 'prompt is too long: 210000 tokens > 200000');
  assertEquals(classifyProviderError(raw), {
    errorType: 'network_error',
    userMessage: GENERIC_MSG,
  });
});

Deno.test('anthropic: invalid_request_error mentioning timeout stays generic', () => {
  const raw = anthropic(400, 'invalid_request_error', 'timeout: Extra inputs are not permitted');
  assertEquals(classifyProviderError(raw).errorType, 'network_error');
});

Deno.test('anthropic: error type without status prefix (raw SDK) → classified', () => {
  const body = JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'x' } });
  assertEquals(classifyProviderError(`529 ${body}`).errorType, 'provider_error');
  const auth = JSON.stringify({ type: 'error', error: { type: 'authentication_error' } });
  assertEquals(classifyProviderError(auth).errorType, 'api_key_invalid');
});

Deno.test('anthropic: no status (SDK connection/timeout) → provider_error', () => {
  for (const raw of [
    'Anthropic API error: Connection error.',
    'Anthropic API error: Request timed out.',
    'Anthropic API error: fetch failed',
  ]) {
    assertEquals(classifyProviderError(raw).errorType, 'provider_error', raw);
  }
});

Deno.test('anthropic: unprefixed message without known type → Gemini path', () => {
  // Some other JSON body with an unrelated error.type must not be diverted.
  const raw = 'Upstream: {"error":{"type":"bad_thing","code":503}} timeout';
  assertEquals(classifyProviderError(raw).errorType, 'provider_error');
  assertEquals(classifyProviderError('Connection error.').errorType, 'network_error');
});

Deno.test('classifier results are fresh objects (no shared mutation)', () => {
  const a = classifyProviderError(anthropic(401, 'authentication_error', 'x'));
  a.userMessage = 'mutated';
  assertEquals(classifyProviderError(anthropic(401, 'authentication_error', 'x')).userMessage,
    AUTH_MSG);
});

// ---------------------------------------------------------------------------
// formatErrorResponse
// ---------------------------------------------------------------------------

Deno.test('formatErrorResponse: never echoes the raw provider message', () => {
  const raw = anthropic(529, 'overloaded_error', 'Overloaded');
  const res = formatErrorResponse(new Error(raw), 'claude-sonnet-5-5');
  assertEquals(res.success, false);
  assertEquals(res.message, UNAVAILABLE_MSG);
  assertEquals(res.errorType, 'provider_error');
  assertEquals(res.metadata?.model, 'claude-sonnet-5-5');
});
