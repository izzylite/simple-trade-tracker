// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock _shared/tradingview.test.ts
//
// The socket boundary is faked (deps.connect); nothing here touches the network.
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  barsToCandles,
  decodeFrames,
  encodeFrame,
  fetchTradingViewCandles,
  TV_MAX_BARS,
  type TvBar,
} from "./tradingview.ts";
import type { TextSocket } from "./tlsWebSocket.ts";
import { CHART_SYMBOLS, TRADINGVIEW_SYMBOLS } from "./chartSymbols.ts";

const HOUR = 3_600_000;
const sec = (ms: number) => ms / 1000;
const START = Date.UTC(2026, 11, 28, 0, 0, 0); // Mon 28 Dec 2026
const END = Date.UTC(2026, 11, 28, 23, 59, 59);

const bar = (ms: number, close: number): TvBar => [sec(ms), close, close + 1, close - 1, close, 10];
const timescale = (bars: TvBar[]) =>
  encodeFrame("timescale_update", ["cs_x", { sds_1: { s: bars.map((v, i) => ({ i, v })) } }]);
const completed = encodeFrame("series_completed", ["cs_x", "sds_1", "s1"]);

interface FakeServer {
  connect: () => Promise<TextSocket>;
  sent: string[];
  closed: () => boolean;
}

/** A socket that replies with `messages` once the client has sent its opening frames. */
function fakeServer(messages: string[], opts: { hang?: boolean } = {}): FakeServer {
  const sent: string[] = [];
  let closed = false;
  const socket: TextSocket = {
    send: (text) => {
      sent.push(text);
      return Promise.resolve();
    },
    async *messages() {
      for (const m of messages) yield m;
      if (opts.hang) await new Promise(() => {});
    },
    close: () => {
      closed = true;
    },
  };
  return { connect: () => Promise.resolve(socket), sent, closed: () => closed };
}

const fetchWith = (server: FakeServer, interval = "1h" as const, start = START, end = END) =>
  fetchTradingViewCandles("OANDA:EURUSD", interval, start, end, {
    connect: server.connect,
    timeoutMs: 200,
    nowMs: () => END + HOUR,
  });

/** 48 hourly bars ending at END: enough history to cover the 24-bar window. */
const twoDaysHourly = () =>
  Array.from({ length: 48 }, (_, i) => bar(START - 24 * HOUR + i * HOUR, 1 + i / 100));

Deno.test("decodeFrames splits one message carrying several frames", () => {
  const raw = encodeFrame("a", [1]) + "~m~4~m~~h~7";
  assertEquals(decodeFrames(raw), ['{"m":"a","p":[1]}', "~h~7"]);
});

Deno.test("barsToCandles: an FX daily bar opening 22:00 UTC is labelled the next day", () => {
  const sunOpen = Date.UTC(2026, 11, 27, 22, 0, 0);
  assertEquals(barsToCandles([bar(sunOpen, 1)], "1day")[0].datetime, "2026-12-28");
});

Deno.test("barsToCandles: a summer (EDT) daily bar opening 21:00 UTC is also the next day", () => {
  const open = Date.UTC(2026, 5, 14, 21, 0, 0);
  assertEquals(barsToCandles([bar(open, 1)], "1day")[0].datetime, "2026-06-15");
});

Deno.test("barsToCandles: a crypto daily bar at 00:00 UTC keeps its date", () => {
  assertEquals(barsToCandles([bar(START, 1)], "1day")[0].datetime, "2026-12-28");
});

Deno.test("barsToCandles: intraday is UTC date-time, ascending, duplicates and NaN dropped", () => {
  const candles = barsToCandles(
    [bar(START + HOUR, 2), bar(START, 1), bar(START, 9), [sec(START + 2 * HOUR), NaN, 1, 1, 1]],
    "1h",
  );
  assertEquals(candles.map((c) => [c.datetime, c.close]), [
    ["2026-12-28 00:00:00", 1],
    ["2026-12-28 01:00:00", 2],
  ]);
});

