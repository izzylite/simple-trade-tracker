/**
 * Minimal RFC 6455 WebSocket client (text messages) over Deno.connectTls.
 *
 * Why not the runtime `WebSocket`: Deno offers HTTP/2 in the TLS ALPN for
 * WebSockets, and some servers (TradingView's chart socket) answer that with a
 * fatal `NoApplicationProtocol` alert. Pinning ALPN to `http/1.1` and doing the
 * upgrade by hand works everywhere.
 *
 * Scope: client→server text frames (masked, as the RFC requires), server→client
 * text frames (fragmented or not), ping→pong, close. Binary frames are ignored.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HEADER_BYTES = 16 * 1024;
const READ_CHUNK = 64 * 1024;

export const OP_CONTINUATION = 0x0;
export const OP_TEXT = 0x1;
export const OP_CLOSE = 0x8;
export const OP_PING = 0x9;
export const OP_PONG = 0xa;

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Uint8Array;
}

export interface TextSocket {
  send(text: string): Promise<void>;
  /** Text messages until the server closes (or the connection drops). */
  messages(): AsyncGenerator<string>;
  close(): void;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** One masked client frame (FIN set). `mask` is injectable for tests. */
export function encodeClientFrame(
  opcode: number,
  payload: Uint8Array,
  mask: Uint8Array = crypto.getRandomValues(new Uint8Array(4)),
): Uint8Array {
  const len = payload.length;
  const extra = len < 126 ? 0 : len <= 0xffff ? 2 : 8;
  const out = new Uint8Array(2 + extra + 4 + len);
  const view = new DataView(out.buffer);
  out[0] = 0x80 | opcode;
  if (extra === 0) out[1] = 0x80 | len;
  else if (extra === 2) {
    out[1] = 0x80 | 126;
    view.setUint16(2, len);
  } else {
    out[1] = 0x80 | 127;
    view.setBigUint64(2, BigInt(len));
  }
  out.set(mask, 2 + extra);
  const body = 2 + extra + 4;
  for (let i = 0; i < len; i++) out[body + i] = payload[i] ^ mask[i % 4];
  return out;
}

/** Parse one frame from the start of `buf`, or null when more bytes are needed. */
export function parseFrame(buf: Uint8Array): { frame: WsFrame; size: number } | null {
  if (buf.length < 2) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = view.getUint16(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(view.getBigUint64(2));
    offset = 10;
  }
  const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
  if (masked) offset += 4;
  if (buf.length < offset + len) return null;
  const payload = buf.slice(offset, offset + len);
  if (maskKey) for (let i = 0; i < len; i++) payload[i] ^= maskKey[i % 4];
  return {
    frame: { fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, payload },
    size: offset + len,
  };
}

/** The Sec-WebSocket-Accept value a server must answer `key` with. */
export async function expectedAccept(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", enc.encode(key + WS_GUID));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

async function writeAll(conn: Deno.Conn, data: Uint8Array): Promise<void> {
  let written = 0;
  while (written < data.length) written += await conn.write(data.subarray(written));
}

/** Byte offset just past the first CRLFCRLF, or -1. */
function headerEnd(buf: Uint8Array): number {
  for (let i = 3; i < buf.length; i++) {
    if (buf[i - 3] === 13 && buf[i - 2] === 10 && buf[i - 1] === 13 && buf[i] === 10) return i + 1;
  }
  return -1;
}

/** Read the HTTP upgrade response; returns its header text and any frame bytes after it. */
async function readUpgrade(conn: Deno.Conn): Promise<{ head: string; rest: Uint8Array }> {
  let buf: Uint8Array = new Uint8Array(0);
  const chunk = new Uint8Array(READ_CHUNK);
  while (buf.length <= MAX_HEADER_BYTES) {
    const end = headerEnd(buf);
    if (end >= 0) return { head: dec.decode(buf.subarray(0, end)), rest: buf.slice(end) };
    const n = await conn.read(chunk);
    if (n === null) throw new Error("connection closed during WebSocket upgrade");
    buf = concat(buf, chunk.subarray(0, n));
  }
  throw new Error("WebSocket upgrade response too large");
}

async function* readMessages(
  conn: Deno.Conn,
  initial: Uint8Array,
  send: (opcode: number, payload: Uint8Array) => Promise<void>,
): AsyncGenerator<string> {
  let buf = initial;
  let parts: Uint8Array[] = [];
  const chunk = new Uint8Array(READ_CHUNK);
  while (true) {
    const parsed = parseFrame(buf);
    if (!parsed) {
      const n = await conn.read(chunk);
      if (n === null) return;
      buf = concat(buf, chunk.subarray(0, n));
      continue;
    }
    buf = buf.slice(parsed.size);
    const { fin, opcode, payload } = parsed.frame;
    if (opcode === OP_CLOSE) return;
    if (opcode === OP_PING) {
      await send(OP_PONG, payload);
      continue;
    }
    if (opcode !== OP_TEXT && opcode !== OP_CONTINUATION) continue;
    parts.push(payload);
    if (!fin) continue;
    yield dec.decode(parts.reduce(concat, new Uint8Array(0)));
    parts = [];
  }
}

/** Extra request headers as raw lines; CR/LF in a name or value would inject headers. */
function headerLines(headers: Record<string, string>): string {
  return Object.entries(headers).map(([name, value]) => {
    if (/[\r\n:]/.test(name) || /[\r\n]/.test(value)) throw new Error("invalid header");
    return `${name}: ${value}\r\n`;
  }).join("");
}

/** Open a `wss://` connection with ALPN pinned to http/1.1. Throws on any handshake failure. */
export async function connectTextSocket(
  url: string,
  headers: Record<string, string> = {},
): Promise<TextSocket> {
  const u = new URL(url);
  if (u.protocol !== "wss:") throw new Error("only wss:// is supported");
  const extraHeaders = headerLines(headers);
  const conn = await Deno.connectTls({
    hostname: u.hostname,
    port: u.port ? Number(u.port) : 443,
    alpnProtocols: ["http/1.1"],
  });
  try {
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    await writeAll(conn, enc.encode(
      `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
        `${extraHeaders}\r\n`,
    ));
    const { head, rest } = await readUpgrade(conn);
    const accept = /^sec-websocket-accept:\s*(\S+)/im.exec(head)?.[1];
    if (!/^HTTP\/1\.1 101 /.test(head) || accept !== await expectedAccept(key)) {
      throw new Error("WebSocket upgrade rejected");
    }
    const send = (opcode: number, payload: Uint8Array) =>
      writeAll(conn, encodeClientFrame(opcode, payload));
    return {
      send: (text) => send(OP_TEXT, enc.encode(text)),
      messages: () => readMessages(conn, rest, send),
      close: () => {
        try {
          conn.close();
        } catch { /* already closed */ }
      },
    };
  } catch (err) {
    try {
      conn.close();
    } catch { /* already closed */ }
    throw err;
  }
}
