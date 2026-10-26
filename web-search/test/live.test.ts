import assert from "node:assert/strict";
import { test } from "node:test";
import { runFetch } from "../fetch.ts";
import type { FetchImpl } from "../http.ts";
import { isHttpUrl } from "../parse.ts";
import { runSearch } from "../search.ts";

const live = process.env.LIVE === "1";
const EXA_PREFIX = "https://mcp.exa.ai";

function assertFetchEnvelope(text: string): void {
  const match =
    /^<untrusted_web_content kind="fetch" nonce="([0-9a-f]{16})">\n([\s\S]*)\n<\/untrusted_web_content nonce="\1">$/.exec(
      text,
    );
  assert.ok(match !== null, "missing fetch envelope");
  assert.ok((match[2] ?? "").trim().length > 0, "fetch envelope body is empty");
}

test("web_search returns real results", { skip: !live }, async () => {
  const { data } = await runSearch("Node.js latest LTS", 5);

  assert.ok(
    data.results.length >= 3,
    `expected at least 3 results, got ${data.results.length}`,
  );
  for (const result of data.results) {
    assert.ok(isHttpUrl(result.url), `result URL is not HTTP(S): ${result.url}`);
  }
});

test("forced Exa failure returns Bing results", { skip: !live }, async () => {
  // There is no production switch for this: the injection seam is this
  // wrapper, which fails every Exa request and forwards everything else.
  const fetchImpl: FetchImpl = async (url, init) => {
    if (url.startsWith(EXA_PREFIX)) {
      throw new Error("forced Exa failure");
    }
    return await globalThis.fetch(url, init);
  };

  const { data } = await runSearch("Node.js latest LTS", 5, { fetchImpl });

  assert.equal(data.provider, "bing");
  assert.ok(
    data.results.length >= 1,
    `expected at least 1 Bing result, got ${data.results.length}`,
  );
});

test("web_fetch handles a normal page", { skip: !live }, async () => {
  const { text, data } = await runFetch("https://example.com", 20_000);

  assert.ok(data.title.length > 0, "expected a non-empty page title");
  assert.ok(text.includes("Markdown Content:"), "missing Markdown Content marker");
  assert.equal(typeof data.truncated, "boolean");
  assert.ok(data.chars > 0, `expected chars > 0, got ${data.chars}`);
});

async function assertMarkdownFetch(url: string, expectMarker: boolean): Promise<void> {
  const { text, data } = await runFetch(url, 20_000);

  assertFetchEnvelope(text);
  if (expectMarker) {
    assert.ok(text.includes("Markdown Content:"), `${url}: missing Markdown Content marker`);
  }
  assert.equal(typeof data.truncated, "boolean");
  assert.ok(data.chars > 0, `${url}: expected chars > 0, got ${data.chars}`);
}

test("web_fetch handles a Cloudflare page and a PDF", { skip: !live }, async () => {
  await assertMarkdownFetch("https://www.cloudflare.com/", true);
  await assertMarkdownFetch("https://arxiv.org/pdf/1706.03762", false);
});
