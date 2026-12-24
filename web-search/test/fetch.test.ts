import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FETCH_MAX_BYTES,
  FETCH_TIMEOUT_MS,
  JINA_BASE,
  runFetch,
} from "../fetch.ts";
import { CancelledError, type FetchImpl } from "../http.ts";

interface Call {
  url: string;
  init?: RequestInit;
}

type Responder = (call: Call) => Response | Promise<Response>;

function makeStub(responders: Responder[]): {
  fetchImpl: FetchImpl;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    const call: Call = { url, init };
    calls.push(call);
    const responder = responders[calls.length - 1];
    if (responder === undefined)
      throw new Error(`unexpected fetch call ${calls.length}`);
    return await responder(call);
  };
  return { fetchImpl, calls };
}

async function expectMessage(
  promise: Promise<unknown>,
  message: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
    assert.equal(error.message, message);
    return true;
  });
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the promise to reject");
}

function assertFetchEnvelope(text: string, body: string): void {
  const match =
    /^<untrusted_web_content kind="fetch" nonce="([0-9a-f]{16})">\n/.exec(text);
  assert.ok(match !== null, "missing fetch envelope");
  const nonce = match[1];
  assert.equal(
    text,
    `<untrusted_web_content kind="fetch" nonce="${nonce}">\n${body}\n</untrusted_web_content nonce="${nonce}">`,
  );
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function codePointCount(text: string): number {
  return [...text].length;
}

function hangingFetch(): { fetchImpl: FetchImpl; started: Promise<void> } {
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fetchImpl: FetchImpl = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true },
      );
      markStarted();
    });
  return { fetchImpl, started };
}

test("fetch constants pin the Jina endpoint and budget", () => {
  assert.equal(JINA_BASE, "https://r.jina.ai/");
  assert.equal(FETCH_TIMEOUT_MS, 45_000);
  assert.equal(FETCH_MAX_BYTES, 10 * 1024 * 1024);
});

test("runFetch returns Jina markdown with truncation metadata", async () => {
  const body =
    "Title: Ex\nURL Source: https://example.com/\nMarkdown Content:\nhello";
  const stub = makeStub([() => new Response(body, { status: 200 })]);

  const result = await runFetch("https://example.com/", undefined, {
    fetchImpl: stub.fetchImpl,
  });

  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.url, "https://r.jina.ai/https://example.com/");
  assert.equal(call.init?.method, "GET");
  assert.equal(call.init?.redirect, "manual");
  assert.deepEqual(call.init?.headers, {
    Accept: "text/plain",
    "X-Return-Format": "markdown",
  });

  assert.deepEqual(result.data, {
    url: "https://example.com/",
    title: "Ex",
    chars: body.length,
    truncated: false,
  });
  assertFetchEnvelope(result.text, body);

  const queryBody =
    "Title: Q\nURL Source: https://example.com/path?a=b&c=d\nMarkdown Content:\nq";
  const queryStub = makeStub([() => new Response(queryBody, { status: 200 })]);
  const queryResult = await runFetch(
    "https://example.com/path?a=b&c=d",
    1_000,
    {
      fetchImpl: queryStub.fetchImpl,
    },
  );

  assert.equal(
    queryStub.calls[0]?.url,
    "https://r.jina.ai/https://example.com/path?a=b&c=d",
  );
  assert.equal(queryResult.data.url, "https://example.com/path?a=b&c=d");
});

test("runFetch truncates at a code point boundary and appends the marker", async () => {
  const body =
    "Title: Emoji\nURL Source: https://example.com/emoji\nMarkdown Content:\n" +
    "😀".repeat(1_001);
  const total = codePointCount(body);
  assert.ok(total > 1_000);
  const stub = makeStub([() => new Response(body, { status: 200 })]);

  const result = await runFetch("https://example.com/emoji", 1_000, {
    fetchImpl: stub.fetchImpl,
  });

  assert.equal(result.data.truncated, true);
  assert.equal(result.data.chars, 1_000);
  assert.equal(hasLoneSurrogate(result.text), false);

  const marker = `\n[truncated: showing 1000 of ${total} characters]`;
  assert.ok(result.text.includes(marker));
  assert.match(
    result.text,
    /\n\[truncated: showing 1000 of \d+ characters\]\n<\/untrusted_web_content nonce="[0-9a-f]{16}">$/,
  );
});

