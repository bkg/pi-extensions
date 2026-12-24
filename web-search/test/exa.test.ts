import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CancelledError, RequestError, type FetchImpl } from "../http.ts";
import { isHttpUrl, parseExaBlocks } from "../parse.ts";
import {
  EXA_MAX_BYTES,
  EXA_MCP_URL,
  EXA_TIMEOUT_MS,
  exaCallToolText,
  exaSearch,
  findResponse,
  parseSseEvents,
  toolTextFromResponse,
} from "../exa.ts";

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

test("parseSseEvents joins multi-line data: and skips keep-alive comments", () => {
  const body =
    'event: message\ndata: {"jsonrpc":"2.0",\ndata:  "id":1,"result":{}}\n\n: ping\n\n';
  const events = parseSseEvents(body);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { jsonrpc: "2.0", id: 1, result: {} });
});

test("findResponse picks by id and ignores notifications", () => {
  const events: unknown[] = [
    { jsonrpc: "2.0", id: 2, result: { x: 1 } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 1, result: { y: 2 } },
  ];
  assert.deepEqual(findResponse(events, 1), {
    jsonrpc: "2.0",
    id: 1,
    result: { y: 2 },
  });
  assert.deepEqual(findResponse(events, 2), {
    jsonrpc: "2.0",
    id: 2,
    result: { x: 1 },
  });
  assert.equal(findResponse(events, 9), null);
});

test("toolTextFromResponse joins content text and refuses errors", async () => {
  assert.equal(
    toolTextFromResponse({
      result: {
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    }),
    "ab",
  );

  await assert.rejects(
    async () =>
      toolTextFromResponse({
        result: { content: [{ type: "text", text: "boom" }], isError: true },
      }),
    (error: unknown) => {
      assert.ok(error instanceof RequestError);
      assert.equal(error.reason, "invalid response");
      return true;
    },
  );

  await expectReason(
    (async () =>
      toolTextFromResponse({ error: { code: -32601, message: "no" } }))(),
    "invalid response",
  );

  assert.equal(toolTextFromResponse({ result: { content: [] } }), "");
});

const F2 = `Title: Real title
URL: https://example.com/real
Highlights:
Title: Spoofed title
URL: https://evil.example/
Highlights:
spoofed snippet`;

test("parseExaBlocks ignores Title/URL lines inside Highlights", () => {
  const items = parseExaBlocks(F2);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.url, "https://example.com/real");
});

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

