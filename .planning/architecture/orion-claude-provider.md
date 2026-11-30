# Orion: Claude (Anthropic) as a second LLM provider

**Status:** in progress (started 2026-11-30)
**Owner decisions (locked 2026-11-30 — do not re-litigate):**

| Decision | Choice |
|---|---|
| Key | Platform-held `ANTHROPIC_API_KEY` Supabase secret. **No BYOK.** Existing tier gate + monthly Orion budget unchanged. |
| Provider select | Server env `ORION_LLM_PROVIDER=gemini\|anthropic` (default `gemini`; unknown value → throw at use). |
| Model select | Server env `ANTHROPIC_MODEL`, default **`claude-sonnet-5-5`** (mirrors `GEMINI_MODEL`). |
| Scope | Everything LLM-generative in Orion **except embeddings** (`_shared/embed.ts` stays Gemini, so `GOOGLE_API_KEY` stays required). |
| Depth control | Fast/Balanced/Deep (`thinkingLevel` low/medium/high; `minimal`→low) → Claude `output_config.effort` low/medium/high. |
| Budget | **Weight Claude usage by cost** so a tier budget buys ~the same $ on either provider (see §Billing). |
| Rollout | Build → unit tests → Gemini QC baseline → Claude QC pass → **leave production on Claude**. |

Gemini path must stay **byte-for-byte unchanged** (request bodies) when provider=gemini.

## Claude API rules for `claude-sonnet-5-5` (verified against the claude-api skill, 2026-11)
- SDK: `npm:@anthropic-ai/sdk@1.14.0` (exact pin; first `npm:` import in repo — full specifier because
  functions without deno.json import `_shared`). Only `_shared/llm/anthropicClient.ts` imports it at
  runtime; other files use `import type`.
- `thinking`: send `{type:"adaptive", display:"summarized"}` (summaries feed the UI reasoning panel).
  `{type:"disabled"}` and `budget_tokens` → **400**. Thinking blocks are tied to model+conversation —
  transcript must be **append-only**; pass assistant `response.content` back unchanged within a turn.
- `output_config: {effort: "low"|"medium"|"high"}` (default high; levels recalibrated vs older Sonnet).
- **Never send** `temperature`/`top_p`/`top_k` (400). No assistant prefill (400).
- `tool_choice`: only `{type:"auto"}` (or omit) and `{type:"none"}`. `any`/`tool` → **400**.
- Tools: `{name, description, input_schema}`; our `GeminiFunctionDeclaration.parameters` is already a
  lowercase JSON-Schema subset (`orionMcp.cleanSchema`) → usable as `input_schema` directly.
- Tool results: ONE user message per round containing a `tool_result` for **every** `tool_use` id
  (`is_error: true` for failures/dropped calls). Images inside tool_result content are allowed.
- Structured output: `output_config.format = {type:"json_schema", schema}`; every object needs
  `additionalProperties:false` (+ `required`). Works together with tools + `tool_choice:none`.
- Refusals: check `stop_reason === "refusal"` before reading content. Enable server-side fallback:
  `client.beta.messages.stream({..., betas:["server-side-fallback-2026-07-01"], fallbacks:"default"})`.
  `response.model` may then differ from the requested model — price each round by its own model.
- Caching: `cache_control:{type:"ephemeral"}` on the system block + top-level (auto) breakpoint.
  Render order tools → system → messages; keep tool list order deterministic within a turn.
- Usage: `input_tokens`, `output_tokens` (includes thinking), `cache_read_input_tokens`,
  `cache_creation_input_tokens`.
- Between-tool progress text arrives as `thinking` blocks (summarized) → `reasoning_chunk` SSE.
- Always stream (`max_tokens` 32000) to avoid HTTP timeouts; `finalMessage()` for the result.

Prices ($/MTok): sonnet-5-5 in 2 / cache-read 0.10 / cache-write(5m) 2.50 / out 10;
opus-5-5 4 / 0.20 / 5 / 20; haiku-5-5 0.10 / 0.01 / 0.125 / 0.50 (≤100K-token prompts).

## Architecture

### `supabase/functions/_shared/llm/` (new)
| File | Responsibility |
|---|---|
| `config.ts` | `getLlmProvider()`, `ANTHROPIC_MODEL`, `activeModel()` (Gemini `MODEL` or Claude model), `effortFor(level)`, `CLAUDE_MAX_TOKENS=32000`. |
| `anthropicTranslate.ts` | Pure: `toClaudeTools`, `historyToMessages` (stub leading user turn if history starts with assistant; `[image]` placeholder for empty user text; data-URL images first), `toolResultMessage`, `extractCalls`/`extractText`, `toStrictJsonSchema`, `normalizeUsage` (→ Gemini-shaped usageMetadata, below), `normalizeStop`. |
| `anthropicClient.ts` | Lazy SDK singleton; `streamClaude(req, hooks?, signal?)` builds the single request shape above, emits `text_delta`/`thinking_delta` via hooks, returns `finalMessage()`. Rethrows errors as `Error("Anthropic API error: <status> - <body>")`. Test hook to inject a fake client. |
| `structured.ts` | `generateStructuredJson({system, prompt, schema, maxOutputTokens?})`: gemini → existing `_shared/gemini.ts callGemini` with identical params; anthropic → `streamClaude` + `output_config.format`, throws on refusal. |

