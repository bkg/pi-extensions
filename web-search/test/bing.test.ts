import assert from "node:assert/strict";
import { test } from "node:test";
import { CancelledError, RequestError, type FetchImpl } from "../http.ts";
import {
  BING_MAX_BYTES,
  BING_RSS_URL,
  BING_TIMEOUT_MS,
  bingSearch,
  parseBingRss,
} from "../bing.ts";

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

function item(title: string, link: string, description: string): string {
  return `<item><title>${title}</title><link>${link}</link><description>${description}</description></item>`;
}

function rss(...items: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Bing Search</title>${items.join("")}</channel></rss>`;
}

const RSS_THREE_ITEMS = rss(
  item("Node.js", "https://nodejs.org/", "JavaScript runtime."),
  item("TypeScript", "https://www.typescriptlang.org/", "Typed JavaScript."),
  item("Deno", "https://deno.com/", "Secure runtime."),
);

test("bing constants pin the RSS endpoint and budget", () => {
  assert.equal(BING_RSS_URL, "https://www.bing.com/search");
  assert.equal(BING_TIMEOUT_MS, 15_000);
  assert.equal(BING_MAX_BYTES, 2 * 1024 * 1024);
});

test("parseBingRss preserves order, collapses whitespace, and stops at maxResults", () => {
  const xml = rss(
    item(
      "  First\n result ",
      "https://example.com/one?a=1&amp;b=2",
      "  one\n snippet ",
    ),
    item("Second", "https://example.com/two", "two"),
    item("Third", "https://example.com/three", "three"),
  );

  assert.deepEqual(parseBingRss(xml, 10), [
    {
      title: "First result",
      url: "https://example.com/one?a=1&b=2",
      snippet: "one snippet",
    },
    { title: "Second", url: "https://example.com/two", snippet: "two" },
    { title: "Third", url: "https://example.com/three", snippet: "three" },
  ]);
  assert.deepEqual(
    parseBingRss(xml, 2).map((entry) => entry.title),
    ["First result", "Second"],
  );
  assert.deepEqual(parseBingRss(xml, 0), []);
  assert.deepEqual(parseBingRss("", 5), []);
});

test("parseBingRss strips HTML before decoding entities (CDATA description)", () => {
  const xml = rss(
    item("T", "https://example.com/", "<![CDATA[A <b>bold</b> &amp; fine]]>"),
  );
  assert.equal(parseBingRss(xml, 1)[0]?.snippet, "A bold & fine");
});

test("parseBingRss decodes entity-only descriptions after stripping", () => {
  const xml = rss(item("T", "https://example.com/", "x &lt;y&gt;"));
  assert.equal(parseBingRss(xml, 1)[0]?.snippet, "x <y>");
});

test("parseBingRss strips HTML tags from descriptions in one pass", () => {
  const xml = rss(
    item(
      "T",
      "https://example.com/",
      "<p>Hello <b>bold</b> and <i>italic</i> &amp; fine</p>",
    ),
  );
  assert.equal(
    parseBingRss(xml, 1)[0]?.snippet,
    "Hello bold and italic & fine",
  );
});

test("parseBingRss keeps a description-less item with an empty snippet", () => {
  const xml = rss(
    "<item><title>T</title><link>https://example.com/</link></item>",
  );
  assert.deepEqual(parseBingRss(xml, 1), [
    { title: "T", url: "https://example.com/", snippet: "" },
  ]);
});

test("parseBingRss skips items without a title or link", () => {
  const xml = rss(
    "<item><title>No link</title><description>d</description></item>",
    "<item><link>https://example.com/no-title</link><description>d</description></item>",
    "<item><title></title><link>https://example.com/empty-title</link></item>",
    "<item><title>Empty link</title><link></link></item>",
    item("Kept", "https://example.com/kept", "kept"),
  );

  assert.deepEqual(parseBingRss(xml, 10), [
    { title: "Kept", url: "https://example.com/kept", snippet: "kept" },
  ]);
});

test("parseBingRss accepts only http(s) links", () => {
  const xml = rss(
    item("FTP", "ftp://x.example/", "d"),
    item("JavaScript", "javascript:alert(1)", "d"),
    item("HTTP", "http://example.com/plain", "plain"),
    item("HTTPS", "https://example.com/secure", "secure"),
  );

  assert.deepEqual(
    parseBingRss(xml, 10).map((entry) => entry.title),
    ["HTTP", "HTTPS"],
  );
});

test("parseBingRss returns [] for bodies with no items", () => {
  assert.deepEqual(parseBingRss(rss(), 5), []);
  assert.deepEqual(
    parseBingRss("<html><body>verify you are human</body></html>", 5),
    [],
  );
});

test("parseBingRss never throws on malformed XML", () => {
  assert.deepEqual(
    parseBingRss("<rss><channel><item><title>Open</title>", 5),
    [],
  );

  const partial = `<rss><channel>${item("Good", "https://example.com/good", "ok")}<item><title>Open</title>`;
  assert.deepEqual(parseBingRss(partial, 5), [
    { title: "Good", url: "https://example.com/good", snippet: "ok" },
  ]);

  assert.deepEqual(
    parseBingRss("<item>".repeat(10) + "<title>x</title>", 5),
    [],
  );
  assert.deepEqual(parseBingRss("<".repeat(2 * 1024 * 1024), 5), []);
});

test("bingSearch requests the Bing RSS endpoint with browser headers", async () => {
  const stub = makeStub([
    () =>
      new Response(RSS_THREE_ITEMS, {
        status: 200,
        headers: { "content-type": "application/rss+xml" },
      }),
  ]);
  const query = 'node "runtime" & 中文';

  await bingSearch(query, 3, { fetchImpl: stub.fetchImpl });

  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0];
  assert.equal(
    call?.url,
    `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`,
  );
  assert.equal(call?.init?.method, "GET");
  assert.equal(call?.init?.redirect, "manual");
  assert.ok(call?.init?.signal instanceof AbortSignal);

  const userAgent = headerValue(call?.init, "user-agent");
  assert.ok(userAgent !== null, "missing User-Agent");
  assert.match(userAgent, /^Mozilla\/5\.0 /);
  assert.match(userAgent, /AppleWebKit\//);
  assert.equal(
    headerValue(call?.init, "accept"),
    "application/rss+xml, application/xml; q=0.9, */*;q=0.8",
  );
  assert.equal(headerValue(call?.init, "accept-language"), "en-US,en;q=0.9");
});

test("bingSearch returns parsed items capped at maxResults", async () => {
  const stub = makeStub([
    () => new Response(RSS_THREE_ITEMS, { status: 200 }),
    () => new Response(RSS_THREE_ITEMS, { status: 200 }),
  ]);

  assert.deepEqual(
    (await bingSearch("q", 2, { fetchImpl: stub.fetchImpl })).map(
      (entry) => entry.title,
    ),
    ["Node.js", "TypeScript"],
  );
  assert.deepEqual(
    (await bingSearch("q", 10, { fetchImpl: stub.fetchImpl })).map(
      (entry) => entry.title,
    ),
    ["Node.js", "TypeScript", "Deno"],
  );
});

test("bingSearch resolves [] for a 200 with zero parseable items", async () => {
  const empty = makeStub([() => new Response(rss(), { status: 200 })]);
  assert.deepEqual(
    await bingSearch("q", 5, { fetchImpl: empty.fetchImpl }),
    [],
  );

  const challenge = makeStub([
    () =>
      new Response("<html><body>verify you are human</body></html>", {
        status: 200,
      }),
  ]);
  assert.deepEqual(
    await bingSearch("q", 5, { fetchImpl: challenge.fetchImpl }),
    [],
  );
});

test("bingSearch maps a non-2xx status to HTTP status", async () => {
  const rateLimited = makeStub([
    () => new Response("slow down", { status: 429 }),
  ]);
  await expectReason(
    bingSearch("q", 5, { fetchImpl: rateLimited.fetchImpl }),
    "HTTP 429",
  );

  const unavailable = makeStub([() => new Response("down", { status: 503 })]);
  await expectReason(
    bingSearch("q", 5, { fetchImpl: unavailable.fetchImpl }),
    "HTTP 503",
  );
});

test("bingSearch propagates the 2 MiB body cap", async () => {
  const body = "a".repeat(BING_MAX_BYTES + 1);
  const stub = makeStub([() => new Response(body, { status: 200 })]);
  await expectReason(
    bingSearch("q", 5, { fetchImpl: stub.fetchImpl }),
    "response too large",
  );
});

test("bingSearch never reports cancellation as a provider failure", async () => {
  const stub = makeStub([]);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    bingSearch("q", 5, {
      fetchImpl: stub.fetchImpl,
      signal: controller.signal,
    }),
    (error: unknown) => {
      assert.ok(
        error instanceof CancelledError,
        `expected CancelledError, got ${String(error)}`,
      );
      assert.equal(error.reason, "cancelled");
      return true;
    },
  );
  assert.equal(stub.calls.length, 0);
});
