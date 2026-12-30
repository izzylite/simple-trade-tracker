// Run (from supabase/functions):
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env \
//     --allow-read --allow-net=registry.npmjs.org _shared/candleCacheLease.test.ts
//
// Today's partial row refresh lease: when the row is past its TTL, one request
// wins a compare-and-set on fetched_at and refetches; the others serve the
// stale row while it is within TTL + 30 s. Without todayTtlSeconds (Orion),
// none of this runs.

import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { getMarketHistory } from "./candleCache.ts";
import {
  bar,
  FakeSupabase,
  history,
  isoDay,
  request,
  row,
  stubTwelve,
  todayMs,
} from "./__tests__/candleCacheFakes.ts";

Deno.env.set("TWELVE_DATA_API_KEY", "test-key");

const TTL = 60;

/** A today row whose fetched_at is `ageMs` in the past, close = 5. */
function staleToday(ageMs: number) {
  const tDay = isoDay(todayMs());
  const fetchedAt = new Date(Date.now() - ageMs).toISOString();
  const db = new FakeSupabase([
    row(tDay, {
      candles: [bar(`${tDay} 00:00:00`, 5)],
      is_partial: true,
      fetched_at: fetchedAt,
    }),
  ]);
  return { db, tDay, fetchedAt };
}

/** A rival isolate wins the lease between our read and our compare-and-set. */
function rivalWinsLease(db: FakeSupabase) {
  db.onUpdate = (patch) => {
    if (!patch.fetched_at) return;
    db.rows[0].fetched_at = new Date().toISOString();
    db.onUpdate = undefined;
  };
}

Deno.test("lease winner: stale today row → CAS on seen fetched_at, then one fetch", async () => {
  const { db, tDay, fetchedAt } = staleToday(70_000);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
  try {
    const res = await history(db, request(todayMs(), Date.now(), TTL));
    const leases = db.leaseAttempts();
    assertEquals(leases.length, 1);
    assertEquals(
      leases[0].filters.find(([c]) => c === "fetched_at")?.[1],
      fetchedAt,
    );
    assertEquals(twelve.calls.length, 1);
    assertEquals(res?.candles.map((c) => c.close), [6]);
    assertEquals(db.upserts.flat().map((r) => r.is_partial), [true]);
  } finally {
    twelve.restore();
  }
});

Deno.test("lease loser: stale row within TTL + 30 s is served, no provider call", async () => {
  const { db, tDay } = staleToday(70_000);
  rivalWinsLease(db);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
  try {
    const res = await history(db, request(todayMs(), Date.now(), TTL));
    assertEquals(db.leaseAttempts().length, 1);
    assertEquals(twelve.calls.length, 0);
    assertEquals(res?.candles.map((c) => c.close), [5]);
    assertEquals(db.upserts.length, 0);
  } finally {
    twelve.restore();
  }
});

Deno.test("lease loser: row older than TTL + 30 s is too stale to serve → fetch", async () => {
  const { db, tDay } = staleToday(120_000);
  rivalWinsLease(db);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
  try {
    const res = await history(db, request(todayMs(), Date.now(), TTL));
    assertEquals(twelve.calls.length, 1);
    assertEquals(res?.candles.map((c) => c.close), [6]);
  } finally {
    twelve.restore();
  }
});

Deno.test("lease: concurrent requests on a stale row make exactly ONE provider call", async () => {
  const { db, tDay } = staleToday(70_000);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
  try {
    const results = await Promise.all(
      [1, 2, 3].map(() => history(db, request(todayMs(), Date.now(), TTL))),
    );
    assertEquals(twelve.calls.length, 1);
    assertEquals(db.leaseAttempts().length, 3);
    const closes = results.map((r) => r?.candles[0].close).sort();
    assertEquals(closes, [5, 5, 6]);
  } finally {
    twelve.restore();
  }
});

Deno.test("lease: fresh row takes no lease; no row fetches without one", async () => {
  const { db } = staleToday(30_000);
  const twelve = stubTwelve([bar(`${isoDay(todayMs())} 00:00:00`, 6)]);
  try {
    await history(db, request(todayMs(), Date.now(), TTL));
    assertEquals(db.leaseAttempts().length, 0);
    assertEquals(twelve.calls.length, 0);

    const empty = new FakeSupabase([]);
    await history(empty, request(todayMs(), Date.now(), TTL));
    assertEquals(empty.leaseAttempts().length, 0);
    assertEquals(twelve.calls.length, 1);
  } finally {
    twelve.restore();
  }
});

Deno.test("lease: without todayTtlSeconds (Orion) no lease is ever attempted", async () => {
  const { db, tDay } = staleToday(70_000);
  const twelve = stubTwelve([bar(`${tDay} 00:00:00`, 6)]);
  try {
    const res = await history(db, request(todayMs(), Date.now()));
    assertEquals(db.leaseAttempts().length, 0);
    assertEquals(db.datesRead().includes(tDay), false);
    assertEquals(twelve.calls.length, 1);
    assertEquals(res?.candles.map((c) => c.close), [6]);
  } finally {
    twelve.restore();
  }
});

// ------------------------------------------------ handing back an unused lease

type Req = Parameters<typeof getMarketHistory>[1];
const historyWith = (db: FakeSupabase, extra: Partial<Req>) =>
  // deno-lint-ignore no-explicit-any
  getMarketHistory(db as any, { ...request(todayMs(), Date.now(), TTL), ...extra });

Deno.test("lease winner whose fetch returns null restores the real fetched_at", async () => {
  const { db, fetchedAt } = staleToday(70_000);
  const res = await historyWith(db, { fetchCandles: () => Promise.resolve(null) });
  assertEquals([res, db.rows[0].fetched_at], [null, fetchedAt]);
});

Deno.test("lease winner vetoed by a budget hook restores fetched_at; veto propagates", async () => {
  const { db, fetchedAt } = staleToday(70_000);
  await assertRejects(() =>
    historyWith(db, { beforeProviderFetch: () => Promise.reject(new Error("budget")) })
  );
  assertEquals(db.rows[0].fetched_at, fetchedAt);
});

Deno.test("hand-back is compare-and-set: a rival's newer write is left alone", async () => {
  const { db } = staleToday(70_000);
  const rival = new Date(Date.now() + 5_000).toISOString();
  await historyWith(db, {
    fetchCandles: () => {
      db.rows[0].fetched_at = rival; // another isolate refreshed the row meanwhile
      return Promise.resolve(null);
    },
  });
  assertEquals(db.rows[0].fetched_at, rival);
});

Deno.test("a successful fetch keeps the lease (no hand-back)", async () => {
  const { db, tDay } = staleToday(70_000);
  await historyWith(db, {
    fetchCandles: () =>
      Promise.resolve({ candles: [bar(`${tDay} 00:00:00`, 6)], source: "tradingview" as const }),
  });
  assertEquals(db.leaseAttempts().length, 1);
});