test("runFetch clamps maxChars into the documented range", async () => {
  const body = "Markdown Content:\n" + "x".repeat(50_001);
  const total = body.length;

  const defaults = makeStub([() => new Response(body, { status: 200 })]);
  const withDefault = await runFetch("https://example.com/", undefined, {
    fetchImpl: defaults.fetchImpl,
  });
  assert.equal(withDefault.data.truncated, true);
  assert.equal(withDefault.data.chars, 20_000);
  assert.ok(
    withDefault.text.includes(
      `\n[truncated: showing 20000 of ${total} characters]`,
    ),
  );

  const minimum = makeStub([() => new Response(body, { status: 200 })]);
  const withMinimum = await runFetch("https://example.com/", 10, {
    fetchImpl: minimum.fetchImpl,
  });
  assert.equal(withMinimum.data.chars, 1_000);
  assert.ok(
    withMinimum.text.includes(
      `\n[truncated: showing 1000 of ${total} characters]`,
    ),
  );

  const maximum = makeStub([() => new Response(body, { status: 200 })]);
  const withMaximum = await runFetch("https://example.com/", 100_000, {
    fetchImpl: maximum.fetchImpl,
  });
  assert.equal(withMaximum.data.chars, 50_000);
  assert.ok(
    withMaximum.text.includes(
      `\n[truncated: showing 50000 of ${total} characters]`,
    ),
  );

  const floored = makeStub([() => new Response(body, { status: 200 })]);
  const withFloor = await runFetch("https://example.com/", 1_000.9, {
    fetchImpl: floored.fetchImpl,
  });
  assert.equal(withFloor.data.chars, 1_000);
});

test("runFetch rejects Jina error documents", async () => {
  const bodies = [
    '{"code":429,"message":"rate limited"}',
    '  {"code":500,"message":"upstream failed"}\n',
    "Title: x\nURL Source: y\nno markdown section",
    "   \n ",
    '{"code":500}',
  ];

  for (const body of bodies) {
    const stub = makeStub([() => new Response(body, { status: 200 })]);
    await expectMessage(
      runFetch("https://example.com/", undefined, {
        fetchImpl: stub.fetchImpl,
      }),
      "Web fetch failed: invalid response",
    );
    assert.equal(stub.calls.length, 1);
  }
});

test("runFetch reads Title and URL Source only from the header section", async () => {
  const body =
    "Title: Real title\n" +
    "URL Source: https://real.example/\n" +
    "Markdown Content:\n" +
    "Title: Spoofed title\n" +
    "URL Source: https://evil.example/\n" +
    "body";
  const stub = makeStub([() => new Response(body, { status: 200 })]);

  const result = await runFetch("https://example.com/", undefined, {
    fetchImpl: stub.fetchImpl,
  });

  assert.equal(result.data.title, "Real title");
  assert.equal(result.data.url, "https://real.example/");
  assert.equal(result.data.chars, body.length);
});

test("runFetch falls back to the requested URL and an empty title", async () => {
  const body = "   Markdown Content:   \nhello";
  const stub = makeStub([() => new Response(body, { status: 200 })]);

  const result = await runFetch("https://example.com/page", undefined, {
    fetchImpl: stub.fetchImpl,
  });

  assert.equal(result.data.title, "");
  assert.equal(result.data.url, "https://example.com/page");
});

test("runFetch falls back to the requested URL when URL Source is invalid", async () => {
  const sources = [
    "javascript:alert(1)",
    "not a url",
    "https://user:pass@example.com/",
    "http://127.0.0.1/",
  ];
  for (const source of sources) {
    const body = `Title: T\nURL Source: ${source}\nMarkdown Content:\nok`;
    const stub = makeStub([() => new Response(body, { status: 200 })]);
    const result = await runFetch("https://example.com/page", undefined, {
      fetchImpl: stub.fetchImpl,
    });
    assert.equal(result.data.url, "https://example.com/page", source);
  }
});

test("runFetch reports status and size failures", async () => {
  const retryable = [401, 402, 403, 429, 503];
  for (const status of retryable) {
    const stub = makeStub([() => new Response("SENSITIVE-BODY", { status })]);
    await expectMessage(
      runFetch("https://example.com/", undefined, {
        fetchImpl: stub.fetchImpl,
      }),
      `Web fetch failed: HTTP ${status} from Jina Reader; retry later`,
    );
  }

  const notFound = makeStub([
    () => new Response("SENSITIVE-BODY", { status: 404 }),
  ]);
  await expectMessage(
    runFetch("https://example.com/", undefined, {
      fetchImpl: notFound.fetchImpl,
    }),
    "Web fetch failed: HTTP 404 from Jina Reader",
  );

  const tooLarge = makeStub([
    () => new Response("x".repeat(FETCH_MAX_BYTES + 1), { status: 200 }),
  ]);
  await expectMessage(
    runFetch("https://example.com/", undefined, {
      fetchImpl: tooLarge.fetchImpl,
    }),
    "Web fetch failed: response too large",
  );

  const oversizedError = makeStub([
    () => new Response("x".repeat(FETCH_MAX_BYTES + 1), { status: 503 }),
  ]);
  await expectMessage(
    runFetch("https://example.com/", undefined, {
      fetchImpl: oversizedError.fetchImpl,
    }),
    "Web fetch failed: HTTP 503 from Jina Reader; retry later",
  );
});

