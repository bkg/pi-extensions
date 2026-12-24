import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CancelledError,
  RequestError,
  request,
  type FetchImpl,
  type RequestOptions,
} from "../http.ts";

interface Call {
  url: string;
  init?: RequestInit;
}

function makeStub(responses: Array<() => Response>): {
  fetchImpl: FetchImpl;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`unexpected fetch call ${calls.length}: ${url}`);
    return next();
  };
  return { fetchImpl, calls };
}

function baseOptions(
  fetchImpl: FetchImpl,
  overrides: Partial<RequestOptions> = {},
): RequestOptions {
  return {
    timeoutMs: 1_000,
    maxBytes: 2 * 1024 * 1024,
    allowHosts: ["www.bing.com"],
    fetchImpl,
    ...overrides,
  };
}

function redirect(location?: string, status = 302): Response {
  return new Response(null, {
    status,
    headers: location === undefined ? {} : { location },
  });
}

async function expectReason(
  promise: Promise<unknown>,
  reason: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(
      error instanceof RequestError,
      `expected RequestError, got ${String(error)}`,
    );
    assert.equal(error.reason, reason);
    assert.equal(error.message, reason);
    return true;
  });
}

test("request follows a same-host redirect (relative and absolute Location)", async () => {
  const relative = makeStub([
    () => redirect("/next"),
    () => new Response("ok", { status: 200 }),
  ]);
  const result = await request(
    "https://www.bing.com/search?q=x",
    baseOptions(relative.fetchImpl, { headers: { "user-agent": "test" } }),
  );
  assert.deepEqual(
    { status: result.status, url: result.url, body: result.body },
    { status: 200, url: "https://www.bing.com/next", body: "ok" },
  );
  assert.equal(relative.calls.length, 2);
  assert.equal(relative.calls[0]?.init?.redirect, "manual");
  assert.equal(relative.calls[1]?.init?.redirect, "manual");
  assert.equal(
    relative.calls[0]?.init?.signal,
    relative.calls[1]?.init?.signal,
  );
  assert.deepEqual(relative.calls[0]?.init?.headers, { "user-agent": "test" });

  const absolute = makeStub([
    () => redirect("https://www.bing.com/absolute?q=y"),
    () => new Response("absolute ok", { status: 200 }),
  ]);
  const absoluteResult = await request(
    "https://www.bing.com/",
    baseOptions(absolute.fetchImpl),
  );
  assert.equal(absoluteResult.url, "https://www.bing.com/absolute?q=y");
  assert.equal(absoluteResult.body, "absolute ok");
  assert.equal(absolute.calls.length, 2);
});

test("request rejects off-allowlist and over-limit redirects", async () => {
  const offAllowlist = makeStub([
    () => redirect("https://169.254.169.254/latest"),
  ]);
  await expectReason(
    request("https://www.bing.com/", baseOptions(offAllowlist.fetchImpl)),
    "invalid redirect",
  );
  assert.equal(
    offAllowlist.calls.length,
    1,
    "second hop must never be requested",
  );

  const credentials = makeStub([
    () => redirect("http://user:pass@www.bing.com/"),
  ]);
  await expectReason(
    request("https://www.bing.com/", baseOptions(credentials.fetchImpl)),
    "invalid redirect",
  );

  const ftp = makeStub([() => redirect("ftp://www.bing.com/")]);
  await expectReason(
    request("https://www.bing.com/", baseOptions(ftp.fetchImpl)),
    "invalid redirect",
  );

  const missing = makeStub([() => redirect()]);
  await expectReason(
    request("https://www.bing.com/", baseOptions(missing.fetchImpl)),
    "invalid redirect",
  );

  const unsupportedStatus = makeStub([() => redirect("/next", 300)]);
  await expectReason(
    request("https://www.bing.com/", baseOptions(unsupportedStatus.fetchImpl)),
    "invalid redirect",
  );

  const tooMany = makeStub([
    () => redirect("/r1"),
    () => redirect("/r2"),
    () => redirect("/r3"),
    () => redirect("/r4"),
    () => new Response("never", { status: 200 }),
  ]);
  await expectReason(
    request("https://www.bing.com/start", baseOptions(tooMany.fetchImpl)),
    "too many redirects",
  );
  assert.equal(tooMany.calls.length, 4, "initial request plus three hops");

  const crossHostAllowlist = makeStub([
    () => redirect("https://bing.com/x"),
    () => new Response("bing ok", { status: 200 }),
  ]);
  const result = await request(
    "https://www.bing.com/",
    baseOptions(crossHostAllowlist.fetchImpl, {
      allowHosts: ["www.bing.com", "bing.com"],
    }),
  );
  assert.equal(result.url, "https://bing.com/x");
  assert.equal(result.body, "bing ok");
});

