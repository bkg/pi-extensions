import { test } from "node:test";
import assert from "node:assert/strict";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  abortPendingOnSignal,
  JsonLineBuffer,
  MAX_RETAINED_RUNS,
  parseChildLine,
  QUIET_WARN_MS,
  RunRegistry,
  TICK_MS,
} from "../activity.ts";
import {
  assistantMessage,
  makeActivity,
  messageEnd,
  textDelta,
  textEnd,
  thinkingDelta,
  toolcallDelta,
  toolcallEnd,
  toolcallStart,
  toolEnd,
  toolStart,
  toolUpdate,
} from "./fixtures.ts";

test("parseChildLine ignores malformed/non-event lines; JsonLineBuffer carries split lines", () => {
  assert.equal(parseChildLine("not json"), null);
  assert.equal(parseChildLine(""), null);
  assert.equal(parseChildLine('{"no":"type"}'), null);
  assert.equal(
    parseChildLine('{"type":"message_end","message":{}}')?.type,
    "message_end",
  );

  const buffer = new JsonLineBuffer();
  assert.deepEqual(buffer.push('{"type":"message_end"'), []);
  assert.deepEqual(buffer.push(',"message":{}}\n{"type":"session"}\n'), [
    '{"type":"message_end","message":{}}',
    '{"type":"session"}',
  ]);
  assert.deepEqual(buffer.push('{"type":"message_start"'), []);
  assert.equal(buffer.flush(), '{"type":"message_start"');
  assert.equal(buffer.flush(), null);
});

test("text/thinking deltas assemble, ends replace, message_end clears drafts", () => {
  const run = makeActivity();
  run.ingest(textDelta("Hel"), 1);
  run.ingest(textDelta("lo"), 2);
  assert.equal(run.draft.get(0)?.text, "Hello");
  run.ingest(textEnd("Hello world"), 3);
  assert.equal(run.draft.get(0)?.text, "Hello world");
  run.ingest(thinkingDelta("reason", 1), 4);
  assert.deepEqual(run.draft.get(1), { kind: "thinking", text: "reason" });
  run.ingest(
    messageEnd(assistantMessage([{ type: "text", text: "Hello world" }])),
    5,
  );
  assert.equal(run.draft.size, 0);
  assert.equal(run.messages.length, 1);
  assert.equal(run.eventCount, 5);
});

test("toolcall drafts track start/delta/end and clear on message_end", () => {
  const run = makeActivity();
  run.ingest(toolcallStart("c1", "grep"), 1);
  run.ingest(toolcallDelta('{"pattern":'), 2);
  assert.equal(run.toolDrafts.get(0)?.toolName, "grep");
  assert.equal(run.toolDrafts.get(0)?.argsText, '{"pattern":');
  run.ingest(toolcallEnd("c1", "grep", { pattern: "x" }), 3);
  assert.deepEqual(run.toolDrafts.get(0)?.args, { pattern: "x" });
  run.ingest(
    messageEnd(
      assistantMessage([
        {
          type: "toolCall",
          id: "c1",
          name: "grep",
          arguments: { pattern: "x" },
        },
      ]),
    ),
    4,
  );
  assert.equal(run.toolDrafts.size, 0);
});

test("tool execution sets/clears currentTool, handles overlapping tools, touches lastEventAt", () => {
  const run = makeActivity({}, 0);
  run.ingest(toolStart("t1", "grep", { pattern: "x" }), 1);
  assert.equal(run.currentTool?.toolName, "grep");
  run.ingest(toolStart("t2", "read", { file_path: "a" }), 2);
  assert.equal(run.currentTool?.toolCallId, "t2");
  run.ingest(toolUpdate("t2", "read"), 5);
  assert.equal(run.lastEventAt, 5);
  run.ingest(toolEnd("t2", "read"), 6);
  assert.equal(run.currentTool?.toolCallId, "t1");
  run.ingest(toolEnd("t1", "grep"), 7);
  assert.equal(run.currentTool, undefined);
});

