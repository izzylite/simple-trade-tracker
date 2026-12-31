// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock --allow-env _shared/oanda.test.ts
//
// OANDA's HTTP API is faked through deps.fetch; nothing here touches the network.
import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchOandaCandles, toCandles } from "./oanda.ts";
import { CHART_SYMBOLS, OANDA_INSTRUMENTS } from "./chartSymbols.ts";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 28); // Mon
const END = Date.UTC(2026, 11, 28, 23, 59, 59);
const NOW = Date.UTC(2026, 11, 30, 12);

const candle = (ms: number, c: number) => ({
  complete: true,
  time: `${ms / 1000}.000000000`,
  mid: { o: String(c), h: String(c + 1), l: String(c - 1), c: String(c) },
});

function fakeApi(handler: (url: URL) => Response) {
  const urls: URL[] = [];
  const fetchFn = ((input: string | URL) => {
    const url = new URL(String(input));
    urls.push(url);
    return Promise.resolve(handler(url));
  }) as typeof fetch;
  return { fetchFn, urls };
}

const ok = (candles: unknown[]) => new Response(JSON.stringify({ candles }), { status: 200 });

const fetchWith = (fetchFn: typeof fetch, interval = "1h" as const, start = START, end = END) =>
  fetchOandaCandles("EUR_USD", interval, start, end, {
    fetch: fetchFn,
    token: "t",
    nowMs: () => NOW,
  });

Deno.test("asks for mid prices on the 17:00 New York daily alignment, with the token", async () => {
  const api = fakeApi(() => ok([]));
  await fetchWith(api.fetchFn);
  const q = api.urls[0].searchParams;
  assertEquals(
    [q.get("price"), q.get("granularity"), q.get("alignmentTimezone"), q.get("dailyAlignment")],
    ["M", "H1", "America/New_York", "17"],
  );
});

Deno.test("returns the window's candles as UTC datetimes, oldest first", async () => {
  const api = fakeApi(() => ok([candle(START, 1), candle(START + HOUR, 2)]));
  const candles = await fetchWith(api.fetchFn);
  assertEquals(candles?.map((c) => [c.datetime, c.close]), [
    ["2026-12-28 00:00:00", 1],
    ["2026-12-28 01:00:00", 2],
  ]);
});

Deno.test("daily: asks from the evening before, relabels to the trading day", async () => {
  const sundayOpen = Date.UTC(2026, 11, 27, 22);
  const api = fakeApi(() => ok([candle(sundayOpen, 5)]));
  const candles = await fetchWith(api.fetchFn, "1day" as never, START, END);
  assertEquals(Number(api.urls[0].searchParams.get("from")), (START - 12 * HOUR) / 1000);
  assertEquals(candles?.map((c) => c.datetime), ["2026-12-28"]);
});

Deno.test("`to` stays 5 s behind now (OANDA rejects a `to` past its clock)", async () => {
  const api = fakeApi(() => ok([]));
  await fetchWith(api.fetchFn, "1h", NOW - HOUR, NOW + 10 * HOUR);
  assertEquals(Number(api.urls[0].searchParams.get("to")), NOW / 1000 - 5);
});

Deno.test("`to` and `from` are whole seconds rounded down, never up", async () => {
  const api = fakeApi(() => ok([]));
  await fetchOandaCandles("EUR_USD", "1h", START + 400, END, {
    fetch: api.fetchFn,
    token: "t",
    nowMs: () => NOW + 5_999,
  });
  const q = api.urls[0].searchParams;
  assertEquals([q.get("from"), q.get("to")], [String(START / 1000), String(END / 1000 + 1)]);
});

Deno.test("a window that only opened in the last few seconds is [] without a request", async () => {
  const api = fakeApi(() => ok([]));
  const candles = await fetchWith(api.fetchFn, "1h", NOW - 2_000, NOW);
  assertEquals([candles, api.urls.length], [[], 0]);
});

Deno.test("a window over 5000 candle slots is split into consecutive requests", async () => {
  const api = fakeApi(() => ok([]));
  const start = NOW - 6000 * 60_000;
  await fetchWith(api.fetchFn, "1min" as never, start, NOW);
  const [a, b] = api.urls.map((u) => u.searchParams);
  assertEquals([api.urls.length, a.get("to"), b.get("from")], [2, b.get("from"), a.get("to")]);
});

Deno.test("a window needing more than 4 requests is null, nothing fetched", async () => {
  const api = fakeApi(() => ok([]));
  const candles = await fetchWith(api.fetchFn, "1min" as never, NOW - 30_000 * 60_000, NOW);
  assertEquals([candles, api.urls.length], [null, 0]);
});

Deno.test("closed market (no candles) is [], not null", async () => {
  assertEquals(await fetchWith(fakeApi(() => ok([])).fetchFn), []);
});

Deno.test("an HTTP error is null", async () => {
  const api = fakeApi(() => new Response('{"errorMessage":"bad"}', { status: 400 }));
  assertEquals(await fetchWith(api.fetchFn), null);
});

Deno.test("a network failure is null", async () => {
  const failing = (() => Promise.reject(new TypeError("offline"))) as typeof fetch;
  assertEquals(await fetchWith(failing), null);
});

Deno.test("no token configured is null without a request", async () => {
  const api = fakeApi(() => ok([]));
  Deno.env.delete("OANDA_API_TOKEN");
  const candles = await fetchOandaCandles("EUR_USD", "1h", START, END, { fetch: api.fetchFn });
  assertEquals([candles, api.urls.length], [null, 0]);
});

Deno.test("beforeFetch runs before the request and its rejection propagates", async () => {
  const api = fakeApi(() => ok([]));
  await assertRejects(() =>
    fetchOandaCandles("EUR_USD", "1h", START, END, {
      fetch: api.fetchFn,
      token: "t",
      nowMs: () => NOW,
      beforeFetch: () => Promise.reject(new Error("budget")),
    })
  );
  assertEquals(api.urls.length, 0);
});

Deno.test("toCandles drops candles with missing or non-numeric prices", () => {
  const bad = { time: `${START / 1000}`, mid: { o: "x", h: "1", l: "1", c: "1" } };
  assertEquals(toCandles([bad, { time: `${START / 1000}` }], "1h"), []);
});

Deno.test("every chartable symbol has an OANDA instrument, and only those", () => {
  assertEquals(Object.keys(OANDA_INSTRUMENTS).sort(), Object.keys(CHART_SYMBOLS).sort());
});
