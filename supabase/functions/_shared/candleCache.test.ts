// Run (from supabase/functions):
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env \
//     --allow-read --allow-net=registry.npmjs.org _shared/candleCache.test.ts
//
// Fakes (in-memory supabase, Twelve fetch stub) live in
// __tests__/candleCacheFakes.ts. The today-row refresh lease is covered in
// candleCacheLease.test.ts.

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { getMarketHistory, msToApiDate } from "./candleCache.ts";
import {
  bar,
  FakeSupabase,
  history,
  INTERVAL,
  isoDay,
  MS_PER_DAY,
  request,
  row,
  stubTwelve,
  SYMBOL,
  todayMs,
} from "./__tests__/candleCacheFakes.ts";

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

// ---------------------------------------------------------------------------
// Long daily windows (market-candles allows 1day up to 730 days): PostgREST
// carries `.in()` values in the URL, so one query for ~730 dates is ~9.5 KB,
// over the gateway limit. It must be split, or the read fails and every
// 2-year chart silently bypasses the cache and re-spends provider budget.
// ---------------------------------------------------------------------------

const MAX_IN_VALUES = 80;

Deno.test("730-day daily window: chunked cache reads/bumps, no provider call", async () => {
  const days = Array.from({ length: 730 }, (_, i) => isoDay(todayMs() - (730 - i) * MS_PER_DAY));
  const db = new FakeSupabase(
    days.map((d, i) =>
      row(d, { interval: "1day", candles: [bar(d, i)], is_partial: false })
    ),
  );
  const twelve = stubTwelve([]);
  try {
    const startMs = todayMs() - 730 * MS_PER_DAY;
    const req = { ...request(startMs, todayMs() - 1000), interval: "1day" as const };
    const res = await getMarketHistory(
      // deno-lint-ignore no-explicit-any
      db as any,
      req,
    );
    assertEquals(twelve.calls.length, 0);
    assertEquals(res?.candles.length, 730);
    assertEquals(res?.candles.map((c) => c.close), days.map((_, i) => i));
    const inLists = db.queries
      .flatMap((q) => q.filters)
      .filter(([, v]) => Array.isArray(v))
      .map(([, v]) => v as string[]);
    assert(inLists.length > 1, "reads and bumps are split across several queries");
    assert(inLists.every((l) => l.length <= MAX_IN_VALUES), "every .in() list is bounded");
    // Reads cover each day once; the LRU bump covers each served day once.
    assertEquals(db.datesRead().length, 730);
    const bumped = db.queries
      .filter((q) => q.op === "update")
      .flatMap((q) => q.filters.filter(([c]) => c === "cache_date"))
      .flatMap(([, v]) => v as string[]);
    assertEquals(bumped.length, 730);
  } finally {
    twelve.restore();
  }
});
