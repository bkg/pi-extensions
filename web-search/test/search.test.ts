import assert from "node:assert/strict";
import { test } from "node:test";
import { BING_RSS_URL } from "../bing.ts";
import { EXA_MCP_URL } from "../exa.ts";
import { CancelledError, type FetchImpl } from "../http.ts";
import type { SearchItem } from "../parse.ts";
import {
  formatSearchBody,
  runSearch,
  SEARCH_MAX_OUTPUT_CHARS,
  validateQuery,
} from "../search.ts";

interface Call {
  url: string;
  init?: RequestInit;
  body: string | null;
}

type Responder = (call: Call) => Response | Promise<Response>;

interface Stub {
  fetchImpl: FetchImpl;
  calls: Call[];
}

function isExaCall(call: Call): boolean {
  return call.url.startsWith(EXA_MCP_URL);
}

function isBingCall(call: Call): boolean {
  return call.url.startsWith(BING_RSS_URL);
}

function makeStub(handlers: { exa?: Responder; bing?: Responder }): Stub {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    const call: Call = {
      url,
      init,
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);

    if (isExaCall(call)) {
      if (handlers.exa === undefined) throw new Error("unexpected Exa request");
      return await handlers.exa(call);
    }
    if (isBingCall(call)) {
      if (handlers.bing === undefined)
        throw new Error("unexpected Bing request");
      return await handlers.bing(call);
    }
    throw new Error("unexpected request");
  };
  return { fetchImpl, calls };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exaServer(tool: Responder): Responder {
  return (call) => {
    const message: unknown = call.body === null ? null : JSON.parse(call.body);
    assert.ok(isRecord(message));
    switch (message.method) {
      case "initialize":
        return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
          status: 200,
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "sess-1",
          },
        });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/call":
        return tool(call);
      default:
        throw new Error("unexpected Exa method");
    }
  };
}

