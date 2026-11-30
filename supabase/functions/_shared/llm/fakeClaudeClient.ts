/**
 * Test-only fake for `anthropicClient.__setClientForTests`: records every
 * request body and replies with queued final messages (no stream events).
 */
import type { ClaudeClientLike, ClaudeMessage } from './anthropicClient.ts';

export type Body = Record<string, unknown>;

/** Build a final Claude message from content blocks + stop reason. */
export function claudeMessage(
  content: Array<Record<string, unknown>>,
  stopReason = 'end_turn',
  usage: Record<string, number> = { input_tokens: 100, output_tokens: 20 },
): ClaudeMessage {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content,
    stop_reason: stopReason,
    usage,
  } as unknown as ClaudeMessage;
}

export function fakeClaudeClient(replies: ClaudeMessage[], bodies: Body[]): ClaudeClientLike {
  let i = 0;
  return {
    beta: {
      messages: {
        stream(body) {
          // Snapshot: callers may mutate arrays they passed after the call.
          bodies.push(structuredClone(body) as unknown as Body);
          const reply = replies[i++];
          if (!reply) throw new Error(`unexpected extra Claude call #${i}`);
          return {
            async *[Symbol.asyncIterator]() {},
            finalMessage: () => Promise.resolve(reply),
          };
        },
      },
    },
  };
}

/** Run `fn` with ORION_LLM_PROVIDER set, restoring the previous value after. */
export async function withProvider<T>(provider: string, fn: () => Promise<T>): Promise<T> {
  const prev = Deno.env.get('ORION_LLM_PROVIDER');
  Deno.env.set('ORION_LLM_PROVIDER', provider);
  try {
    return await fn();
  } finally {
    if (prev === undefined) Deno.env.delete('ORION_LLM_PROVIDER');
    else Deno.env.set('ORION_LLM_PROVIDER', prev);
  }
}
