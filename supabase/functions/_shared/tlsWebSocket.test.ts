// Run from supabase/functions:
//   DENO_NO_PACKAGE_JSON=1 deno test --no-check --no-lock _shared/tlsWebSocket.test.ts
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  encodeClientFrame,
  expectedAccept,
  OP_CLOSE,
  OP_TEXT,
  parseFrame,
} from "./tlsWebSocket.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const MASK = new Uint8Array([1, 2, 3, 4]);

/** A server frame (unmasked), as TradingView sends them. */
function serverFrame(opcode: number, payload: Uint8Array, fin = true): Uint8Array {
  const len = payload.length;
  const head = len < 126 ? [len] : [126, len >> 8, len & 0xff];
  return new Uint8Array([(fin ? 0x80 : 0) | opcode, ...head, ...payload]);
}

Deno.test("expectedAccept matches the RFC 6455 worked example", async () => {
  assertEquals(await expectedAccept("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

Deno.test("client frame: FIN + text opcode, mask bit and masked payload", () => {
  const frame = encodeClientFrame(OP_TEXT, enc.encode("hi"), MASK);
  assertEquals([...frame], [0x81, 0x82, 1, 2, 3, 4, "h".charCodeAt(0) ^ 1, "i".charCodeAt(0) ^ 2]);
});

Deno.test("client frame over 125 bytes uses the 16-bit length and round-trips", () => {
  const text = "x".repeat(300);
  const parsed = parseFrame(encodeClientFrame(OP_TEXT, enc.encode(text), MASK));
  assertEquals(dec.decode(parsed!.frame.payload), text);
});

Deno.test("client frame over 64 KiB uses the 64-bit length and round-trips", () => {
  const text = "y".repeat(70_000);
  const parsed = parseFrame(encodeClientFrame(OP_TEXT, enc.encode(text), MASK));
  assertEquals(parsed!.frame.payload.length, 70_000);
});

Deno.test("parseFrame: unmasked server frame reports its size, so frames can be chained", () => {
  const a = serverFrame(OP_TEXT, enc.encode("one"));
  const b = serverFrame(OP_CLOSE, new Uint8Array(0));
  const parsed = parseFrame(new Uint8Array([...a, ...b]));
  assertEquals(parsed!.size, a.length);
});

Deno.test("parseFrame: incomplete frame needs more bytes", () => {
  const whole = serverFrame(OP_TEXT, enc.encode("x".repeat(200)));
  assertEquals(parseFrame(whole.subarray(0, whole.length - 1)), null);
});

Deno.test("parseFrame: FIN clear marks a fragment", () => {
  const parsed = parseFrame(serverFrame(OP_TEXT, enc.encode("part"), false));
  assertEquals(parsed!.frame.fin, false);
});