test("usage accumulates once per assistant message; only user/assistant/toolResult are kept", () => {
  const run = makeActivity();
  run.ingest(messageEnd(assistantMessage([{ type: "text", text: "a" }])), 1);
  run.ingest(messageEnd(assistantMessage([{ type: "text", text: "b" }])), 2);
  assert.equal(run.usage.turns, 2);
  assert.equal(run.usage.input, 200);
  assert.equal(run.usage.output, 20);
  assert.equal(run.usage.cost, 1);
  assert.equal(run.usage.contextTokens, 110);
  assert.equal(run.model, "test/model");
  run.ingest(messageEnd({ role: "system", content: [] }), 3);
  run.ingest(messageEnd({ role: "user", content: [], timestamp: 1 }), 4);
  run.ingest(
    messageEnd({
      role: "toolResult",
      toolCallId: "t",
      toolName: "grep",
      content: [{ type: "text", text: "hit" }],
      isError: false,
      timestamp: 2,
    }),
    5,
  );
  assert.deepEqual(
    run.messages.map((m) => m.role),
    ["assistant", "assistant", "user", "toolResult"],
  );
  assert.equal(run.usage.input, 200);
});

test("malformed message_end is ignored; unknown typed events still count as activity", () => {
  const run = makeActivity({}, 100);
  assert.doesNotThrow(() => run.ingest(messageEnd({ role: "assistant" }), 200));
  assert.equal(run.messages.length, 0);
  assert.equal(run.usage.turns, 0);
  assert.equal(run.eventCount, 0);
  assert.equal(run.lastEventAt, 100);
  assert.doesNotThrow(() =>
    run.ingest(
      { type: "session", version: 3 } as unknown as JsonAgentSessionEvent,
      300,
    ),
  );
  assert.doesNotThrow(() =>
    run.ingest({ type: "mystery" } as unknown as JsonAgentSessionEvent, 400),
  );
  assert.equal(run.eventCount, 2);
  assert.equal(run.lastEventAt, 400);
});

test("stderr tail carries chunks, keeps last five non-empty lines, and caps line length", () => {
  const run = makeActivity();
  run.addStderr("he");
  run.addStderr("llo\nworld\n");
  assert.deepEqual(run.stderrTail, ["hello", "world"]);
  run.addStderr("a\nb\nc\nd\ne\nf\n");
  assert.deepEqual(run.stderrTail, ["b", "c", "d", "e", "f"]);
  run.addStderr("x".repeat(2000) + "\n");
  assert.equal(run.stderrTail.at(-1)?.length, 1024);
});

test("pending runs start on demand; abort finishes pending immediately; finish is idempotent", () => {
  const run = makeActivity({ status: "pending" }, 0);
  assert.equal(run.elapsedMs(5_000), 0);
  run.start(1_000);
  assert.equal(run.status, "running");
  assert.equal(run.elapsedMs(5_000), 4_000);
  run.abort(2_000);
  assert.equal(run.controller.signal.aborted, true);
  assert.equal(run.status, "aborted");
  assert.equal(run.finishedAt, 2_000);
  run.finish("completed", undefined, 3_000);
  assert.equal(run.status, "aborted");
  assert.equal(run.finishedAt, 2_000);
  assert.equal(run.isQuiet(99_999), false);
});

test("quiet threshold uses injected time and resets on a recognized event", () => {
  const run = makeActivity({}, 0);
  assert.equal(run.isQuiet(19_999), false);
  assert.equal(run.isQuiet(QUIET_WARN_MS), true);
  run.ingest(toolUpdate("t", "grep"), 20_000);
  assert.equal(run.isQuiet(20_000), false);
});

test("registry ticker invalidates live runs, notifies, and stops after finish", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const runs = new RunRegistry();
  let invalidations = 0;
  let notifications = 0;
  runs.addListener(() => notifications++);
  const run = runs.create(
    { id: "a", toolCallId: "tc", agent: "scout", task: "x" },
    0,
  );
  runs.attachInvalidator(run.id, () => invalidations++);
  assert.equal(notifications, 1); // create notifies
  t.mock.timers.tick(TICK_MS);
  assert.equal(invalidations, 1);
  assert.equal(notifications, 2);
  runs.finish(run.id, "completed", undefined, 100);
  const notificationsAfterFinish = notifications;
  const invalidationsAfterFinish = invalidations;
  t.mock.timers.tick(TICK_MS * 4);
  assert.equal(invalidations, invalidationsAfterFinish);
  assert.equal(notifications, notificationsAfterFinish);
  runs.dispose();
});

