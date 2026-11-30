/**
 * TurnUsage — per-turn usage bookkeeping shared by every agent loop.
 *
 * Each round's usage is billed as a DELTA against the largest prompt already
 * billed this turn (see billOrionTokensForRound), and the first/last/all
 * round snapshots feed the next-turn token gate and the per-turn audit.
 */

import { finiteOrZero, billOrionTokensForRound } from './billing.ts';

type Usage = Record<string, unknown>;

export class TurnUsage {
  firstRoundUsage: Usage | undefined;
  lastUsageMetadata: Usage | undefined;
  readonly roundUsages: Usage[] = [];
  lastBilledPromptTokens = 0;

  constructor(private readonly userId: string) {}

  /** First round of the turn — billed in full (no prior prompt baseline). */
  recordFirst(usage: Usage | undefined): void {
    if (!usage) return;
    this.firstRoundUsage = usage;
    this.lastUsageMetadata = usage;
    this.roundUsages.push(usage);
    billOrionTokensForRound(this.userId, usage);
    this.lastBilledPromptTokens = finiteOrZero(usage.promptTokenCount);
  }

  /** Re-issued first round (Gemini empty-bug retry) — replaces the first snapshot. */
  recordRetry(usage: Usage | undefined): void {
    if (!usage) return;
    this.firstRoundUsage = usage;
    this.record(usage);
  }

  /** Any later round (continuation, synthesis, ID correction). */
  record(usage: Usage | undefined): void {
    if (!usage) return;
    this.lastUsageMetadata = usage;
    this.roundUsages.push(usage);
    billOrionTokensForRound(this.userId, usage, this.lastBilledPromptTokens);
    this.lastBilledPromptTokens = Math.max(
      this.lastBilledPromptTokens,
      finiteOrZero(usage.promptTokenCount),
    );
  }

  /** Prompt size the next turn will start from (token-gate estimate). */
  nextTurnEstimate(): number {
    return finiteOrZero(this.firstRoundUsage?.promptTokenCount) +
      finiteOrZero(this.lastUsageMetadata?.candidatesTokenCount);
  }
}
