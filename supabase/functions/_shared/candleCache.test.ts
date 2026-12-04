// Run (from supabase/functions):
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env \
//     --allow-read --allow-net=registry.npmjs.org _shared/candleCache.test.ts
//
// The supabase client is an in-memory fake that applies eq/in filters to
// seeded rows, so the is_partial read filter is exercised for real. The
// provider boundary is globalThis.fetch (Twelve Data is the first hop).

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { getMarketHistory, msToApiDate } from "./candleCache.ts";

const MS_PER_DAY = 86_400_000;

type Row = Record<string, unknown>;

interface Query {
  op: "select" | "update";
  filters: Array<[string, unknown]>;
}

class FakeSupabase {
  rows: Row[];
  queries: Query[] = [];
  upserts: Row[][] = [];
  constructor(rows: Row[]) {
    this.rows = rows;
  }
  from(_table: string) {
    // deno-lint-ignore no-this-alias
    const db = this;
    return {
      select: (_cols: string) => db.builder("select"),
      update: (_patch: Row) => db.builder("update"),
      upsert: (rows: Row[]) => {
        db.upserts.push(rows);
        return Promise.resolve({ error: null });
      },
    };
  }
  private builder(op: Query["op"]) {
    const q: Query = { op, filters: [] };
    this.queries.push(q);
    const run = () => ({
      data: this.rows.filter((r) =>
        q.filters.every(([col, val]) =>
          Array.isArray(val) ? val.includes(r[col]) : r[col] === val
        )
      ),
      error: null,
    });
    const b = {
      eq: (col: string, val: unknown) => {
        q.filters.push([col, val]);
        return b;
      },
      in: (col: string, vals: unknown[]) => {
        q.filters.push([col, vals]);
        return b;
      },
      maybeSingle: () => {
        const { data } = run();
        return Promise.resolve({ data: data[0] ?? null, error: null });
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
}

const SYMBOL = "EURUSD=X";
const INTERVAL = "1h" as const;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
const todayMs = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

function bar(datetime: string, close: number) {
  return { datetime, open: close, high: close, low: close, close };
}

function row(cacheDate: string, extra: Row): Row {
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
function stubTwelve(bars: ReturnType<typeof bar>[]) {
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

function request(startMs: number, endMs: number, todayTtlSeconds?: number) {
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
function history(db: FakeSupabase, req: ReturnType<typeof request>) {
  // deno-lint-ignore no-explicit-any
  return getMarketHistory(db as any, req);
}

Deno.env.set("TWELVE_DATA_API_KEY", "test-key");

Deno.test("msToApiDate formats UTC ms as Twelve's start/end format", () => {
  assertEquals(
    msToApiDate(Date.UTC(2026, 0, 5, 7, 8, 9)),
    "2026-01-05 07:08:09",
  );
});

Deno.test("(a) past day: is_partial=true row is a miss, refetched, upserted complete", async () => {
  const yMs = todayMs() - MS_PER_DAY;
  const yDay = isoDay(yMs);
  const db = new FakeSupabase([
    row(yDay, {
      candles: [bar(`${yDay} 10:00:00`, 1)],
      is_partial: true,
      fetched_at: new Date(yMs + 10 * 3_600_000).toISOString(),
    }),
  ]);
  const fresh = [bar(`${yDay} 10:00:00`, 2), bar(`${yDay} 20:00:00`, 3)];
  const twelve = stubTwelve(fresh);
  try {
    const res = await history(db, request(yMs, yMs + MS_PER_DAY - 1000));
    assertEquals(twelve.calls.length, 1);
    assertEquals(res?.candles.map((c) => c.close), [2, 3]);
    assertEquals(db.upserts.length, 1);
    assertEquals(db.upserts[0].length, 1);
    assertEquals(db.upserts[0][0].cache_date, yDay);
    assertEquals(db.upserts[0][0].is_partial, false);
  } finally {
    twelve.restore();
  }
});

Deno.test("past day: complete row (is_partial=false) is served with no provider call", async () => {
  const yMs = todayMs() - MS_PER_DAY;
  const yDay = isoDay(yMs);
  const db = new FakeSupabase([
    row(yDay, {
      candles: [bar(`${yDay} 10:00:00`, 7)],
      is_partial: false,
      fetched_at: new Date().toISOString(),
    }),
  ]);
  const twelve = stubTwelve([]);
  try {
    const res = await history(db, request(yMs, yMs + MS_PER_DAY - 1000));
    assertEquals(twelve.calls.length, 0);
    assertEquals(res?.candles.map((c) => c.close), [7]);
    assertEquals(db.upserts.length, 0);
  } finally {
    twelve.restore();
  }
});

Deno.test("(b) TTL 60: today row fetched 30s ago is served with no provider call", async () => {
  const tMs = todayMs();
  const tDay = isoDay(tMs);
  const db = new FakeSupabase([
    row(tDay, {
      candles: [bar(`${tDay} 00:00:00`, 5)],
      is_partial: true,
      fetched_at: new Date(Date.now() - 30_000).toISOString(),
    }),
  ]);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 99)]);
  try {
    const res = await history(db, request(tMs, Date.now(), 60));
    assertEquals(twelve.calls.length, 0);
    assertEquals(res?.candles.map((c) => c.close), [5]);
    assertEquals(db.upserts.length, 0);
  } finally {
    twelve.restore();
  }
});

Deno.test("(c) TTL 60: today row 90s old triggers a fetch and a partial upsert", async () => {
  const tMs = todayMs();
  const tDay = isoDay(tMs);
  const db = new FakeSupabase([
    row(tDay, {
      candles: [bar(`${tDay} 00:00:00`, 5)],
      is_partial: true,
      fetched_at: new Date(Date.now() - 90_000).toISOString(),
    }),
  ]);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
  try {
    // Request starts after midnight: the cached row must still cover the
    // whole day so far, so the fetch is widened back to 00:00 UTC.
    const startMs = Math.min(tMs + 1000, Date.now());
    const res = await history(db, request(startMs, Date.now(), 60));
    assertEquals(twelve.calls.length, 1);
    assertEquals(
      twelve.calls[0].searchParams.get("start_date"),
      `${tDay} 00:00:00`,
    );
    assert(res !== null);
    assertEquals(db.upserts.length, 1);
    const written = db.upserts[0];
    assertEquals(written.length, 1);
    assertEquals(written[0].cache_date, tDay);
    assertEquals(written[0].is_partial, true);
    assertEquals((written[0].candles as unknown[]).length, 1);
  } finally {
    twelve.restore();
  }
});

Deno.test("TTL 60: past miss + stale today is ONE widened fetch, flags set per day", async () => {
  const tMs = todayMs();
  const tDay = isoDay(tMs);
  const yDay = isoDay(tMs - MS_PER_DAY);
  const db = new FakeSupabase([]);
  const twelve = stubTwelve([
    bar(`${yDay} 12:00:00`, 1),
    bar(`${tDay} 00:00:00`, 2),
  ]);
  try {
    const res = await history(db, request(tMs - MS_PER_DAY, Date.now(), 60));
    assertEquals(twelve.calls.length, 1);
    assertEquals(
      twelve.calls[0].searchParams.get("start_date"),
      `${yDay} 00:00:00`,
    );
    assertEquals(res?.candles.map((c) => c.close), [1, 2]);
    const byDay = new Map(
      db.upserts.flat().map((r) => [r.cache_date, r.is_partial]),
    );
    assertEquals(byDay.get(yDay), false);
    assertEquals(byDay.get(tDay), true);
  } finally {
    twelve.restore();
  }
});

Deno.test("(d) without todayTtlSeconds: today is never read or written", async () => {
  const tMs = todayMs();
  const tDay = isoDay(tMs);
  const db = new FakeSupabase([
    row(tDay, {
      candles: [bar(`${tDay} 00:00:00`, 5)],
      is_partial: true,
      fetched_at: new Date().toISOString(),
    }),
  ]);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 8)]);
  try {
    const res = await history(db, request(tMs, Date.now()));
    assertEquals(twelve.calls.length, 1);
    assertEquals(res?.candles.map((c) => c.close), [8]);
    assertEquals(db.datesRead().includes(tDay), false);
    assertEquals(db.upserts.length, 0);
  } finally {
    twelve.restore();
  }
});