test("registry keeps concurrent tool calls separate", () => {
  const runs = new RunRegistry();
  runs.create(
    { id: "tc1:single", toolCallId: "tc1", agent: "scout", task: "a" },
    1,
  );
  runs.create(
    { id: "tc2:single", toolCallId: "tc2", agent: "scout", task: "b" },
    2,
  );
  assert.deepEqual(
    runs.forTool("tc1").map((r) => r.id),
    ["tc1:single"],
  );
  assert.deepEqual(
    runs.forTool("tc2").map((r) => r.id),
    ["tc2:single"],
  );
  runs.dispose();
});

test("registry abort finalizes live run, notifies, clears invalidator, and stops ticker", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const runs = new RunRegistry();
  let notifications = 0;
  let invalidations = 0;
  runs.addListener(() => notifications++);
  const run = runs.create(
    { id: "a", toolCallId: "tc", agent: "scout", task: "x" },
    0,
  );
  runs.attachInvalidator(run.id, () => invalidations++);
  assert.equal(notifications, 1);
  runs.abort(run.id, 1_000);
  assert.equal(run.controller.signal.aborted, true);
  assert.equal(run.status, "aborted");
  assert.equal(run.finishedAt, 1_000);
  assert.equal(notifications, 2);
  t.mock.timers.tick(TICK_MS * 2);
  assert.equal(invalidations, 0);
  assert.equal(notifications, 2);
  runs.dispose();
});

test("abortPendingOnSignal aborts only pending runs and detaches on cleanup", () => {
  const runs = new RunRegistry();
  const pending1 = runs.create(
    {
      id: "p1",
      toolCallId: "tc",
      agent: "scout",
      task: "a",
      status: "pending",
    },
    0,
  );
  const pending2 = runs.create(
    {
      id: "p2",
      toolCallId: "tc",
      agent: "scout",
      task: "b",
      status: "pending",
    },
    1,
  );
  const running = runs.create(
    { id: "r1", toolCallId: "tc", agent: "scout", task: "c" },
    2,
  );
  const controller = new AbortController();
  const stop = abortPendingOnSignal(
    runs,
    [pending1, pending2, running],
    controller.signal,
  );
  controller.abort();
  assert.equal(pending1.status, "aborted");
  assert.ok(pending1.finishedAt !== undefined);
  assert.equal(pending2.status, "aborted");
  assert.equal(running.status, "running");
  assert.equal(running.controller.signal.aborted, false);
  stop();

  const late = runs.create(
    {
      id: "p3",
      toolCallId: "tc",
      agent: "scout",
      task: "d",
      status: "pending",
    },
    3,
  );
  const second = new AbortController();
  const stopSecond = abortPendingOnSignal(runs, [late], second.signal);
  stopSecond();
  second.abort();
  assert.equal(late.status, "pending");
  runs.dispose();
});

test("retention drops oldest finished runs, never live ones, and handles all-live overflow", () => {
  const runs = new RunRegistry();
  for (let i = 0; i < 21; i++) {
    const run = runs.create(
      { id: `r${i}`, toolCallId: "tc", agent: "scout", task: "x" },
      i,
    );
    if (i < 20) runs.finish(run.id, "completed", undefined, i + 100);
  }
  assert.equal(runs.list().length, MAX_RETAINED_RUNS);
  assert.equal(runs.get("r0"), undefined);
  assert.ok(runs.get("r20"));

  const allLive = new RunRegistry();
  for (let i = 0; i < 21; i++)
    allLive.create(
      { id: `l${i}`, toolCallId: "tc", agent: "scout", task: "x" },
      i,
    );
  assert.equal(allLive.list().length, 21);
  allLive.finish("l0", "completed", undefined, 100);
  assert.equal(allLive.list().length, MAX_RETAINED_RUNS);
  assert.equal(allLive.get("l0"), undefined);
  assert.ok(allLive.get("l20"));
  runs.dispose();
  allLive.dispose();
});
