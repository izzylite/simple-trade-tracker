// Claude rounds of the market-research briefing flow (ORION_LLM_PROVIDER=anthropic).
// Same fixed two-round shape as the Gemini path in gemini.ts:
//   Round 1: tools offered (tool_choice auto). No tool calls → schema-only call.
//   Round 2: round-1 assistant content echoed unchanged (thinking blocks are tied
//            to the conversation) + ONE user message with a tool_result for EVERY
//            tool_use id (dropped calls → is_error), tool_choice none + JSON schema.
// See .planning/architecture/orion-claude-provider.md ("Claude API rules").

import { log } from '../_shared/supabase.ts';
import { streamClaude } from '../_shared/llm/anthropicClient.ts';
import {
  extractCalls,
  extractText,
  type MessageParam,
  toClaudeTools,
  type ToolCall,
  toolResultMessage,
  type ToolResultInput,
  toStrictJsonSchema,
} from '../_shared/llm/anthropicTranslate.ts';
import { assertUsableClaudeStop, generateStructuredJson } from '../_shared/llm/structured.ts';
import {
  BRIEFING_EFFORT,
  BRIEFING_RESPONSE_SCHEMA,
  type BriefingExtraTool,
  type BriefingWithScrapeResult,
  type DroppedCall,
  type ExecutedCall,
  planAndExecute,
  SCRAPE_TOOL_DECLARATION,
  type Scraper,
  summarizeExecuted,
} from './briefingTools.ts';

function executedResult(e: ExecutedCall<ToolCall>): ToolResultInput {
  const { id, name } = e.call;
  if (e.kind === 'extra') return { id, name, result: e.dataText, ok: e.ok };
  if (!e.article) {
    const url = (e.call.args.url as string) ?? '';
    return { id, name, result: `Scrape failed or returned no content for "${url}".`, ok: false };
  }
  const { url, title, text } = e.article;
  return { id, name, result: JSON.stringify({ url, title, text }), ok: true };
}

/** ONE user message answering every tool_use id of round 1, in emission order. */
function toolResultsFor(
  calls: ToolCall[],
  executed: ExecutedCall<ToolCall>[],
  dropped: DroppedCall<ToolCall>[],
): MessageParam {
  const byId = new Map<string, ToolResultInput>();
  for (const e of executed) byId.set(e.call.id, executedResult(e));
  for (const d of dropped) {
    byId.set(d.call.id, { id: d.call.id, name: d.call.name, result: d.reason, ok: false });
  }
  return toolResultMessage(calls.map((c) => byId.get(c.id)!));
}

export async function generateBriefingAnthropic(
  systemPrompt: string,
  userPrompt: string,
  scraper: Scraper,
  extraTools: BriefingExtraTool[],
): Promise<BriefingWithScrapeResult> {
  const tools = toClaudeTools([SCRAPE_TOOL_DECLARATION, ...extraTools.map((t) => t.declaration)]);
  const userTurn: MessageParam = { role: 'user', content: userPrompt };

  const round1 = await streamClaude({
    system: systemPrompt,
    messages: [userTurn],
    tools,
    toolChoice: 'auto',
    effort: BRIEFING_EFFORT,
  });
  assertUsableClaudeStop(round1, 'Market research round 1');

  const calls = extractCalls(round1.content);
  if (calls.length === 0) {
    log('Market research: no tool calls, going straight to briefing', 'info');
    const { text } = await generateStructuredJson({
      system: systemPrompt,
      prompt: userPrompt,
      schema: BRIEFING_RESPONSE_SCHEMA,
      effort: BRIEFING_EFFORT,
    });
    return { json: text, scrapedUrls: [], scrapedUrlsFailed: [], extraToolCalls: [] };
  }

  const { executed, dropped } = await planAndExecute(calls, scraper, extraTools);
  const round2 = await streamClaude({
    system: systemPrompt,
    messages: [
      userTurn,
      { role: 'assistant', content: round1.content },
      toolResultsFor(calls, executed, dropped),
    ],
    // Tools stay declared (the transcript holds tool_use blocks); none forces the answer.
    tools,
    toolChoice: 'none',
    effort: BRIEFING_EFFORT,
    jsonSchema: toStrictJsonSchema(BRIEFING_RESPONSE_SCHEMA),
  });
  assertUsableClaudeStop(round2, 'Market research round 2');

  return { json: extractText(round2.content), ...summarizeExecuted(executed) };
}