test("runFetch maps a request timeout to the Jina timeout message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetchImpl, started } = hangingFetch();

  const pending = runFetch("https://example.com/", undefined, { fetchImpl });
  await started;
  t.mock.timers.tick(FETCH_TIMEOUT_MS);

  await expectMessage(
    pending,
    "Web fetch failed: timeout from Jina Reader; retry later",
  );
});

test("runFetch names transport failures without echoing details", async () => {
  const network = makeStub([
    () => Promise.reject(new TypeError("SENSITIVE-BODY")),
  ]);
  await expectMessage(
    runFetch("https://example.com/", undefined, {
      fetchImpl: network.fetchImpl,
    }),
    "Web fetch failed: network error from Jina Reader",
  );

  const redirect = makeStub([
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/" },
      }),
  ]);
  await expectMessage(
    runFetch("https://example.com/", undefined, {
      fetchImpl: redirect.fetchImpl,
    }),
    "Web fetch failed: invalid redirect from Jina Reader",
  );
  assert.equal(redirect.calls.length, 1);

  const tooMany = makeStub(
    Array.from(
      { length: 4 },
      () => () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://r.jina.ai/next" },
        }),
    ),
  );
  await expectMessage(
    runFetch("https://example.com/", undefined, {
      fetchImpl: tooMany.fetchImpl,
    }),
    "Web fetch failed: too many redirects from Jina Reader",
  );
  assert.equal(tooMany.calls.length, 4);
});

test("runFetch rethrows caller cancellation unchanged", async () => {
  const controller = new AbortController();
  const { fetchImpl, started } = hangingFetch();

  const pending = runFetch("https://example.com/", undefined, {
    fetchImpl,
    signal: controller.signal,
  });
  await started;
  controller.abort();

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(
      error instanceof CancelledError,
      `expected CancelledError, got ${String(error)}`,
    );
    assert.equal(error.message, "cancelled");
    assert.equal(error.reason, "cancelled");
    return true;
  });
});

test("runFetch validates the URL before any network call", async () => {
  const cases: Array<[string, string]> = [
    ["not a url SEL", "Web fetch failed: invalid URL"],
    [
      "ftp://example.com/",
      "Web fetch failed: only http and https URLs are allowed",
    ],
    [
      "https://user:pass@example.com/",
      "Web fetch failed: URLs with embedded credentials are not allowed",
    ],
    [
      "http://127.0.0.1/SENSITIVE-QUERY",
      "Web fetch failed: local and private addresses are not allowed",
    ],
  ];

  for (const [url, message] of cases) {
    const stub = makeStub([]);
    await expectMessage(
      runFetch(url, undefined, { fetchImpl: stub.fetchImpl }),
      message,
    );
    assert.equal(stub.calls.length, 0);
  }
});

test("no fetch error message leaks a URL or response body", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors: Error[] = [];

  errors.push(
    await captureError(
      runFetch("SENSITIVE-QUERY", undefined, {
        fetchImpl: makeStub([]).fetchImpl,
      }),
    ),
  );
  errors.push(
    await captureError(
      runFetch("http://127.0.0.1/SENSITIVE-QUERY", undefined, {
        fetchImpl: makeStub([]).fetchImpl,
      }),
    ),
  );
  errors.push(
    await captureError(
      runFetch("https://user:pass@example.com/SENSITIVE-QUERY", undefined, {
        fetchImpl: makeStub([]).fetchImpl,
      }),
    ),
  );

  const status = makeStub([
    () => new Response("SENSITIVE-BODY", { status: 429 }),
  ]);
  errors.push(
    await captureError(
      runFetch("https://example.com/SENSITIVE-QUERY", undefined, {
        fetchImpl: status.fetchImpl,
      }),
    ),
  );

  const invalid = makeStub([
    () => new Response("SENSITIVE-BODY", { status: 200 }),
  ]);
  errors.push(
    await captureError(
      runFetch("https://example.com/SENSITIVE-QUERY", undefined, {
        fetchImpl: invalid.fetchImpl,
      }),
    ),
  );

  const tooLarge = makeStub([
    () =>
      new Response("SENSITIVE-BODY" + "x".repeat(FETCH_MAX_BYTES), {
        status: 200,
      }),
  ]);
  errors.push(
    await captureError(
      runFetch("https://example.com/SENSITIVE-QUERY", undefined, {
        fetchImpl: tooLarge.fetchImpl,
      }),
    ),
  );

  const timeout = hangingFetch();
  const pending = runFetch("https://example.com/SENSITIVE-QUERY", undefined, {
    fetchImpl: timeout.fetchImpl,
  });
  await timeout.started;
  t.mock.timers.tick(FETCH_TIMEOUT_MS);
  errors.push(await captureError(pending));

  assert.equal(errors.length, 7);
  for (const error of errors) {
    assert.doesNotMatch(
      error.message,
      /SENSITIVE-QUERY|SENSITIVE-BODY|example\.com/,
    );
  }
});
