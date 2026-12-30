// Test doubles shared by the candleCache test files. Not imported by runtime code.
//
// The supabase client is an in-memory fake that applies eq/in filters to
// seeded rows (so the is_partial read filter and the fetched_at
// compare-and-set are exercised for real). The provider boundary is
// globalThis.fetch (Twelve Data is the first hop).

import { getMarketHistory, msToApiDate } from "../candleCache.ts";

export const MS_PER_DAY = 86_400_000;

export type Row = Record<string, unknown>;

interface Query {
  op: "select" | "update";
  filters: Array<[string, unknown]>;
  patch?: Row;
}

export class FakeSupabase {
  rows: Row[];
  queries: Query[] = [];
  upserts: Row[][] = [];
  /** Runs just before an UPDATE executes: lets a test play a rival isolate. */
  onUpdate?: (patch: Row) => void;
  constructor(rows: Row[]) {
    this.rows = rows;
  }
  from(_table: string) {
    // deno-lint-ignore no-this-alias
    const db = this;
    return {
      select: (_cols: string) => db.builder("select"),
      update: (patch: Row) => db.builder("update", patch),
      upsert: (rows: Row[]) => {
        db.upserts.push(rows);
        return Promise.resolve({ error: null });
      },
    };
  }
  private matches(q: Query): Row[] {
    return this.rows.filter((r) =>
      q.filters.every(([col, val]) =>
        Array.isArray(val) ? val.includes(r[col]) : r[col] === val
      )
    );
  }
  private builder(op: Query["op"], patch?: Row) {
    const q: Query = { op, filters: [], patch };
    this.queries.push(q);
    let returning = false;
    const run = () => {
      if (op === "select") return { data: this.matches(q), error: null };
      if (this.onUpdate) this.onUpdate(patch!);
      const hit = this.matches(q);
      for (const r of hit) Object.assign(r, patch);
      return { data: returning ? hit : null, error: null };
    };
    const b = {
      eq: (col: string, val: unknown) => {
        q.filters.push([col, val]);
        return b;
      },
      in: (col: string, vals: unknown[]) => {
        q.filters.push([col, vals]);
        return b;
      },
      select: (_cols?: string) => {
        returning = true;
        return b;
      },
      maybeSingle: () => {
        const { data } = run();
        return Promise.resolve({ data: data?.[0] ?? null, error: null });
      },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(res, rej),
    };
    return b;
  }
  /** Every cache_date any read touched (eq or in). */
  datesRead(): string[] {
    return this.queries
      .filter((q) => q.op === "select")
      .flatMap((q) =>
        q.filters
          .filter(([c]) => c === "cache_date")
          .flatMap(([, v]) => (Array.isArray(v) ? v : [v])) as string[]
      );
  }
  /** UPDATEs that wrote fetched_at (the refresh lease). */
  leaseAttempts(): Query[] {
    return this.queries.filter((q) => q.op === "update" && q.patch?.fetched_at);
  }
}

export const SYMBOL = "EURUSD=X";
export const INTERVAL = "1h" as const;

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export const todayMs = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

export function bar(datetime: string, close: number) {
  return { datetime, open: close, high: close, low: close, close };
}

export function row(cacheDate: string, extra: Row): Row {
  return {
    symbol: SYMBOL,
    interval: INTERVAL,
    timezone: "UTC",
    cache_date: cacheDate,
    source: "twelvedata",
    accessed_at: new Date().toISOString(),
    ...extra,
  };
}

/** Stub fetch with a Twelve /time_series body (newest → oldest). */
export function stubTwelve(bars: ReturnType<typeof bar>[]) {
  const calls: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    calls.push(new URL(String(input)));
    const values = [...bars].reverse().map((b) => ({
      datetime: b.datetime,
      open: String(b.open),
      high: String(b.high),
      low: String(b.low),
      close: String(b.close),
    }));
    return Promise.resolve(
      new Response(JSON.stringify({ values }), { status: 200 }),
    );
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

export function request(startMs: number, endMs: number, todayTtlSeconds?: number) {
  return {
    symbol: SYMBOL,
    interval: INTERVAL,
    startDate: msToApiDate(startMs),
    endDate: msToApiDate(endMs),
    timezone: "UTC",
    period1: Math.floor(startMs / 1000),
    period2: Math.floor(endMs / 1000),
    ...(todayTtlSeconds !== undefined ? { todayTtlSeconds } : {}),
  };
}

/** The fake only implements the query surface candleCache uses. */
export function history(db: FakeSupabase, req: ReturnType<typeof request>) {
  // deno-lint-ignore no-explicit-any
  return getMarketHistory(db as any, req);
}