Deno.test("fetch: returns only the window's bars, oldest first", async () => {
  const candles = await fetchWith(fakeServer([timescale(twoDaysHourly()), completed]));
  assertEquals([candles?.length, candles?.[0].datetime], [24, "2026-12-28 00:00:00"]);
});

Deno.test("fetch: asks for the window's bar count strictly before its end", async () => {
  const server = fakeServer([timescale(twoDaysHourly()), completed]);
  await fetchWith(server);
  const series = server.sent.find((f) => f.includes("create_series"))!;
  assert(series.includes(`["bar_count",${sec(END) + 1},24]`), series);
});

Deno.test("fetch: heartbeats are echoed back", async () => {
  const server = fakeServer(["~m~4~m~~h~3", timescale(twoDaysHourly()), completed]);
  await fetchWith(server);
  assert(server.sent.includes("~m~4~m~~h~3"));
});

Deno.test("fetch: a window with no bars inside (market closed) is [], not null", async () => {
  const friday = [bar(START - 3 * 24 * HOUR, 1), bar(START - 3 * 24 * HOUR + HOUR, 1)];
  assertEquals(await fetchWith(fakeServer([timescale(friday), completed])), []);
});

Deno.test("fetch: no bars at all (older than anonymous reach) is null", async () => {
  assertEquals(await fetchWith(fakeServer([timescale([]), completed])), null);
});

Deno.test("fetch: history ending inside the window is null, not a partial answer", async () => {
  const lateHalf = [bar(START + 12 * HOUR, 1), bar(START + 13 * HOUR, 1)];
  assertEquals(await fetchWith(fakeServer([timescale(lateHalf), completed])), null);
});

Deno.test("fetch: a symbol_error is null", async () => {
  const server = fakeServer([encodeFrame("symbol_error", ["cs_x", "sds_sym_1", "invalid"])]);
  assertEquals(await fetchWith(server), null);
});

Deno.test("fetch: server closing before series_completed is null", async () => {
  assertEquals(await fetchWith(fakeServer([timescale(twoDaysHourly())])), null);
});

Deno.test("fetch: a stalled server times out to null and the socket is closed", async () => {
  const server = fakeServer([timescale(twoDaysHourly())], { hang: true });
  assertEquals([await fetchWith(server), server.closed()], [null, true]);
});

Deno.test("fetch: a connect failure is null", async () => {
  const candles = await fetchTradingViewCandles("OANDA:EURUSD", "1h", START, END, {
    connect: () => Promise.reject(new Error("refused")),
    nowMs: () => END + HOUR,
  });
  assertEquals(candles, null);
});

Deno.test("fetch: a window older than anonymous reach is null, no socket", async () => {
  const server = fakeServer([timescale(twoDaysHourly()), completed]);
  const candles = await fetchTradingViewCandles("OANDA:EURUSD", "5min", START, START + HOUR, {
    connect: server.connect,
    nowMs: () => START + 30 * 24 * HOUR,
  });
  assertEquals([candles, server.sent.length], [null, 0]);
});

Deno.test("fetch: beforeConnect runs before the socket, and its rejection propagates", async () => {
  const server = fakeServer([timescale(twoDaysHourly()), completed]);
  const veto = new Error("budget");
  const result = await fetchTradingViewCandles("OANDA:EURUSD", "1h", START, END, {
    connect: server.connect,
    nowMs: () => END + HOUR,
    beforeConnect: () => Promise.reject(veto),
  }).catch((e) => e);
  assertEquals([result, server.sent.length], [veto, 0]);
});

Deno.test("fetch: a window over the bar cap is null without opening a socket", async () => {
  const server = fakeServer([completed]);
  const end = START + TV_MAX_BARS * 60_000;
  const candles = await fetchWith(server, "1min" as never, START, end);
  assertEquals([candles, server.sent.length], [null, 0]);
});

Deno.test("every chartable symbol has a TradingView symbol", () => {
  assertEquals(Object.keys(TRADINGVIEW_SYMBOLS).sort(), Object.keys(CHART_SYMBOLS).sort());
});
