/**
 * Test harness for edge-function entry points that call Deno.serve at import:
 * capture the handler instead of binding a port, and stub global fetch so
 * tests can assert exactly which outbound calls a request triggered.
 */
export type Handler = (req: Request) => Promise<Response>;

export async function loadServeHandler(importModule: () => Promise<unknown>): Promise<Handler> {
  const desc = Object.getOwnPropertyDescriptor(Deno, 'serve')!;
  let handler: Handler | undefined;
  Object.defineProperty(Deno, 'serve', {
    configurable: true,
    value: (h: Handler) => {
      handler = h;
      return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
    },
  });
  try {
    await importModule();
  } finally {
    Object.defineProperty(Deno, 'serve', desc);
  }
  if (!handler) throw new Error('module did not register a Deno.serve handler');
  return handler;
}

export interface RecordedCall {
  url: string;
  headers: Headers;
  body: string | null;
}

/**
 * Run `fn` with global fetch replaced by `route`. Every outbound call is
 * recorded (url, headers, body) and returned for assertions.
 */
export async function withFetchStub<T>(
  route: (call: RecordedCall) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<{ result: T; calls: RecordedCall[] }> {
  const real = globalThis.fetch;
  const calls: RecordedCall[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const call: RecordedCall = {
      url: req.url,
      headers: new Headers(init?.headers ?? req.headers),
      body: init?.body != null ? String(init.body) : (req.body ? await req.text() : null),
    };
    calls.push(call);
    return await route(call);
  };
  try {
    return { result: await fn(), calls };
  } finally {
    globalThis.fetch = real;
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Silence console noise from the function's logger for the duration of fn. */
export async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    log: console.log, info: console.info, warn: console.warn, error: console.error,
  };
  console.log = console.info = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}