function exaToolResponse(text: string, isError = false): Response {
  const payload = {
    jsonrpc: "2.0",
    id: 2,
    result: {
      content: [{ type: "text", text }],
      ...(isError ? { isError: true } : {}),
    },
  };
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function bingResponse(items: SearchItem[]): Response {
  const entries = items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.url}</link><description>${item.snippet}</description></item>`,
    )
    .join("");
  return new Response(
    `<rss><channel><title>Bing</title>${entries}</channel></rss>`,
    {
      status: 200,
      headers: { "content-type": "application/rss+xml" },
    },
  );
}

// A Response-shaped object that fails with a plain Error (not a RequestError)
// when the HTTP helper inspects its headers.
function throwingResponse(): Response {
  return {
    status: 200,
    body: null,
    headers: {
      get(): string {
        throw new Error("SENSITIVE-BODY");
      },
    },
  } as unknown as Response;
}

function toolCallArguments(stub: Stub): Record<string, unknown> {
  const call = stub.calls.find(
    (entry) => entry.body?.includes('"tools/call"') === true,
  );
  assert.ok(call, "no tools/call request");
  const payload: unknown = JSON.parse(call.body ?? "");
  assert.ok(isRecord(payload));
  assert.ok(isRecord(payload.params));
  assert.ok(isRecord(payload.params.arguments));
  return payload.params.arguments;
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

const EXA_TWO = `Title: T1
URL: https://a.example/
Highlights:
S1
---
Title: T2
URL: https://b.example/
Highlights:
S2`;

const EXA_ONE = `Title: Only
URL: https://only.example/
Highlights:
Just one result.`;

const EXA_RESULTS_TWO: SearchItem[] = [
  { title: "T1", url: "https://a.example/", snippet: "S1" },
  { title: "T2", url: "https://b.example/", snippet: "S2" },
];

const BING_THREE: SearchItem[] = [
  { title: "B1", url: "https://b1.example/", snippet: "b1" },
  { title: "B2", url: "https://b2.example/", snippet: "b2" },
  { title: "B3", url: "https://b3.example/", snippet: "b3" },
];

test("validateQuery trims then enforces the limits", () => {
  assert.equal(validateQuery("  node lts  "), "node lts");
  assert.equal(validateQuery("\n\t node lts \r\n"), "node lts");
  assert.throws(() => validateQuery(""), /query is empty/);
  assert.throws(() => validateQuery("   "), /query is empty/);
  assert.throws(
    () => validateQuery("x".repeat(501)),
    /query exceeds 500 characters/,
  );
  assert.equal(validateQuery("x".repeat(500)), "x".repeat(500));
  assert.throws(
    () => validateQuery("a\u0000b"),
    /query contains control characters/,
  );
  assert.throws(
    () => validateQuery("a\nb"),
    /query contains control characters/,
  );
  assert.throws(
    () => validateQuery("a\tb"),
    /query contains control characters/,
  );
  assert.throws(
    () => validateQuery("a\u007fb"),
    /query contains control characters/,
  );
});

test("validateQuery counts code points rather than UTF-16 code units", () => {
  assert.equal(validateQuery("😀".repeat(500)), "😀".repeat(500));
  assert.throws(
    () => validateQuery("😀".repeat(501)),
    /query exceeds 500 characters/,
  );
});

test("runSearch validates before making any network call", async () => {
  const stub = makeStub({});

  await expectMessage(
    runSearch("   ", 5, { fetchImpl: stub.fetchImpl }),
    "Web search failed: query is empty",
  );
  await expectMessage(
    runSearch("x".repeat(501), 5, { fetchImpl: stub.fetchImpl }),
    "Web search failed: query exceeds 500 characters",
  );
  await expectMessage(
    runSearch("a\nb", 5, { fetchImpl: stub.fetchImpl }),
    "Web search failed: query contains control characters",
  );

  assert.equal(stub.calls.length, 0);
});

test("runSearch stops at Exa when Exa succeeds", async () => {
  const stub = makeStub({
    exa: exaServer(() => exaToolResponse(EXA_TWO)),
    bing: () => bingResponse(BING_THREE),
  });

  const result = await runSearch("  node lts  ", 5, {
    fetchImpl: stub.fetchImpl,
  });

  assert.equal(result.data.provider, "exa");
  assert.equal(result.data.query, "node lts");
  assert.deepEqual(result.data.results, EXA_RESULTS_TWO);
  assert.match(result.text, /provider: exa, 2 results/);
  assert.equal(stub.calls.filter(isBingCall).length, 0);

  const args = toolCallArguments(stub);
  assert.equal(args.query, "node lts");
  assert.equal(args.numResults, 5);
});

test("runSearch returns a single Exa result without padding or fallback", async () => {
  const stub = makeStub({
    exa: exaServer(() => exaToolResponse(EXA_ONE)),
    bing: () => bingResponse(BING_THREE),
  });

  const result = await runSearch("q", 5, { fetchImpl: stub.fetchImpl });

  assert.equal(result.data.provider, "exa");
  assert.equal(result.data.results.length, 1);
  assert.deepEqual(result.data.results, [
    {
      title: "Only",
      url: "https://only.example/",
      snippet: "Just one result.",
    },
  ]);
  assert.equal(stub.calls.filter(isBingCall).length, 0);
});

test("runSearch falls back to Bing when Exa fails and when Exa returns zero", async () => {
  const rejected = makeStub({
    exa: exaServer(() => new Response("SENSITIVE-BODY", { status: 429 })),
    bing: () => bingResponse(BING_THREE),
  });
  const fromRejection = await runSearch("q", 5, {
    fetchImpl: rejected.fetchImpl,
  });
  assert.equal(fromRejection.data.provider, "bing");
  assert.deepEqual(fromRejection.data.results, BING_THREE);
  assert.match(fromRejection.text, /provider: bing, 3 results/);
  assert.equal(rejected.calls.filter(isBingCall).length, 1);

  const flagged = makeStub({
    exa: exaServer(() => exaToolResponse(EXA_TWO, true)),
    bing: () => bingResponse(BING_THREE),
  });
  const fromFlag = await runSearch("q", 5, { fetchImpl: flagged.fetchImpl });
  assert.equal(fromFlag.data.provider, "bing");
  assert.deepEqual(fromFlag.data.results, BING_THREE);

  const unparseable = makeStub({
    exa: exaServer(() => exaToolResponse("no parseable blocks here")),
    bing: () => bingResponse(BING_THREE),
  });
  const fromEmpty = await runSearch("q", 5, {
    fetchImpl: unparseable.fetchImpl,
  });
  assert.equal(fromEmpty.data.provider, "bing");
  assert.deepEqual(fromEmpty.data.results, BING_THREE);
});

test("runSearch throws a combined error when both providers fail", async () => {
  const exaRejects = makeStub({
    exa: exaServer(() => new Response("slow down", { status: 429 })),
    bing: () => bingResponse([]),
  });
  await expectMessage(
    runSearch("q", 5, { fetchImpl: exaRejects.fetchImpl }),
    "Web search failed: Exa (HTTP 429); Bing (no results)",
  );

  const bingRejects = makeStub({
    exa: exaServer(() => exaToolResponse("nothing here")),
    bing: () => new Response("down", { status: 503 }),
  });
  await expectMessage(
    runSearch("q", 5, { fetchImpl: bingRejects.fetchImpl }),
    "Web search failed: Exa (no results); Bing (HTTP 503)",
  );
});

test("runSearch truncates a long combined error to 500 characters", async () => {
  const status = "9".repeat(240);
  // A malformed status is the only observable way to exceed the cap today.
  const failedResponse = {
    status,
    body: null,
    headers: new Headers(),
  } as unknown as Response;
  const stub = makeStub({
    exa: () => failedResponse,
    bing: () => failedResponse,
  });

  const error = await captureError(
    runSearch("q", 5, { fetchImpl: stub.fetchImpl }),
  );
  const full = `Web search failed: Exa (HTTP ${status}); Bing (HTTP ${status})`;
  assert.equal(error.message, full.slice(0, 500));
});

test("runSearch reports a Bing timeout in the combined error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let bingStarted: () => void = () => {};
  const bingStartedPromise = new Promise<void>((resolve) => {
    bingStarted = resolve;
  });

  const stub = makeStub({
    exa: exaServer(() => exaToolResponse("no parseable blocks")),
    bing: () => {
      bingStarted();
      return new Promise<Response>(() => {});
    },
  });

  const pending = runSearch("q", 5, { fetchImpl: stub.fetchImpl });
  await bingStartedPromise;
  t.mock.timers.tick(15_000);

  await expectMessage(
    pending,
    "Web search failed: Exa (no results); Bing (timeout)",
  );
});

test("runSearch rethrows Exa cancellation without falling back to Bing", async () => {
  let exaStarted: () => void = () => {};
  const exaStartedPromise = new Promise<void>((resolve) => {
    exaStarted = resolve;
  });

  const stub = makeStub({
    exa: exaServer(() => {
      exaStarted();
      return new Promise<Response>(() => {});
    }),
  });

  const controller = new AbortController();
  const pending = runSearch("q", 5, {
    fetchImpl: stub.fetchImpl,
    signal: controller.signal,
  });
  await exaStartedPromise;
  controller.abort();

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(
      error instanceof CancelledError,
      `expected CancelledError, got ${String(error)}`,
    );
    assert.equal(error.message, "cancelled");
    return true;
  });
  assert.equal(stub.calls.filter(isBingCall).length, 0);
  assert.equal(stub.calls.filter(isExaCall).length, 3);
});

test("runSearch rethrows a Bing cancellation as cancellation", async () => {
  let bingStarted: () => void = () => {};
  const bingStartedPromise = new Promise<void>((resolve) => {
    bingStarted = resolve;
  });

  const stub = makeStub({
    exa: exaServer(() => exaToolResponse("no parseable blocks")),
    bing: () => {
      bingStarted();
      return new Promise<Response>(() => {});
    },
  });

  const controller = new AbortController();
  const pending = runSearch("q", 5, {
    fetchImpl: stub.fetchImpl,
    signal: controller.signal,
  });
  await bingStartedPromise;
  controller.abort();

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(
      error instanceof CancelledError,
      `expected CancelledError, got ${String(error)}`,
    );
    assert.equal(error.message, "cancelled");
    return true;
  });
});

test("formatSearchBody formats entries and reports zero results", () => {
  const body = formatSearchBody("q", "exa", [
    { title: "T1", url: "https://a.example/", snippet: "S1" },
    { title: "T2", url: "https://b.example/", snippet: "S2" },
  ]);

  assert.equal(
    body,
    'Web search results for "q" (provider: exa, 2 results):\n1. T1\n   https://a.example/\n   S1\n\n2. T2\n   https://b.example/\n   S2',
  );
  assert.equal(
    formatSearchBody("q", "bing", []),
    'Web search results for "q" (provider: bing, 0 results):',
  );
});

test("formatSearchBody collapses snippets and caps fields in code points", () => {
  const longTitle = "t".repeat(301);
  const longUrl = `https://example.com/${"u".repeat(3000)}`;
  const body = formatSearchBody("q", "exa", [
    { title: longTitle, url: longUrl, snippet: "  a\n\t b   c  " },
  ]);
  const lines = body.split("\n");

  assert.equal(lines[1], `1. ${"t".repeat(300)}`);
  assert.equal(lines[2], `   ${longUrl.slice(0, 2000)}`);
  assert.equal(lines[3], "   a b c");

  const longSnippet = formatSearchBody("q", "exa", [
    { title: "T", url: "https://example.com/", snippet: "s".repeat(600) },
  ]);
  assert.equal(longSnippet.split("\n")[3], `   ${"s".repeat(500)}`);
});

