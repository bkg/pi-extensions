import assert from "node:assert/strict";
import { test } from "node:test";
import { validateFetchUrl } from "../url-safety.ts";

const ACCEPTED = [
  "https://example.com/a/b?c=d#e",
  "http://example.com/",
  "https://sub.example.co.uk/x y",
  "http://[::ffff:8.8.8.8]/",
] as const;

const REJECTED: ReadonlyArray<readonly [raw: string, message: string]> = [
  ["not a url", "invalid URL"],

  ["ftp://example.com/x", "only http and https URLs are allowed"],
  ["file:///etc/passwd", "only http and https URLs are allowed"],
  ["javascript:alert(1)", "only http and https URLs are allowed"],

  [
    "https://user:pass@example.com/",
    "URLs with embedded credentials are not allowed",
  ],
  [
    "https://user@example.com/",
    "URLs with embedded credentials are not allowed",
  ],

  ["http://localhost/", "local and private addresses are not allowed"],
  ["http://LOCALHOST/", "local and private addresses are not allowed"],
  ["http://localhost./", "local and private addresses are not allowed"],
  ["http://foo.localhost/", "local and private addresses are not allowed"],
  ["http://127.0.0.1/", "local and private addresses are not allowed"],
  ["http://2130706433/", "local and private addresses are not allowed"],
  ["http://0x7f000001/", "local and private addresses are not allowed"],
  ["http://0177.0.0.1/", "local and private addresses are not allowed"],
  ["http://0.0.0.0/", "local and private addresses are not allowed"],
  ["http://10.1.2.3/", "local and private addresses are not allowed"],
  ["http://100.64.0.1/", "local and private addresses are not allowed"],
  ["http://169.254.169.254/", "local and private addresses are not allowed"],
  ["http://172.16.0.1/", "local and private addresses are not allowed"],
  ["http://192.0.0.1/", "local and private addresses are not allowed"],
  ["http://192.168.1.1/", "local and private addresses are not allowed"],
  ["http://198.18.0.1/", "local and private addresses are not allowed"],
  ["http://224.0.0.1/", "local and private addresses are not allowed"],
  ["http://240.0.0.1/", "local and private addresses are not allowed"],
  ["http://[::1]/", "local and private addresses are not allowed"],
  ["http://[::]/", "local and private addresses are not allowed"],
  ["http://[::ffff:127.0.0.1]/", "local and private addresses are not allowed"],
  ["http://[::ffff:10.0.0.1]/", "local and private addresses are not allowed"],
  ["http://[fc00::1]/", "local and private addresses are not allowed"],
  ["http://[fd00::1]/", "local and private addresses are not allowed"],
  ["http://[fe80::1]/", "local and private addresses are not allowed"],
  ["http://[64:ff9b::1]/", "local and private addresses are not allowed"],
];

test("validateFetchUrl accepts public http and https URLs", () => {
  for (const raw of ACCEPTED) {
    const url = validateFetchUrl(raw);
    assert.ok(url instanceof URL, `expected URL for ${raw}`);
    assert.equal(
      url.href,
      new URL(raw).href,
      `expected canonical href for ${raw}`,
    );
  }

  assert.equal(
    validateFetchUrl("https://sub.example.co.uk/x y").href,
    "https://sub.example.co.uk/x%20y",
  );
});

test("validateFetchUrl rejects bad schemes, credentials, and local or private targets", () => {
  for (const [raw, message] of REJECTED) {
    assert.throws(
      () => validateFetchUrl(raw),
      (error: unknown) => {
        assert.ok(error instanceof Error, `expected Error for ${raw}`);
        assert.equal(error.message, message, `wrong error message for ${raw}`);
        return true;
      },
      raw,
    );
  }
});