**Normalised Claude usage (Gemini shape, so meter/gate/audit code is unchanged):**
`promptTokenCount = input + cache_read + cache_creation`, `cachedContentTokenCount = cache_read`,
`candidatesTokenCount = output`, `thoughtsTokenCount = 0`, plus `cacheCreationTokenCount`, `model`.

### Chat (`ai-trading-agent/`)
- `chatModel.ts` — `ChatModel` interface + `getChatModel()` (switch on provider):
  `startTranscript(history, message, images?)`, `generate(t, {system, tools, phase:'initial'|'continuation', mode?:'AUTO'|'NONE', thinkingLevel?, maxOutputTokens, writer?}) → ChatRound{text, calls, usage?, finishReason?, emptyBug?, raw}`,
  `appendToolRound(t, round, results[{call, result, ok}])`, `appendText(t, role, text)`, `fork(t)`,
  readonly `provider`, `model`, `wallClockBudgetMs`.
- `geminiChatModel.ts` — wraps existing `callGemini`/`callGeminiStreaming`/`callGeminiWithContents`
  and existing contents/echo/functionResponse code exactly (wall clock 130 000 ms).
- `anthropicChatModel.ts` — `MessageParam[]` transcript; initial phase buffers text and emits
  `thought_chunk` (tool calls follow) or `text_chunk` (final) at the end like Gemini; continuation
  streams `text_chunk` live; `thinking_delta` → `reasoning_chunk`; `stop_reason:max_tokens` drops tool
  calls; refusal → fixed reply + `finishReason:'REFUSAL'`. Wall clock ~110 000 ms.
  `AbortSignal.timeout(remaining)` on every call.
- Loops (`streamingHandler`, `turnPostProcess`, `nonStreamingHandler`, `reminderAgentLoop`) take a
  `ChatModel` instead of `googleApiKey`; control flow (dedup, caps, wall clock, synthesis) unchanged.
  Gemini empty-STOP retries stay gated to `provider === 'gemini'`.
- `sseHelpers.ts` — extract `loadInjectedImage(result)`; Claude path caps image bytes ~3.75 MB
  (jpeg/png/gif/webp only).
- `formatters.ts` — classify `authentication_error`, `rate_limit_error`, `overloaded_error`/529.
- `index.ts`, `reminderHandler.ts` — provider anthropic requires `ANTHROPIC_API_KEY` **and**
  `GOOGLE_API_KEY` (embeddings). `MODEL` uses for metadata/cost → `activeModel()`.

### Batch / one-shot callers
- `run-orion-task/gemini.ts` — extract provider-neutral `planAndExecute`; Gemini rounds unchanged.
  New `run-orion-task/briefingAnthropic.ts` (round 1 tools AUTO; round 2 tool_results incl. `is_error`
  for dropped calls + `tool_choice:none` + JSON schema). `generateBriefingWithScrape` switches.
  Also `generateContent` (schema-only) → `generateStructuredJson`.
- `custom-tools-register/draft.ts`, `audit.ts`, `suggest-tag-definition/index.ts` → `generateStructuredJson`.
- `_shared/orionAgent.ts` is dead code — do not port.

### Billing (cost-weighted)
`_shared/geminiCost.ts`: add Claude price rows + `cacheWrite` field; per-round exact Claude costing
when `cacheCreationTokenCount` present, priced by the round's own `model`.
`ai-trading-agent/billing.ts billOrionTokensForRound`: for Claude rounds, convert to
**Gemini-equivalent tokens** against the *reference* Gemini model (`GEMINI_MODEL` price row):
`weighted = promptDelta_fresh × (claudeIn/gemIn) + cacheRead × (claudeCacheRead/gemIn)
 + cacheWrite × (claudeCacheWrite/gemIn) + output × (claudeOut/gemOut)` (round up).
Gemini rounds: unchanged. Log both raw and weighted counts.

## Phases (Gemini path unchanged after each)
0. Characterization tests: golden Gemini request bodies for every call path.
1. Foundations (parallel): `_shared/llm/*` + tests; geminiCost + billing weighting + tests;
   formatters + sseHelpers extract + tests.
2. Chat abstraction, Gemini-only (`chatModel.ts`, `geminiChatModel.ts`, refactor loops). Gate:
   `deno check` all entry points + golden tests + deploy + QC baseline.
3. `anthropicChatModel.ts` + provider switch + key checks.
4. Structured/batch callers (parallel with 3).
5. Secrets, deploy (`ai-trading-agent` normal; `run-orion-task`, `run-asset-research`,
   `custom-tools-register` with `--no-verify-jwt`; `suggest-tag-definition` normal), Claude QC pass,
   docs/memory, context-engineer audit of systemPrompt for Claude.

Known follow-ups: systemPrompt has ~30 CRITICAL/MUST/NEVER lines that newer Claude models over-react
to — audit after Claude QC. User-facing "Gemini" copy in `WebhookDocsAccordion.tsx:121`.