test("formatSearchBody caps header plus entries before the omission marker", () => {
  const items: SearchItem[] = Array.from({ length: 200 }, (_, index) => ({
    title: `Title ${index} ${"t".repeat(140)}`,
    url: `https://example.com/${index}/${"u".repeat(80)}`,
    snippet: `Snippet ${index} ${"s".repeat(80)}`,
  }));

  const body = formatSearchBody("q", "exa", items);
  const marker = /\[(\d+) more results omitted\]$/.exec(body);
  assert.ok(marker, "missing omission marker");
  assert.ok(body.endsWith(marker[0]));

  const preMarker = body.slice(0, body.length - marker[0].length);
  assert.ok(preMarker.endsWith("\n"));
  const content = preMarker.slice(0, -1);
  assert.ok(
    content.length <= SEARCH_MAX_OUTPUT_CHARS,
    `header plus entries is ${content.length}, above ${SEARCH_MAX_OUTPUT_CHARS}`,
  );

  const firstNewline = content.indexOf("\n");
  assert.ok(firstNewline > 0);
  const header = content.slice(0, firstNewline);
  const included = content.slice(firstNewline + 1).split("\n\n").length;
  assert.equal(
    header,
    `Web search results for "q" (provider: exa, ${included} results):`,
  );
  assert.ok(included > 0 && included < items.length);
  assert.equal(Number(marker[1]), items.length - included);

  // The next entry genuinely would not fit, so the cap stops exactly there.
  const next = items[included];
  assert.ok(next !== undefined);
  const nextEntry = `${included + 1}. ${next.title}\n   ${next.url}\n   ${next.snippet}`;
  const nextHeader = `Web search results for "q" (provider: exa, ${included + 1} results):`;
  assert.ok(
    nextHeader.length +
      (content.length - header.length) +
      2 +
      nextEntry.length >
      SEARCH_MAX_OUTPUT_CHARS,
  );
});

