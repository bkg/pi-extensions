import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatActivity,
  formatDuration,
  formatToolCall,
  formatUsageStats,
  truncateUtf8,
  truncateUtf8Bytes,
} from "../format.ts";
import {
  makeActivity,
  messageEnd,
  textDelta,
  thinkingDelta,
  toolcallStart,
  toolStart,
  toolUpdate,
} from "./fixtures.ts";

test("truncateUtf8Bytes never splits a surrogate pair at the byte cap", () => {
  const prefix = "a".repeat(51_197);
  const text = `${prefix}😀${"x".repeat(100)}`;
  const result = truncateUtf8Bytes(text, 50 * 1024);
  assert.equal(result.truncated, true);
  assert.equal(result.text, prefix);
  assert.equal(
    result.omittedBytes,
    Buffer.byteLength(text, "utf8") - Buffer.byteLength(prefix, "utf8"),
  );
});

test("truncateUtf8 keeps its suffix inside the byte cap", () => {
  assert.equal(truncateUtf8("short", 10, " …"), "short");
  const capped = truncateUtf8("a".repeat(20), 10, " …");
  assert.equal(Buffer.byteLength(capped, "utf8") <= 10, true);
  assert.match(capped, / …$/);
});

test("formatDuration pins the display rules", () => {
  assert.equal(formatDuration(0), "0.0s");
  assert.equal(formatDuration(4200), "4.2s");
  assert.equal(formatDuration(12_400), "12s");
  assert.equal(formatDuration(65_000), "1m 05s");
});

test("formatUsageStats keeps the existing part order", () => {
  assert.equal(
    formatUsageStats(
      {
        input: 6100,
        output: 84,
        cacheRead: 256,
        cacheWrite: 0,
        cost: 0.00096,
        contextTokens: 6200,
        turns: 1,
      },
      "opencode-go/deepseek-v4.1-flash",
    ),
    "1 turn ↑6.1k ↓84 R256 $0.0010 ctx:6.2k opencode-go/deepseek-v4.1-flash",
  );
});

test("formatToolCall summarizes the built-in tools", () => {
  const fg = (_c: string, t: string) => t;
  assert.equal(
    formatToolCall("grep", { pattern: "x", path: "src" }, fg),
    "grep /x/ in src",
  );
  assert.equal(
    formatToolCall(
      "read",
      { file_path: "/tmp/x.ts", offset: 10, limit: 20 },
      fg,
    ),
    "read /tmp/x.ts:10-29",
  );
  assert.equal(formatToolCall("bash", { command: "ls -la" }, fg), "$ ls -la");
});

test("formatActivity: starting, tool, calling, writing, thinking, waiting", () => {
  const fg = (_c: string, t: string) => t;
  const run = makeActivity({}, 1000);
  assert.equal(formatActivity(run, 1000, fg), "0.0s · starting");
  run.ingest(toolStart("t", "grep", { pattern: "foo", path: "src" }), 10_000);
  assert.equal(
    formatActivity(run, 12_000, fg),
    "11s · grep /foo/ in src · 2.0s",
  );

  const calling = makeActivity({}, 0);
  calling.ingest(toolcallStart("c1", "grep"), 0);
  assert.equal(formatActivity(calling, 4_200, fg), "4.2s · calling grep…");

  const writing = makeActivity({}, 0);
  writing.ingest(textDelta("abc"), 0);
  assert.equal(formatActivity(writing, 4_200, fg), "4.2s · writing…");

  const thinking = makeActivity({}, 0);
  thinking.ingest(thinkingDelta("hmm"), 0);
  assert.equal(formatActivity(thinking, 4_200, fg), "4.2s · thinking…");

  const waiting = makeActivity({}, 0);
  waiting.ingest(messageEnd({ role: "user", content: [], timestamp: 1 }), 0);
  assert.equal(formatActivity(waiting, 4_200, fg), "4.2s · waiting for model…");
});

test("formatActivity: quiet starts at 20s, is warning-colored, and clears on an event", () => {
  const fg = (c: string, t: string) => `<${c}>${t}</>`;
  const run = makeActivity({}, 0);
  assert.equal(formatActivity(run, 19_999, fg), "19s · starting");
  assert.equal(
    formatActivity(run, 20_000, fg),
    "20s · starting<warning> · quiet 20s</>",
  );
  run.ingest(toolUpdate("t", "grep"), 30_000);
  assert.equal(formatActivity(run, 30_000, fg), "30s · waiting for model…");
});

test("formatActivity: pending is queued and finished is duration only", () => {
  const fg = (_c: string, t: string) => t;
  const pending = makeActivity({ status: "pending" }, 0);
  assert.equal(formatActivity(pending, 5000, fg), "queued");
  const done = makeActivity({}, 0);
  done.finish("completed", undefined, 4200);
  assert.equal(formatActivity(done, 9000, fg), "4.2s");
});