// ---------------------------------------------------------------------------
// beforeProviderFetch: a caller veto that fires only when a provider call is
// about to happen, never on a cache hit.
// ---------------------------------------------------------------------------

/** getMarketHistory with a hook that records its call count into `events`. */
function hooked(db: FakeSupabase, req: ReturnType<typeof request>, events: string[]) {
  return getMarketHistory(
    // deno-lint-ignore no-explicit-any
    db as any,
    { ...req, beforeProviderFetch: () => (events.push("hook"), Promise.resolve()) },
  );
}

Deno.test("hook: not called on a full cache hit", async () => {
  const yMs = todayMs() - MS_PER_DAY;
  const yDay = isoDay(yMs);
  const db = new FakeSupabase([
    row(yDay, {
      candles: [bar(`${yDay} 10:00:00`, 7)],
      is_partial: false,
      fetched_at: new Date().toISOString(),
    }),
  ]);
  const twelve = stubTwelve([]);
  const events: string[] = [];
  try {
    const res = await hooked(db, request(yMs, yMs + MS_PER_DAY - 1000), events);
    assertEquals(res?.candles.map((c) => c.close), [7]);
    assertEquals(events, []);
    assertEquals(twelve.calls.length, 0);
  } finally {
    twelve.restore();
  }
});