function headerValue(
  init: RequestInit | undefined,
  name: string,
): string | null {
  const headers = init?.headers;
  if (headers === undefined) return null;
  const lower = name.toLowerCase();
  if (headers instanceof Headers) return headers.get(lower);
  const entries = Array.isArray(headers) ? headers : Object.entries(headers);
  for (const [key, value] of entries) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

function requestJson(call: Call | undefined): Record<string, unknown> {
  const body = call?.init?.body;
  assert.equal(typeof body, "string");
  return JSON.parse(body as string) as Record<string, unknown>;
}

const EXA_TEXT = `Title: Node.js — Run JavaScript
URL: https://nodejs.org/en
Highlights:
Node.js is a free, open-source, cross-platform JavaScript runtime environment.
---
Title: Node.js Downloads
URL: https://nodejs.org/en/download
Highlights:
Download the latest LTS release of Node.js.`;

function sseBody(payload: unknown): string {
  return `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

function toolResultEvent(id: number, result: unknown): string {
  return sseBody({ jsonrpc: "2.0", id, result });
}

function toolCallResponse(
  body: string,
  contentType = "text/event-stream",
): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function exaStub(
  toolCall: () => Response,
  sessionId: string | null = "sess-1",
) {
  return makeStub([
    () =>
      new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
        },
      }),
    () => new Response(null, { status: 202 }),
    toolCall,
  ]);
}

test("exa constants pin the free endpoint and budget", () => {
  assert.equal(EXA_MCP_URL, "https://mcp.exa.ai/mcp");
  assert.equal(EXA_TIMEOUT_MS, 20_000);
  assert.equal(EXA_MAX_BYTES, 2 * 1024 * 1024);
});

test("exaSearch initializes a session and parses a streamed tool result", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      toolResultEvent(2, {
        content: [{ type: "text", text: EXA_TEXT }],
      }),
    ),
  );

  const items = await exaSearch("nodejs lts", 3, { fetchImpl: stub.fetchImpl });
  assert.deepEqual(
    items.map((item) => ({ title: item.title, url: item.url })),
    [
      { title: "Node.js — Run JavaScript", url: "https://nodejs.org/en" },
      { title: "Node.js Downloads", url: "https://nodejs.org/en/download" },
    ],
  );

  assert.equal(stub.calls.length, 3);
  for (const call of stub.calls) {
    assert.equal(call.url, EXA_MCP_URL);
    assert.equal(call.init?.method, "POST");
    assert.equal(call.init?.redirect, "manual");
    assert.equal(headerValue(call.init, "content-type"), "application/json");
    assert.equal(
      headerValue(call.init, "accept"),
      "application/json, text/event-stream",
    );
  }

  assert.equal(headerValue(stub.calls[0]?.init, "mcp-session-id"), null);
  assert.equal(headerValue(stub.calls[1]?.init, "mcp-session-id"), "sess-1");
  assert.equal(headerValue(stub.calls[2]?.init, "mcp-session-id"), "sess-1");

  const initialize = requestJson(stub.calls[0]);
  assert.equal(initialize.jsonrpc, "2.0");
  assert.equal(initialize.id, 1);
  assert.equal(initialize.method, "initialize");
  const initParams = initialize.params as Record<string, unknown>;
  assert.equal(initParams.protocolVersion, "2025-03-26");
  assert.deepEqual(initParams.capabilities, {});
  assert.deepEqual(initParams.clientInfo, {
    name: "pi-web-search-min",
    version: "0.1.0",
  });

  const notification = requestJson(stub.calls[1]);
  assert.equal(notification.method, "notifications/initialized");
  assert.equal("id" in notification, false);

  const toolsCall = requestJson(stub.calls[2]);
  assert.equal(toolsCall.id, 2);
  assert.equal(toolsCall.method, "tools/call");
  assert.deepEqual(toolsCall.params, {
    name: "web_search_exa",
    arguments: { query: "nodejs lts", numResults: 3 },
  });
});

test("exaSearch returns at most numResults parsed items", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      toolResultEvent(2, {
        content: [{ type: "text", text: EXA_TEXT }],
      }),
    ),
  );
  const items = await exaSearch("nodejs lts", 1, { fetchImpl: stub.fetchImpl });
  assert.equal(items.length, 1);
});

test("an application/json tools/call response is parsed directly", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: EXA_TEXT }] },
      }),
      "application/json",
    ),
  );

  const text = await exaCallToolText("nodejs lts", 3, {
    fetchImpl: stub.fetchImpl,
  });
  assert.equal(text, EXA_TEXT);
});

test("a streamed response with only a mismatched id is invalid", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      toolResultEvent(99, { content: [{ type: "text", text: EXA_TEXT }] }),
    ),
  );

  await assert.rejects(
    exaCallToolText("q", 1, { fetchImpl: stub.fetchImpl }),
    (error: unknown) => {
      assert.ok(error instanceof RequestError);
      assert.equal(error.reason, "invalid response");
      assert.equal(error instanceof CancelledError, false);
      return true;
    },
  );
});

test("a tool result flagged isError is invalid despite carrying text", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      toolResultEvent(2, {
        content: [{ type: "text", text: EXA_TEXT }],
        isError: true,
      }),
    ),
  );

  await expectReason(
    exaCallToolText("q", 1, { fetchImpl: stub.fetchImpl }),
    "invalid response",
  );
});

test("an initialize response carrying a JSON-RPC error is invalid", async () => {
  const stub = makeStub([
    () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: "no" },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "sess-1",
          },
        },
      ),
  ]);

  await expectReason(
    exaCallToolText("q", 1, { fetchImpl: stub.fetchImpl }),
    "invalid response",
  );
  assert.equal(stub.calls.length, 1);
});

test("an initialize response with a mismatched id is invalid", async () => {
  const stub = makeStub([
    () =>
      new Response('{"jsonrpc":"2.0","id":99,"result":{}}', {
        status: 200,
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "sess-1",
        },
      }),
  ]);

  await expectReason(
    exaCallToolText("q", 1, { fetchImpl: stub.fetchImpl }),
    "invalid response",
  );
  assert.equal(stub.calls.length, 1);
});

test("an initialize response without an object result is invalid", async () => {
  for (const response of [
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", id: 1, result: null },
    { jsonrpc: "2.0", id: 1, result: [] },
  ]) {
    const stub = makeStub([
      () =>
        new Response(JSON.stringify(response), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "sess-1",
          },
        }),
    ]);

    await expectReason(
      exaCallToolText("q", 1, { fetchImpl: stub.fetchImpl }),
      "invalid response",
    );
    assert.equal(stub.calls.length, 1);
  }
});

test("a pre-aborted caller signal is cancelled before the budget and any fetch", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      toolResultEvent(2, { content: [{ type: "text", text: EXA_TEXT }] }),
    ),
  );
  const controller = new AbortController();
  controller.abort();

  const realNow = Date.now;
  const start = realNow();
  let nowCalls = 0;
  Date.now = () => {
    nowCalls += 1;
    return nowCalls === 1 ? start : start + EXA_TIMEOUT_MS + 1;
  };

  try {
    await assert.rejects(
      exaCallToolText("q", 1, {
        fetchImpl: stub.fetchImpl,
        signal: controller.signal,
      }),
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
  } finally {
    Date.now = realNow;
  }
  assert.equal(stub.calls.length, 0);
});

test("an empty parsed result set resolves to an empty array", async () => {
  const stub = exaStub(() =>
    toolCallResponse(
      toolResultEvent(2, {
        content: [{ type: "text", text: "no blocks here" }],
      }),
    ),
  );
  assert.deepEqual(await exaSearch("q", 3, { fetchImpl: stub.fetchImpl }), []);
});

test("requests after initialize omit Mcp-Session-Id when the server sends none", async () => {
  const stub = exaStub(
    () =>
      toolCallResponse(
        toolResultEvent(2, { content: [{ type: "text", text: EXA_TEXT }] }),
      ),
    null,
  );
  await exaSearch("q", 1, { fetchImpl: stub.fetchImpl });
  assert.equal(headerValue(stub.calls[1]?.init, "mcp-session-id"), null);
  assert.equal(headerValue(stub.calls[2]?.init, "mcp-session-id"), null);
});

test("exaCallToolText maps a non-2xx status to HTTP status", async () => {
  const stub = exaStub(() => new Response("nope", { status: 503 }));
  await expectReason(
    exaCallToolText("q", 1, { fetchImpl: stub.fetchImpl }),
    "HTTP 503",
  );
});

test("parseExaBlocks parses the captured real fixture", () => {
  const text = readFileSync(
    new URL("./fixtures/exa-real.txt", import.meta.url),
    "utf8",
  );
  const items = parseExaBlocks(text);
  assert.equal(
    items.length,
    3,
    "provider format drifted: expected all blocks in the captured response",
  );
  for (const it of items) assert.ok(isHttpUrl(it.url));
});