test("request aborts a body over maxBytes", async () => {
  const body = "a".repeat(3 * 1024 * 1024);
  const stub = makeStub([() => new Response(body, { status: 200 })]);
  await expectReason(
    request(
      "https://www.bing.com/",
      baseOptions(stub.fetchImpl, { maxBytes: 2 * 1024 * 1024 }),
    ),
    "response too large",
  );
});

test("request times out", async () => {
  const fetchImpl: FetchImpl = () =>
    new Promise((resolve) => {
      setTimeout(() => resolve(new Response("late", { status: 200 })), 200);
    });
  await expectReason(
    request("https://www.bing.com/", baseOptions(fetchImpl, { timeoutMs: 20 })),
    "timeout",
  );
});

test("request cancels the response reader when the caller aborts mid-body", async () => {
  const controller = new AbortController();
  let cancelled = false;
  let markReadStarted: () => void = () => {};
  const readStarted = new Promise<void>((resolve) => {
    markReadStarted = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    pull() {
      markReadStarted();
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchImpl: FetchImpl = async () => new Response(body, { status: 200 });

  const pending = request(
    "https://www.bing.com/",
    baseOptions(fetchImpl, { timeoutMs: 1_000, signal: controller.signal }),
  );
  await readStarted;
  controller.abort();

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(
      error instanceof CancelledError,
      `expected CancelledError, got ${String(error)}`,
    );
    return true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test("request reports a caller abort as cancelled", async () => {
  const controller = new AbortController();
  const fetchImpl: FetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true },
      );
    });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(
    request(
      "https://www.bing.com/",
      baseOptions(fetchImpl, { timeoutMs: 1_000, signal: controller.signal }),
    ),
    (error: unknown) => {
      assert.ok(
        error instanceof CancelledError,
        `expected CancelledError, got ${String(error)}`,
      );
      assert.equal(error.reason, "cancelled");
      assert.equal(error.message, "cancelled");
      return true;
    },
  );
});

test("request maps fetch failures to network error", async () => {
  const fetchImpl: FetchImpl = async () => {
    throw new TypeError("fetch failed");
  };
  await expectReason(
    request("https://www.bing.com/", baseOptions(fetchImpl)),
    "network error",
  );
});

test("request exposes the final response headers", async () => {
  const stub = makeStub([
    () => new Response("ok", { headers: { "X-Test": "yes" } }),
  ]);
  const result = await request(
    "https://www.bing.com/",
    baseOptions(stub.fetchImpl),
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("x-test"), "yes");
});

test("request returns non-2xx status with an empty body", async () => {
  const stub = makeStub([
    () =>
      new Response("slow down", {
        status: 429,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
  ]);
  const result = await request(
    "https://www.bing.com/",
    baseOptions(stub.fetchImpl),
  );
  assert.equal(result.status, 429);
  assert.equal(result.body, "");
  assert.equal(result.contentType, "text/plain; charset=utf-8");
  assert.equal(result.url, "https://www.bing.com/");
});

test("request reports non-2xx status even when the body exceeds maxBytes", async () => {
  const stub = makeStub([
    () =>
      new Response("x".repeat(2 * 1024 * 1024 + 1), {
        status: 500,
      }),
  ]);
  const result = await request(
    "https://www.bing.com/",
    baseOptions(stub.fetchImpl, { maxBytes: 2 * 1024 * 1024 }),
  );
  assert.equal(result.status, 500);
  assert.equal(result.body, "");
});