test("runSearch output is nonce-framed and mirrors structuredContent", async () => {
  const stub = makeStub({ exa: exaServer(() => exaToolResponse(EXA_TWO)) });

  const result = await runSearch("  node lts  ", 2, {
    fetchImpl: stub.fetchImpl,
  });
  const open =
    /^<untrusted_web_content kind="search" nonce="([0-9a-f]{16})">\n/.exec(
      result.text,
    );
  assert.ok(open, "missing or malformed opening frame");

  const expectedBody = formatSearchBody("node lts", "exa", EXA_RESULTS_TWO);
  assert.equal(
    result.text,
    `<untrusted_web_content kind="search" nonce="${open[1]}">\n${expectedBody}\n</untrusted_web_content nonce="${open[1]}">`,
  );
  assert.deepEqual(result.data, {
    provider: "exa",
    query: "node lts",
    results: EXA_RESULTS_TWO,
  });
});

test("runSearch keeps every provider result in data when the text cap omits entries", async () => {
  const items: SearchItem[] = Array.from({ length: 10 }, (_, index) => ({
    title: `Bing title ${index}`,
    url: `https://example.com/${index}/${"u".repeat(2500)}`,
    snippet: `snippet ${"s".repeat(600)}`,
  }));
  const stub = makeStub({
    exa: exaServer(() => exaToolResponse("no parseable blocks")),
    bing: () => bingResponse(items),
  });

  const result = await runSearch("long query", 10, {
    fetchImpl: stub.fetchImpl,
  });
  assert.equal(result.data.provider, "bing");
  assert.equal(result.data.results.length, 10);
  assert.match(result.text, /\[\d+ more results omitted\]/);

  const open =
    /^<untrusted_web_content kind="search" nonce="([0-9a-f]{16})">\n/.exec(
      result.text,
    );
  assert.ok(open);
  const close = `\n</untrusted_web_content nonce="${open[1]}">`;
  assert.ok(result.text.endsWith(close));
  const body = result.text.slice(
    open[0].length,
    result.text.length - close.length,
  );
  assert.equal(
    body,
    formatSearchBody("long query", "bing", result.data.results),
  );
});

