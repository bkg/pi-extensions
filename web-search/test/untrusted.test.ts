import assert from "node:assert/strict";
import { test } from "node:test";
import { wrapUntrusted } from "../untrusted.ts";

test("wrapUntrusted wraps a body with matching nonce tags", () => {
  const text = wrapUntrusted("search", "BODY");
  assert.match(
    text,
    /^<untrusted_web_content kind="search" nonce="[0-9a-f]{16}">\nBODY\n<\/untrusted_web_content nonce="[0-9a-f]{16}">$/,
  );
  const nonces = [...text.matchAll(/nonce="([0-9a-f]{16})"/g)].map((m) => m[1]);
  assert.equal(nonces.length, 2); // one per tag
  assert.equal(nonces[0], nonces[1]); // both tags carry the SAME nonce
});

test("nonce differs per call", () => {
  const a = wrapUntrusted("search", "x").match(/nonce="([0-9a-f]{16})"/);
  const b = wrapUntrusted("search", "x").match(/nonce="([0-9a-f]{16})"/);
  assert.ok(a && b);
  assert.notEqual(a[1], b[1]);
});

test("kind is carried through", () => {
  assert.match(
    wrapUntrusted("fetch", "b"),
    /^<untrusted_web_content kind="fetch"/,
  );
});