Deno.test("hook: called once on a miss, BEFORE the provider call", async () => {
  const yMs = todayMs() - MS_PER_DAY;
  const yDay = isoDay(yMs);
  const db = new FakeSupabase([]);
  const twelve = stubTwelve([bar(`${yDay} 10:00:00`, 2)]);
  const events: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    events.push("fetch");
    return real(input);
  }) as typeof fetch;
  try {
    const res = await hooked(db, request(yMs, yMs + MS_PER_DAY - 1000), events);
    assertEquals(res?.candles.map((c) => c.close), [2]);
    assertEquals(events, ["hook", "fetch"]);
  } finally {
    twelve.restore();
  }
});

Deno.test("hook: fresh today row (TTL) skips it; stale today fires it once", async () => {
  const tMs = todayMs();
  const tDay = isoDay(tMs);
  for (const [ageMs, expected] of [[30_000, 0], [90_000, 1]]) {
    const db = new FakeSupabase([
      row(tDay, {
        candles: [bar(`${tDay} 00:00:00`, 5)],
        is_partial: true,
        fetched_at: new Date(Date.now() - ageMs).toISOString(),
      }),
    ]);
    const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
    const events: string[] = [];
    try {
      await hooked(db, request(tMs, Date.now(), 60), events);
      assertEquals(events.length, expected, `age ${ageMs}`);
      assertEquals(twelve.calls.length, expected, `age ${ageMs}`);
    } finally {
      twelve.restore();
    }
  }
});

Deno.test("hook: past miss + stale today is ONE widened fetch, so ONE hook call", async () => {
  const tMs = todayMs();
  const yDay = isoDay(tMs - MS_PER_DAY);
  const db = new FakeSupabase([]);
  const twelve = stubTwelve([bar(`${yDay} 12:00:00`, 1)]);
  const events: string[] = [];
  try {
    await hooked(db, request(tMs - MS_PER_DAY, Date.now(), 60), events);
    assertEquals(events, ["hook"]);
    assertEquals(twelve.calls.length, 1);
  } finally {
    twelve.restore();
  }
});

Deno.test("hook: also guards the uncached (outputsize) path", async () => {
  const db = new FakeSupabase([]);
  const twelve = stubTwelve([bar("2026-01-01 00:00:00", 1)]);
  const events: string[] = [];
  try {
    await getMarketHistory(
      // deno-lint-ignore no-explicit-any
      db as any,
      {
        symbol: SYMBOL,
        interval: INTERVAL,
        outputsize: 5,
        period1: 0,
        period2: 1,
        beforeProviderFetch: () => (events.push("hook"), Promise.resolve()),
      },
    );
    assertEquals(events, ["hook"]);
  } finally {
    twelve.restore();
  }
});

Deno.test("hook: a rejection propagates (not swallowed, not null); no provider call", async () => {
  const yMs = todayMs() - MS_PER_DAY;
  const db = new FakeSupabase([]);
  const twelve = stubTwelve([bar(`${isoDay(yMs)} 10:00:00`, 2)]);
  class Veto extends Error {}
  try {
    await assertRejects(
      () =>
        getMarketHistory(
          // deno-lint-ignore no-explicit-any
          db as any,
          {
            ...request(yMs, yMs + MS_PER_DAY - 1000),
            beforeProviderFetch: () => Promise.reject(new Veto("over budget")),
          },
        ),
      Veto,
      "over budget",
    );
    assertEquals(twelve.calls.length, 0);
    assertEquals(db.upserts.length, 0);
  } finally {
    twelve.restore();
  }
});