test("max_results defaults to 5 and clamps to 1..10", async () => {
  const cases: Array<{ input: number | undefined; expected: number }> = [
    { input: undefined, expected: 5 },
    { input: 0, expected: 1 },
    { input: -4, expected: 1 },
    { input: 3, expected: 3 },
    { input: 99, expected: 10 },
  ];

  for (const { input, expected } of cases) {
    const stub = makeStub({ exa: exaServer(() => exaToolResponse(EXA_ONE)) });
    await runSearch("q", input, { fetchImpl: stub.fetchImpl });
    assert.equal(toolCallArguments(stub).numResults, expected);
  }

  const fallback = makeStub({
    exa: exaServer(() => exaToolResponse("no parseable blocks")),
    bing: () => bingResponse(BING_THREE),
  });
  const result = await runSearch("q", 0, { fetchImpl: fallback.fetchImpl });
  assert.equal(result.data.results.length, 1);
});

test("no search error message leaks a query or response body", async () => {
  const query = "SENSITIVE-QUERY";
  const body = "SENSITIVE-BODY";
  const forbidden = [query, body, "mcp.exa.ai", "www.bing.com", "https://"];

  const noNetwork = makeStub({});
  const validationErrors = [
    await captureError(runSearch("   ", 5, { fetchImpl: noNetwork.fetchImpl })),
    await captureError(
      runSearch(`${query} `.repeat(60), 5, { fetchImpl: noNetwork.fetchImpl }),
    ),
    await captureError(
      runSearch(`${query}\u0000`, 5, { fetchImpl: noNetwork.fetchImpl }),
    ),
  ];
  assert.equal(noNetwork.calls.length, 0);
  for (const error of validationErrors) {
    for (const needle of [
      query,
      body,
      "mcp.exa.ai",
      "www.bing.com",
      "https://",
    ]) {
      assert.equal(
        error.message.includes(needle),
        false,
        `leaked ${needle}: ${error.message}`,
      );
    }
  }

  const bothFail = makeStub({
    exa: exaServer(() => new Response(body, { status: 500 })),
    bing: () => new Response(body, { status: 503 }),
  });
  const providerError = await captureError(
    runSearch(query, 5, { fetchImpl: bothFail.fetchImpl }),
  );
  assert.equal(
    providerError.message,
    "Web search failed: Exa (HTTP 500); Bing (HTTP 503)",
  );
  for (const needle of forbidden) {
    assert.equal(
      providerError.message.includes(needle),
      false,
      `leaked ${needle}: ${providerError.message}`,
    );
  }

  const throwing = makeStub({
    exa: () => {
      throw new Error(body);
    },
    bing: () => {
      throw new Error(body);
    },
  });
  const networkError = await captureError(
    runSearch(query, 5, { fetchImpl: throwing.fetchImpl }),
  );
  assert.equal(
    networkError.message,
    "Web search failed: Exa (network error); Bing (network error)",
  );
  for (const needle of forbidden) {
    assert.equal(
      networkError.message.includes(needle),
      false,
      `leaked ${needle}: ${networkError.message}`,
    );
  }

  const malformed = makeStub({
    exa: () => throwingResponse(),
    bing: () => throwingResponse(),
  });
  const invalidError = await captureError(
    runSearch(query, 5, { fetchImpl: malformed.fetchImpl }),
  );
  assert.equal(
    invalidError.message,
    "Web search failed: Exa (invalid response); Bing (invalid response)",
  );
  for (const needle of forbidden) {
    assert.equal(
      invalidError.message.includes(needle),
      false,
      `leaked ${needle}: ${invalidError.message}`,
    );
  }
});
