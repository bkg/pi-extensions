# Live Subagent View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a live subagent activity line and an in-session `/agents` drawer that streams the selected child's transcript.

**Architecture:** A session-scoped `RunRegistry` receives the child's JSON event stream and keeps one `RunActivity` per child (drafts, tool-call drafts, active tools, finalized messages, usage, timings, abort controller). The existing tool renderers read activity suffixes from the registry; a new overlay component lists runs and renders a followed transcript from the same records using an explicit line viewport (no `ScrollView`). Nothing is persisted.

**Tech Stack:** TypeScript, pi 1.10 extension APIs, `@earendil-works/pi-tui` (`Container`, `Text`, `Markdown`, `truncateToWidth`), Node's built-in test runner via `tsx`.

**Spec:** `docs/superpowers/specs/2026-12-13-subagent-live-view-design.md`

## Global Constraints

- pi 1.10.0 APIs only; add no dependencies.
- New code lives in `subagent/run-activity.ts`, `subagent/run-format.ts`, `subagent/run-drawer.ts`; `subagent/index.ts` gains wiring only.
- Do not persist child sessions, call `ctx.switchSession`, or change the tool-result `details` schema; the model-facing result must stay byte-identical in shape.
- `RunActivity` is the single live writer for messages and usage; `SingleResult` snapshots `messages`, `usage`, `model`, `stopReason`, `errorMessage`, and `status` at `message_end` and finish (no shared mutable references).
- Constants: `TICK_MS = 250`, `QUIET_WARN_MS = 20_000`, `MAX_RETAINED_RUNS = 20`, transcript cap 500 blocks, 8 KB (UTF-8 bytes) per text-bearing block, tool-result preview 8 lines / 1 KB (UTF-8 bytes), abort arm window 2000 ms, stderr tail 5 lines × 1 KB.
- Command `/agents`; shortcut `ctrl+shift+a`; guard with `ctx.mode === "tui"` (not `ctx.hasUI`).
- Overlay: `{ anchor: "center", width: "90%", maxHeight: "85%" }`; `OverlayOptions` has no `height`. The drawer owns its viewport and clamps output to `Math.floor(tui.terminal.rows * 0.85)`; no `ScrollView` dependency.
- Timers start only when a run is pending/running and are cleared by `session_shutdown`; the drawer abort-arm timer is cleared on close/dispose/Esc/abort.
- Run commands from `subagent/`: `pnpm test`, `pnpm run typecheck`. pnpm may print a lockfile-policy WARN before scripts; tests still run.
- Never say "stalled"/"hung" in UI copy; the quiet warning says `quiet Ns`.
- Tests use `node:test` + `assert/strict`.

## Review Focus

1. A child emits a malformed or split JSON line → the line buffer carries the partial line, unparseable/malformed events are ignored, the run keeps going, and nothing throws. Pinned by Task 1 `JsonLineBuffer`/`parseChildLine`/malformed-event tests.
2. A tool runs 30s without stdout events → the row says `quiet 30s` in warning color while status stays `running`; when an event returns the warning clears. Pinned by Task 2 `formatActivity` tests with injected time, and Task 4 manual row check.
3. Two subagent tool calls run concurrently → registry records never mix; `forTool` returns only that call's runs; overlapping child tools keep the remaining active tool. Pinned by Task 1 registry/tool tests.
4. Parent abort (Ctrl+C) while runs are live → every child aborts, statuses become `aborted`, pending runs finish aborted, and the ticker stops firing. Pinned by Task 1 abort/finish/ticker-listener tests and Task 3/Task 4 manual parent-abort check.
5. A child produces a very long transcript → the drawer renders at most the last 500 blocks with an “earlier output omitted” row and byte-capped previews/8 KB blocks, while tool details stay complete. Pinned by Task 5 cap/preview tests and Task 3 snapshot/manual detail check.

---

### Task 0: Overlay/viewport pre-flight spike

**Files:** none (temporary probe only; no commit).

- [ ] **Step 1: Verify overlay input and repaint coexist with live tool rows**

Create a throwaway extension under `/tmp` that opens a minimal overlay with one focusable component, a timer-driven repaint, and an input handler. Run it in a temp directory with a slow `subagent` delegation already active (or a minimal timer-driven tool row) and confirm:

- the overlay opens, receives input, and closes with `done()`;
- the underlying tool row continues repainting;
- `tui.terminal.rows` is available and the overlay's `maxHeight: "85%"` truncates at the same bound.

- [ ] **Step 2: Record the mount decision**

If the overlay and tool row fight over input/rendering, use the non-overlay mount (`ctx.ui.custom(factory)` with no overlay options) in Task 6 and note it in a code comment. Otherwise use the overlay mount. The explicit viewport in Task 6 works in either case; do not use `ScrollView`.

---

### Task 1: Activity store and JSONL line buffer

**Files:**

- Create: `subagent/run-activity.ts`
- Create: `subagent/test/run-fixtures.ts`
- Test: `subagent/test/run-activity.test.ts`

**Interfaces:**

- Consumes: `JsonAgentSessionEvent` from `@earendil-works/pi-coding-agent`; `Message` from `@earendil-works/pi-ai`.
- Produces:
  - `type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted"`
  - `interface UsageStats { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number; turns: number }`
  - `interface NewRun { id: string; toolCallId: string; agent: string; task: string; step?: number; status?: "pending" | "running" }`
  - `interface CurrentTool { toolCallId: string; toolName: string; args: Record<string, unknown>; startedAt: number }`
  - `interface ToolCallDraft { contentIndex: number; toolCallId?: string; toolName: string; argsText: string; args?: Record<string, unknown>; startedAt: number }`
  - `class RunActivity` with constructor `(fields: NewRun, now?: number)` (default `Date.now()`), public fields `id, toolCallId, agent, task, step?, status, startedAt, lastEventAt, finishedAt?, eventCount, currentTool?, activeTools: Map<string, CurrentTool>, draft: Map<number, { kind: "text" | "thinking"; text: string }>, toolDrafts: Map<number, ToolCallDraft>, messages: Message[], usage: UsageStats, stderrTail: string[], model?, stopReason?, errorMessage?, controller: AbortController`, and methods `start(now?)`, `ingest(event, now?)`, `addStderr(chunk)`, `elapsedMs(now?)`, `isQuiet(now?)`, `abort(now?)`, `finish(status, errorMessage?, now?)`.
  - `function parseChildLine(line: string): JsonAgentSessionEvent | null`
  - `class JsonLineBuffer` with `push(chunk: string): string[]` and `flush(): string | null`
  - `class RunRegistry` with `create(fields, now?): RunActivity`, `get(id)`, `forTool(toolCallId)`, `list()`, `active()`, `finish(id, status, errorMessage?, now?)`, `attachInvalidator(id, fn)`, `addListener(fn): () => void`, `dispose()`.
  - `const TICK_MS = 250`, `QUIET_WARN_MS = 20_000`, `MAX_RETAINED_RUNS = 20`, `STDERR_TAIL_MAX_LINES = 5`, `STDERR_LINE_MAX_CHARS = 1024`.

- [ ] **Step 1: Write the fixture helpers**

`subagent/test/run-fixtures.ts`:

```ts
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { RunActivity, type NewRun } from "../run-activity.ts";

export function makeActivity(
  overrides: Partial<NewRun> = {},
  now = 0,
): RunActivity {
  return new RunActivity(
    {
      id: "tc:single",
      toolCallId: "tc",
      agent: "scout",
      task: "map the parser",
      ...overrides,
    },
    now,
  );
}

const usage = {
  input: 100,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 110,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
};

export const assistantMessage = (
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "test",
  model: "test/model",
  usage,
  stopReason: "stop",
  timestamp: 1,
  ...extra,
});

export const messageEnd = (message: unknown) =>
  ({ type: "message_end", message }) as unknown as JsonAgentSessionEvent;
export const textDelta = (delta: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "text_delta", contentIndex, delta },
  }) as unknown as JsonAgentSessionEvent;
export const textEnd = (content: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "text_end", contentIndex, content },
  }) as unknown as JsonAgentSessionEvent;
export const thinkingDelta = (delta: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "thinking_delta", contentIndex, delta },
  }) as unknown as JsonAgentSessionEvent;
export const toolcallStart = (id: string, toolName: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex,
      id,
      toolName,
    },
  }) as unknown as JsonAgentSessionEvent;
export const toolcallDelta = (delta: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex, delta },
  }) as unknown as JsonAgentSessionEvent;
export const toolcallEnd = (
  id: string,
  name: string,
  args: Record<string, unknown>,
  contentIndex = 0,
) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex,
      toolCall: { type: "toolCall", id, name, arguments: args },
    },
  }) as unknown as JsonAgentSessionEvent;
export const toolStart = (
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown> = {},
) =>
  ({
    type: "tool_execution_start",
    toolCallId,
    toolName,
    args,
  }) as unknown as JsonAgentSessionEvent;
export const toolUpdate = (toolCallId: string, toolName: string) =>
  ({
    type: "tool_execution_update",
    toolCallId,
    toolName,
    args: {},
    partialResult: {},
  }) as unknown as JsonAgentSessionEvent;
export const toolEnd = (toolCallId: string, toolName: string) =>
  ({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: {},
    isError: false,
  }) as unknown as JsonAgentSessionEvent;
```

- [ ] **Step 2: Write the failing tests**

`subagent/test/run-activity.test.ts` — include these cases (and the fixture helpers):

```ts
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
  assert.equal(run.draft.get(1), { kind: "thinking", text: "reason" });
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

test("malformed message_end and unknown/session events are ignored without throwing", () => {
  const run = makeActivity({}, 100);
  assert.doesNotThrow(() => run.ingest(messageEnd({ role: "assistant" }), 200));
  assert.equal(run.messages.length, 0);
  assert.equal(run.usage.turns, 0);
  assert.doesNotThrow(() =>
    run.ingest({ type: "session", version: 3 } as any, 300),
  );
  assert.doesNotThrow(() => run.ingest({ type: "mystery" } as any, 300));
  assert.equal(run.eventCount, 0);
  assert.equal(run.lastEventAt, 100);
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
  assert.equal(run.isQuiet(20_000), true);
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
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd subagent && pnpm test`
Expected: FAIL — `run-activity.ts` does not exist.

- [ ] **Step 4: Implement `run-activity.ts`**

Key behavior:

- `JsonLineBuffer`: split only on `\n`; carry the last partial line; `flush()` returns the trimmed partial line once or `null`. Do not use `readline` (it splits on Unicode separators).
- `parseChildLine`: trim, `JSON.parse`, return only non-null non-array objects with a string `type`; swallow parse errors.
- `RunActivity` constructor: copy `NewRun` fields; `status = fields.status ?? "running"`; `startedAt = lastEventAt = now` (default `Date.now()`); `usage` zeroed; `stderrTail = []`; `eventCount = 0`; `activeTools = new Map()`; `draft = new Map()`; `toolDrafts = new Map()`; `controller = new AbortController()`; private stderr carry buffer.
- `start(now = Date.now())`: if status is `"pending"`, set `"running"` and `startedAt = lastEventAt = now`; otherwise leave timestamps/status unchanged.
- `ingest(event, now = Date.now())`: validate the event type and required payload fields **before** touching activity. Recognized event types are `message_start`, `message_update`, `message_end`, `tool_execution_start`/`update`/`end`, `agent_start`/`end`/`settled`, `turn_start`/`end`, `auto_retry_start`/`end`. Unknown types, the JSONL `session` header, malformed payloads, and `message_end` roles other than `user`/`assistant`/`toolResult` are ignored without changing `lastEventAt`/`eventCount`. For valid recognized events set `lastEventAt = now` and increment `eventCount`, then:
  - `message_update`: validate `assistantMessageEvent`; `text_start`/`thinking_start` set an empty draft; `text_delta`/`thinking_delta` append (creating the block if absent); `text_end`/`thinking_end` replace with `content`; `toolcall_start` set a `toolDrafts` entry from `id`/`toolName`; `toolcall_delta` append `delta`; `toolcall_end` replace the draft with the authoritative `toolCall` (`id`, `name`, `arguments`); `start`/`done`/`error` are no-ops. Malformed fields are ignored.
  - `tool_execution_start`: validate `toolCallId`/`toolName`; create `CurrentTool` with `args` (default `{}`) and `startedAt: now`; set in `activeTools` and set `currentTool`.
  - `tool_execution_update`: validate `toolCallId`/`toolName`; no-op after touching activity.
  - `tool_execution_end`: validate `toolCallId`; remove matching id from `activeTools`; if it was `currentTool`, set `currentTool` to the most recently inserted remaining active tool or `undefined`.
  - `message_end`: require an object message with role `user`/`assistant`/`toolResult`; for `assistant`, require `Array.isArray(content)` and an object `usage` (otherwise ignore as malformed); clear `draft`/`toolDrafts`; push the message; increment turns; add input/output/cacheRead/cacheWrite; add `usage.cost?.total ?? 0`; set `contextTokens = usage.totalTokens`; set `model` when `message.model` is a string; set `stopReason` when present; set `errorMessage` when `message.errorMessage` is truthy (preserve an earlier error otherwise). For `user`/`toolResult`, push the message.
  - Everything else ignored; never throw on malformed events.
- `addStderr(chunk)`: append to private buffer; split complete lines on `\n`; strip trailing `\r`; drop empty lines; cap each line at `STDERR_LINE_MAX_CHARS`; push to `stderrTail` and trim to last `STDERR_TAIL_MAX_LINES`. Keep partial line for the next chunk.
- `elapsedMs(now = Date.now())`: `0` for `"pending"`, otherwise `(finishedAt ?? now) - startedAt` (guard non-finite).
- `isQuiet(now = Date.now())`: status `"running"` and `now - lastEventAt >= QUIET_WARN_MS`.
- `abort(now = Date.now())`: call `controller.abort()`; if status is `"pending"`, call `finish("aborted", "Subagent was aborted", now)`.
- `finish(status, errorMessage?, now = Date.now())`: only if current status is not final; flush the stderr carry; set status/finishedAt; clear `currentTool`/`activeTools`; if `errorMessage` is provided and `this.errorMessage` is empty, set it. Keep drafts for display.
- `RunRegistry`:
  - `create(fields, now?)`: construct `RunActivity`, insert in a `Map`, start the ticker when any run is pending/running, notify listeners, trim retention, return.
  - Ticker: one `setInterval(TICK_MS)`; each tick calls every live invalidator and every listener. Stop the interval when no run is pending/running.
  - `finish(id, status, errorMessage?, now?)`: look up; call `activity.finish`; delete its invalidator; trim retention; notify; stop ticker if nothing live.
  - `attachInvalidator(id, fn)`: ignore missing/finished runs; otherwise store one callback per run id.
  - `addListener`: returns unsubscribe; `active()` returns pending/running runs; `list()` returns insertion order; `forTool()` filters and sorts by `step ?? 0`.
  - Retention: while size > `MAX_RETAINED_RUNS`, delete the oldest insertion-order entry whose status is final; if all entries are live, break (allow overflow).
  - `dispose()`: stop ticker, clear maps/invalidators/listeners.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd subagent && pnpm test`
Expected: the new activity tests PASS; existing agent tests PASS.

- [ ] **Step 6: Typecheck**

Run: `cd subagent && pnpm run typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add subagent/run-activity.ts subagent/test/run-fixtures.ts subagent/test/run-activity.test.ts
git commit -m "feat(subagent): add live run activity store"
```

---

### Task 2: Shared formatters and activity suffix

**Files:**

- Create: `subagent/run-format.ts`
- Modify: `subagent/index.ts` (remove the moved helpers and local `UsageStats`/`ChildStatus` duplicates)
- Test: `subagent/test/run-format.test.ts`

**Interfaces:**

- Consumes: `RunActivity`/`UsageStats` from `./run-activity.ts`; `formatReadLineRange` from `@earendil-works/pi-coding-agent`.
- Produces:
  - `formatTokens(count: number): string`
  - `formatUsageStats(usage: UsageStats, model?: string): string`
  - `formatToolCall(toolName: string, args: Record<string, unknown>, themeFg: (color: any, text: string) => string): string`
  - `formatDuration(ms: number): string`
  - `formatActivity(run: RunActivity, now: number, themeFg: (color: any, text: string) => string): string`

- [ ] **Step 1: Write the failing tests**

`subagent/test/run-format.test.ts`:

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd subagent && pnpm test`
Expected: FAIL — `run-format.ts` does not exist.

- [ ] **Step 3: Move the existing helpers**

Cut `formatTokens`, `formatUsageStats`, and `formatToolCall` from `subagent/index.ts` into `subagent/run-format.ts` unchanged except for importing `UsageStats` from `./run-activity.ts`. Export them and import them in `index.ts`. Import `formatReadLineRange` in `run-format.ts` (remove the now-unused import from `index.ts`). Remove local `UsageStats`/`ChildStatus` definitions from `index.ts` in favor of the `run-activity.ts` exports.

- [ ] **Step 4: Add `formatDuration` and `formatActivity`**

`formatDuration`:

- `< 10_000`: `${(ms / 1000).toFixed(1)}s`
- `< 60_000`: `${Math.floor(ms / 1000)}s`
- otherwise `${Math.floor(ms / 60_000)}m ${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}s`

`formatActivity(run, now, fg)`:

- pending → `"queued"`
- final status → `formatDuration(run.elapsedMs(now))`
- running: `elapsed = formatDuration(run.elapsedMs(now))`; `state`:
  - `"starting"` when `eventCount === 0`;
  - `${formatToolCall(tool.toolName, tool.args, fg)} · ${formatDuration(now - tool.startedAt)}` when `currentTool`;
  - `calling ${latestToolDraft.toolName}…` when `toolDrafts` is non-empty (pick highest `contentIndex`);
  - `"writing…"` if any draft is text;
  - `"thinking…"` if any draft is thinking;
  - otherwise `"waiting for model…"`.
- Return `${elapsed} · ${state}`; when `run.isQuiet(now)`, append `fg("warning", " · quiet " + formatDuration(now - run.lastEventAt))`.
- Never include the word `running` in the state (the row header already shows status).

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd subagent && pnpm test`
Expected: new format tests PASS; all previous tests PASS.

- [ ] **Step 6: Typecheck**

Run: `cd subagent && pnpm run typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add subagent/run-format.ts subagent/index.ts subagent/test/run-format.test.ts
git commit -m "refactor(subagent): share formatters and add activity suffix"
```

---

### Task 3: Wire the activity store into execution

**Files:**

- Modify: `subagent/index.ts`
- Test: existing `subagent/test/*.test.ts` plus manual smoke checks

**Interfaces:**

- Consumes: `RunActivity`, `RunRegistry`, `JsonLineBuffer`, `parseChildLine` from Task 1; `formatActivity` from Task 2.
- Produces: `SingleResult` unchanged externally; every child run has a registry record with final status, error, messages, usage, and stderr tail; `SingleResult` snapshots from `RunActivity` at `message_end` and finish.

- [ ] **Step 1: Record the baseline**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS. If this fails, stop and fix before touching wiring.

- [ ] **Step 2: Create the registry in the factory**

In `export default function (pi: ExtensionAPI)`:

```ts
const runs = new RunRegistry();
pi.on("session_shutdown", () => runs.dispose());
```

Use the existing `execute(_toolCallId, ...)` as `execute(toolCallId, ...)`.

- [ ] **Step 3: Create pending records and pass them to `runSingleAgent`**

- Chain, inside the loop: `const activity = runs.create({ id: `${toolCallId}:chain:${i + 1}`, toolCallId, agent: step.agent, task: step.task, step: i + 1, status: "pending" });`
- Parallel, before `mapWithConcurrencyLimit`: create all records with `status: "pending"` and ids `${toolCallId}:parallel:${i}`; inside the worker pass `parallelRuns[index]`.
- Single: `${toolCallId}:single`, `status: "pending"`.
- New signature: `runSingleAgent(runs, dispatchDefaults, resolvedAgent, activity, task, signal, onUpdate, makeDetails)`; `task` is the possibly expanded chain task (kept separate from `activity.task`, which stores the original step task for display); `agentName` is `activity.agent`; `step` is `activity.step`.

- [ ] **Step 4: Make `RunActivity` the single writer and finish on every exit**

Restructure `runSingleAgent` so the whole body is inside `try/catch/finally`:

- Compute `combined = signal ? AbortSignal.any([signal, activity.controller.signal]) : activity.controller.signal` before any checks.
- Use an idempotent `finishActivity(status, errorMessage?)` helper that calls `runs.finish(activity.id, status, errorMessage)` once.
- Pre-start abort: return `createUnstartedResult(..., "aborted", msg)` and call `finishActivity("aborted", msg)`.
- Unknown agent: return `createUnstartedResult(..., "failed", msg)` and call `finishActivity("failed", msg)`.
- Create `currentResult` with `status: "running"`, `model: requestedModel`, `step: activity.step`, empty `messages`/`usage`; call `activity.start()` before prompt writing/spawning.
- Define `snapshotResult()`: copy `messages: [...activity.messages]`, `usage: { ...activity.usage }`, `stopReason: activity.stopReason`, `errorMessage: activity.errorMessage`, and `model: activity.model ?? currentResult.model`. Use it at each `message_end` before `emitUpdate()`. At finish, set `currentResult.status` from the computed outcome, call `finishActivity(status, error)` (which calls `activity.finish`), then call `snapshotResult()` and `currentResult.status = status`.
- In `processLine`: `const event = parseChildLine(line); if (!event) return; activity.ingest(event);` then if `event.type === "message_end"` call `snapshotResult()` and `emitUpdate()`. Keep `onUpdate` on `message_end` only.
- Replace the manual stdout line buffer with `new JsonLineBuffer()`; call `push(data.toString())`, and `flush()` on process `close`.
- In the stderr listener: `activity.addStderr(data.toString())` in addition to `currentResult.stderr += data.toString()`.
- Use `combined` for the pre-start check, post-prompt-write check, and abort listener; keep the existing SIGTERM → 5s SIGKILL path and status logic. After computing final status/error/exitCode/terminationSignal, call `finishActivity(currentResult.status, currentResult.errorMessage)`, then `snapshotResult()` and set `currentResult.status` to that final status.
- In `catch (error)`: compute `message`; if `currentResult` exists, set `currentResult.status = "failed"` and set `currentResult.errorMessage` from `message` when empty; call `finishActivity("failed", message)`; then `snapshotResult()` and set `currentResult.status = "failed"`; rethrow.
- In `finally`: if `currentResult` still exists and activity is not final, set `currentResult.status = "failed"`, set `currentResult.errorMessage ??= "Subagent failed before completion"`, call `finishActivity("failed", currentResult.errorMessage)`, then snapshot; clean up temp prompt files/dir as today.
- Do not leave any early return outside the try/finally that skips `finishActivity`.

- [ ] **Step 5: Per-run abort**

`activity.controller` is created by `RunActivity`. Use `combined` everywhere the old `signal` was used inside `runSingleAgent`; `activity.abort()` aborts only that run. A pending run aborted by the drawer finishes immediately and `runSingleAgent` returns an aborted result without spawning.

- [ ] **Step 6: Run tests and typecheck**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS, no double-counted usage; snapshot fields match activity.

- [ ] **Step 7: Manual delegation smoke test**

Run in a temp directory with a repo-relative extension path (needs a configured provider):

```bash
repo_root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d) && cd "$tmp" && pi -ne --mode json --no-session \
  --extension "$repo_root/subagent" \
  "Use the subagent tool once in single mode with agent reviewer and task 'Reply with exactly OK'. Then report the output."
```

Expected: exit 0; the tool result text contains `OK`; `details.results[0].status` is `"completed"`; `usage.turns` is `1`; `messages` and `usage` are complete snapshots; no extension errors. Also confirm the tool result details still contain the full transcript after the live record is retained.

- [ ] **Step 8: Commit**

```bash
git add subagent/index.ts
git commit -m "feat(subagent): feed execution through the activity registry"
```

---

### Task 4: Inline activity line

**Files:**

- Modify: `subagent/index.ts`
- Test: manual rendering check (formatting is already pinned by Task 2 tests)

**Interfaces:**

- Consumes: `formatActivity`, `RunRegistry.get`/`forTool`/`attachInvalidator`.
- Produces: live `· Ns · action · quiet Ns` suffixes on single, chain-step, and parallel-agent rows.

- [ ] **Step 1: Register invalidators for live runs**

At the top of `renderResult`, before branching:

```ts
for (const run of runs.forTool(context.toolCallId)) {
  if (run.status === "pending" || run.status === "running") {
    runs.attachInvalidator(run.id, context.invalidate);
  }
}
```

The renderer already receives `context` (currently `_context`); rename it.

- [ ] **Step 2: Add suffixes**

Helper inside `renderResult`:

```ts
const suffix = (run: RunActivity | undefined) =>
  run ? ` · ${formatActivity(run, Date.now(), theme.fg.bind(theme))}` : "";
```

- Single: append `suffix(runs.get(`${context.toolCallId}:single`))` to both collapsed and expanded headers.
- Chain: append `suffix(runs.get(`${context.toolCallId}:chain:${r.step}`))` after each step's status icon, in collapsed and expanded views.
- Parallel: use `details.results.entries()` so the index is available; append `suffix(runs.get(`${context.toolCallId}:parallel:${i}`))` after the icon.

- [ ] **Step 3: Replace dead placeholders while live**

- Single collapsed: when the run is live and `displayItems.length === 0`, do not add `(no output)` (the header suffix carries the activity). Keep `(no output)` when there is no live record or the run is completed.
- Parallel/chain collapsed: when a live record exists and `displayItems.length === 0`, omit `(running...)`/`(pending...)`/`(no output)` for that live run; keep placeholders only when no live record exists (resumed sessions) or the run is finished with no output.

- [ ] **Step 4: Run tests and typecheck**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS.

- [ ] **Step 5: Manual rendering check**

Run the smoke delegation from Task 3 with a slow task (for example `agent: scout`, task: "run `sleep 30` in bash, then report done"). While it runs, confirm:

- the row shows `⏳ scout (bundled) [running] · Ns · $ sleep 30 · Ns` (duration first, no duplicate `running` word);
- after 20s without events it adds ` · quiet Ns` in warning color;
- after completion it shows `✓ scout (bundled) · Ns`;
- `Ctrl+O` still shows Task/Output as before;
- start a slow run in a separate `pi` process, send it `SIGINT`/Ctrl+C, and confirm the child exits and the run status is `aborted` (parent abort path).

- [ ] **Step 6: Commit**

```bash
git add subagent/index.ts
git commit -m "feat(subagent): show live elapsed and quiet time in tool rows"
```

---

### Task 5: Transcript block builder and caps (pure)

**Files:**

- Create: `subagent/run-drawer.ts` (pure helpers only in this task)
- Create: `subagent/test/run-drawer.test.ts`

**Interfaces:**

- Consumes: `RunRegistry`, `RunActivity`, `formatToolCall`, `formatDuration`, `formatActivity`.
- Produces:
  - `type TranscriptBlock = { kind: "task"; text: string } | { kind: "text"; text: string; streaming: boolean } | { kind: "thinking"; text: string } | { kind: "toolCall"; toolCallId?: string; toolName: string; args: Record<string, unknown>; live?: boolean; elapsedMs?: number } | { kind: "toolResult"; toolCallId: string; toolName: string; text: string; isError: boolean } | { kind: "notice"; text: string; level?: "warning" | "error" }`
  - `filterRuns(runs: RunActivity[], filter?: string): RunActivity[]`
  - `buildTranscriptBlocks(run: RunActivity, showThinking: boolean, now?: number): TranscriptBlock[]`
  - `capTranscriptBlocks(blocks: TranscriptBlock[]): TranscriptBlock[]`

- [ ] **Step 1: Write the failing tests**

`subagent/test/run-drawer.test.ts` — at minimum:

```ts
test("filterRuns orders live first, finished newest-first, and matches agent or id", () => {
  const runs = new RunRegistry();
  const old = runs.create(
    {
      id: "tc:d:0",
      toolCallId: "tc",
      agent: "scout",
      task: "a",
      status: "pending",
    },
    0,
  );
  old.start(0);
  runs.finish("tc:d:0", "completed", undefined, 100);
  runs.create(
    {
      id: "tc:d:1",
      toolCallId: "tc",
      agent: "worker",
      task: "b",
      status: "pending",
    },
    200,
  );
  runs.create(
    { id: "tc:d:2", toolCallId: "tc", agent: "reviewer", task: "c" },
    300,
  );
  const ordered = filterRuns(runs.list());
  assert.deepEqual(
    ordered.map((r) => r.agent),
    ["reviewer", "worker", "scout"],
  );
  assert.deepEqual(
    filterRuns(runs.list(), "WORK").map((r) => r.agent),
    ["worker"],
  );
  assert.deepEqual(
    filterRuns(runs.list(), "d:1").map((r) => r.agent),
    ["worker"],
  );
  runs.dispose();
});

test("buildTranscriptBlocks keeps order, hides thinking, and includes live tool calls once", () => {
  const run = makeActivity({}, 0);
  run.ingest(
    messageEnd(
      assistantMessage([
        { type: "thinking", thinking: "secret" },
        { type: "text", text: "hello" },
        {
          type: "toolCall",
          id: "t1",
          name: "grep",
          arguments: { pattern: "x", path: "src" },
        },
      ]),
    ),
    1,
  );
  run.ingest(toolStart("t1", "grep", { pattern: "x", path: "src" }), 2);
  run.ingest(
    messageEnd({
      role: "toolResult",
      toolCallId: "t1",
      toolName: "grep",
      content: [{ type: "text", text: "src/a.ts:1:x" }],
      isError: false,
      timestamp: 3,
    }),
    3,
  );
  run.ingest(textDelta("partial"), 4);
  const blocks = buildTranscriptBlocks(run, false, 4_000);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["task", "text", "toolCall", "toolResult", "text"],
  );
  assert.equal((blocks.find((b) => b.kind === "toolCall") as any).live, true);
  assert.equal((blocks.at(-1) as { streaming: boolean }).streaming, true);
  assert.ok(!blocks.some((b) => b.kind === "thinking"));
  assert.ok(
    buildTranscriptBlocks(run, true, 4_000).some((b) => b.kind === "thinking"),
  );
  run.finish("completed", undefined, 5_000);
  assert.equal(
    (buildTranscriptBlocks(run, false, 6_000).at(-1) as { streaming: boolean })
      .streaming,
    false,
  );
});

test("streaming toolcall draft becomes a live toolCall block", () => {
  const run = makeActivity({}, 0);
  run.ingest(toolcallStart("c1", "grep"), 1);
  const block = buildTranscriptBlocks(run, false, 2_000).find(
    (b) => b.kind === "toolCall",
  ) as any;
  assert.equal(block.toolName, "grep");
  assert.equal(block.live, true);
});

test("tool result preview is capped at 8 lines and 1 KB bytes; non-text blocks are labeled", () => {
  const run = makeActivity();
  run.ingest(
    messageEnd({
      role: "toolResult",
      toolCallId: "t",
      toolName: "bash",
      content: [
        {
          type: "text",
          text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"),
        },
        { type: "image", data: "", mimeType: "image/png" },
      ],
      isError: true,
      timestamp: 1,
    }),
  );
  const block = buildTranscriptBlocks(run, false).find(
    (b) => b.kind === "toolResult",
  ) as { text: string; isError: boolean };
  assert.equal(block.text.split("\n").length <= 8, true);
  assert.equal(Buffer.byteLength(block.text, "utf8") <= 1024, true);
  assert.match(block.text, /\[image\]/);
  assert.equal(block.isError, true);
});

test("capTranscriptBlocks keeps the last 500 blocks, flags the cut, and caps block bytes", () => {
  const blocks = Array.from({ length: 600 }, (_, i) => ({
    kind: "notice" as const,
    text: `n${i}`,
  }));
  const capped = capTranscriptBlocks(blocks);
  assert.equal(capped.length, 501);
  assert.equal(capped[0].kind, "notice");
  assert.match(capped[0].text, /earlier output omitted/);
  assert.equal(capped.at(-1)?.text, "n599");

  const huge = capTranscriptBlocks([
    { kind: "text", text: "x".repeat(9000), streaming: false },
  ]);
  const text = (huge[0] as { text: string }).text;
  assert.equal(Buffer.byteLength(text, "utf8") <= 8192, true);
  assert.match(text, /truncated/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd subagent && pnpm test`
Expected: FAIL — `run-drawer.ts` does not exist.

- [ ] **Step 3: Implement the pure helpers**

- `filterRuns`: case-insensitive match on `agent` or `id`; sort live (pending/running) first by `startedAt` descending, then finished by `finishedAt ?? startedAt` descending.
- `truncateUtf8(text, maxBytes, suffix)`: return text unchanged when `Buffer.byteLength(text, "utf8") <= maxBytes`; otherwise cut on code-point boundaries so the result including `suffix` fits within `maxBytes`. Use this for the 8 KB/1 KB caps.
- `previewToolResult(content)`: accept text and content-block arrays; collect non-text labels (`[image]` for image blocks, `[content]` for other blocks) into a leading label line, then the text lines; take the first 8 lines (when more lines exist, mark the eighth line with ` …`), then cap to 1024 UTF-8 bytes with ` …`.
- `buildTranscriptBlocks`: `task` first; then each message in order:
  - assistant text → `text` block (`streaming: false`); thinking → only when `showThinking`; tool calls → `toolCall` blocks with `toolCallId: part.id`, `toolName: part.name`, `args: part.arguments`.
  - toolResult → one `toolResult` block with `previewToolResult(message.content)` and `isError`.
  - user/system/other messages ignored.
  - drafts sorted by contentIndex → `text` blocks with `streaming: run.status === "running"` (so aborted/finished drafts show without a cursor) or `thinking` blocks when `showThinking`.
  - toolDrafts sorted by contentIndex → `toolCall` blocks with `live: true` and `elapsedMs: now - draft.startedAt`.
  - `currentTool`: if a toolCall block with the same `toolCallId` already exists (from a finalized assistant message), set `live: true` and `elapsedMs: now - currentTool.startedAt`; otherwise append a live `toolCall` block. Never duplicate the same toolCallId.
  - failed/aborted run with `errorMessage` → append `notice` `Error: …` (`level: "error"`); append `notice` `stderr: …` when `stderrTail` is non-empty.
- `capTranscriptBlocks`: if more than 500 blocks, keep the last 500 and prepend one `notice` `⚠ earlier output omitted`; truncate any text-bearing block (`task`, `text`, `toolResult`, `notice`) above 8192 UTF-8 bytes with `\n… (truncated)`. Return the capped blocks; do not render Markdown here.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add subagent/run-drawer.ts subagent/test/run-drawer.test.ts
git commit -m "feat(subagent): build and cap live transcript blocks"
```

---

### Task 6: `/agents` drawer UI, viewport, and registration

**Files:**

- Modify: `subagent/run-drawer.ts`
- Modify: `subagent/index.ts` (one registration call)
- Modify: `subagent/test/run-drawer.test.ts`

**Interfaces:**

- Consumes: Task 5 helpers; `RunRegistry`, `RunActivity`, `formatToolCall`, `formatDuration`, `formatActivity`, `Theme`/`getMarkdownTheme`, pi-tui `Component`, `Container`, `Text`, `Markdown`, `truncateToWidth`.
- Produces:
  - `function sliceViewport<T>(lines: T[], scrollTop: number, height: number): { lines: T[]; scrollTop: number }`
  - `interface AgentDrawerOptions { runs: RunRegistry; theme: Theme; keybindings: KeybindingsManager; requestRender: () => void; done: () => void; maxHeight: () => number; filter?: string; initialRunId?: string }`
  - `class AgentDrawer implements Component` with `handleInput(data)`, `render(width)`, `invalidate()`, `close()`, `dispose()`.
  - `function registerAgentDrawer(pi: ExtensionAPI, runs: RunRegistry): void`

- [ ] **Step 1: Confirm the Task 0 mount decision**

If Task 0 chose the docked fallback, mount with `ctx.ui.custom(factory)` and no overlay options; otherwise use the overlay options from Global Constraints. Note the decision in a code comment. The drawer viewport is identical either way.

- [ ] **Step 2: Write the failing drawer tests**

Add to `subagent/test/run-drawer.test.ts`:

```ts
const fakeTheme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as Theme;
const fakeKeybindings = {
  matches: (data: string, binding: string) =>
    ({
      "tui.select.up": "up",
      "tui.select.down": "down",
      "tui.select.pageUp": "pageUp",
      "tui.select.pageDown": "pageDown",
      "tui.select.confirm": "enter",
      "tui.select.cancel": "escape",
    })[binding] === data,
} as unknown as KeybindingsManager;

function makeDrawer(
  runs: RunRegistry,
  options: Partial<AgentDrawerOptions> = {},
) {
  return new AgentDrawer({
    runs,
    theme: fakeTheme,
    keybindings: fakeKeybindings,
    requestRender() {},
    done() {},
    maxHeight: () => 12,
    ...options,
  });
}

test("drawer clamps output to maxHeight and scrolls/follows the transcript", () => {
  const runs = new RunRegistry();
  const run = runs.create(
    { id: "tc:single", toolCallId: "tc", agent: "scout", task: "x" },
    0,
  );
  for (let i = 0; i < 20; i++) {
    run.ingest(
      messageEnd(assistantMessage([{ type: "text", text: `line ${i}` }])),
      i + 1,
    );
  }
  const drawer = makeDrawer(runs, { maxHeight: () => 12 });
  drawer.handleInput("enter");
  const lines = drawer.render(80);
  assert.equal(lines.length <= 12, true);
  assert.match(lines.join("\n"), /line 19/);
  drawer.handleInput("up");
  const scrolled = drawer.render(80).join("\n");
  assert.notEqual(scrolled, lines.join("\n"));
  drawer.handleInput("f");
  assert.match(drawer.render(80).join("\n"), /line 19/);
  drawer.close();
  runs.dispose();
});

test("double k aborts live runs; second press after expiry re-arms; esc clears arm; close clears timer", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs = new RunRegistry();
  const run = runs.create(
    { id: "tc:single", toolCallId: "tc", agent: "scout", task: "x" },
    0,
  );
  let aborted = 0;
  run.controller.signal.addEventListener("abort", () => aborted++);
  const drawer = makeDrawer(runs, { initialRunId: run.id });
  drawer.handleInput("k");
  assert.equal(aborted, 0);
  drawer.handleInput("k");
  assert.equal(aborted, 1);
  drawer.close();

  const run2 = runs.create(
    { id: "tc2:single", toolCallId: "tc2", agent: "scout", task: "y" },
    1,
  );
  const drawer2 = makeDrawer(runs, { initialRunId: run2.id });
  drawer2.handleInput("k");
  drawer2.handleInput("escape");
  drawer2.handleInput("k");
  assert.equal(run2.controller.signal.aborted, false);
  t.mock.timers.tick(2000);
  drawer2.handleInput("k");
  assert.equal(run2.controller.signal.aborted, false);
  drawer2.handleInput("k");
  assert.equal(run2.controller.signal.aborted, true);
  drawer2.close();
  runs.dispose();
});

test("esc returns to list when opened from it and closes when opened directly", () => {
  const runs = new RunRegistry();
  const a = runs.create(
    { id: "tc:d:0", toolCallId: "tc", agent: "scout", task: "a" },
    0,
  );
  runs.create(
    { id: "tc:d:1", toolCallId: "tc", agent: "worker", task: "b" },
    1,
  );
  let closed = 0;
  const drawer = makeDrawer(runs, { done: () => closed++ });
  drawer.handleInput("enter");
  drawer.handleInput("escape");
  assert.equal(closed, 0);
  assert.match(drawer.render(80).join("\n"), /scout/);
  drawer.handleInput("escape");
  assert.equal(closed, 1);

  const direct = makeDrawer(runs, { initialRunId: a.id, done: () => closed++ });
  direct.handleInput("escape");
  assert.equal(closed, 2);
  runs.dispose();
});

test("registerAgentDrawer reports no runs without opening the drawer", async () => {
  let notified: string | undefined;
  let opened = false;
  let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
  const pi = {
    registerCommand: (_name: string, opts: any) => {
      handler = opts.handler;
    },
    registerShortcut: () => {},
  } as any;
  const ctx = {
    mode: "tui",
    ui: {
      notify: (m: string) => {
        notified = m;
      },
      custom: () => {
        opened = true;
      },
    },
  } as any;
  const runs = new RunRegistry();
  registerAgentDrawer(pi, runs);
  await handler!("", ctx);
  assert.equal(opened, false);
  assert.match(notified ?? "", /no runs/);
  runs.dispose();
});
```

(`handler` is captured from `registerCommand` in the test.)

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd subagent && pnpm test`
Expected: FAIL — `AgentDrawer`/`registerAgentDrawer` do not exist.

- [ ] **Step 4: Implement `AgentDrawer` and `registerAgentDrawer`**

- `sliceViewport(lines, scrollTop, height)`: clamp `scrollTop` to `0..max(0, lines.length - height)`; return the slice and clamped scrollTop.
- `AgentDrawer` constructor stores options; initializes `mode = "list" | "transcript"`, `selectedIndex = 0`, `scrollTop = 0`, `follow = true`, `showThinking = false`, `openedFromList = false`, `abortArm: { runId: string; timer: ReturnType<typeof setTimeout> } | undefined`. If `initialRunId` exists, start in transcript mode; else if `filter` yields exactly one run, start transcript on it; otherwise list mode. Subscribe to `runs.addListener(() => this.requestRender())`; unsubscribe on close/dispose.
- `invalidate()`: clear any cached render state (or no-op if render builds fresh); required by `Component`.
- `render(width)`:
  - `maxHeight = Math.max(5, options.maxHeight())`; `FRAME_LINES = 5` (top border, header, separator, footer, bottom border); `bodyHeight = Math.max(1, maxHeight - FRAME_LINES)`.
  - List mode: rows = `filterRuns(runs.list(), filter)`; clamp `selectedIndex`; slice rows around selection so the selected row is visible within `bodyHeight`; render selected row with `theme.fg("accent", ...)`, icons `⏳`/`✓`/`✗`, duration/activity, task preview, and failure summary; empty list renders `No runs`.
  - Transcript mode: get the open run; header includes agent, status, `formatActivity(run, now, theme.fg.bind(theme))`, tool count (count toolCall blocks/messages), `formatUsageStats(run.usage, run.model)`, and model; body blocks = `capTranscriptBlocks(buildTranscriptBlocks(run, showThinking, now))`; render each kept block to lines at inner width:
    - finalized text → `Markdown` with `getMarkdownTheme()`, streaming text → `Text` + `▍`;
    - thinking → dim `Text` with `✎ `;
    - toolCall → `→ ` + `formatToolCall(...)` plus live elapsed when `live`;
    - toolResult → muted/error indented ` ↳` preview;
    - notice → warning/error `Text`.
  - Apply `sliceViewport(bodyLines, follow ? max(0, bodyLines.length - bodyHeight) : scrollTop, bodyHeight)`; when `follow`, keep `scrollTop` at the end. Frame with `┌─ agents ─…┐`/`│ … │`/`└…┘` using `truncateToWidth`; return at most `maxHeight` lines. Footer includes key hints and, when armed, `press k again to abort`.
- `handleInput(data)`:
  - Use `keybindings.matches(data, ...)` for `tui.select.up`, `tui.select.down`, `tui.select.pageUp`, `tui.select.pageDown`, `tui.select.confirm`, `tui.select.cancel`; literal `f`, `t`, `k` are handled as specified.
  - List mode: up/down move selection (clamp); page up/down move by body height; confirm opens the selected run in transcript mode with `openedFromList = true`; cancel closes; `k` arms the selected live run.
  - Transcript mode: up/down scroll one line and clear `follow` when moving away from the end; page up/down scroll by `bodyHeight`; `f` sets `follow = true`; `t` toggles thinking; `k` arms the open live run; cancel clears an armed abort first, otherwise returns to list if `openedFromList`, else closes.
  - `k` on a non-live run is ignored. First `k` sets `abortArm` and a 2000 ms timer that clears the arm and requests render; second `k` clears the timer, calls `run.abort()`, clears the arm, and requests render. Every state change calls `requestRender()`.
  - `close()`: clear abort-arm timer, unsubscribe, call `done()`; `dispose()`: clear timer and unsubscribe without calling `done()`.
- `registerAgentDrawer(pi, runs)`:

```ts
const open = async (ctx: ExtensionContext, filter?: string) => {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("subagents: TUI only", "info");
    return;
  }
  const matching = filterRuns(runs.list(), filter);
  if (matching.length === 0) {
    ctx.ui.notify("subagents: no runs", "info");
    return;
  }
  await ctx.ui.custom<void>(
    (tui, theme, keybindings, done) =>
      new AgentDrawer({
        runs,
        theme,
        keybindings,
        done: () => done(undefined),
        filter,
        initialRunId: matching.length === 1 ? matching[0].id : undefined,
        requestRender: () => tui.requestRender(),
        maxHeight: () => Math.floor(tui.terminal.rows * 0.85),
      }),
    {
      overlay: true,
      overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" },
    },
  );
};
pi.registerCommand("agents", {
  description: "Inspect running and recent subagent sessions",
  handler: (args, ctx) => open(ctx, args.trim() || undefined),
});
pi.registerShortcut("ctrl+shift+a", {
  description: "Inspect subagent runs",
  handler: (ctx) => open(ctx),
});
```

Use `ExtensionContext` for `open` so both command and shortcut handlers typecheck. If Task 0 chose the docked fallback, omit the second argument to `ctx.ui.custom`.

In `index.ts`, call `registerAgentDrawer(pi, runs);` after the registry creation.

- [ ] **Step 5: Run tests and typecheck**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS.

- [ ] **Step 6: Manual drawer check**

Run the slow delegation from Task 4, open `/agents` (and `ctrl+shift+a`) while it runs, and confirm: overlay opens, list selection/enter works, transcript streams text, in-flight tool row shows elapsed once, `↑` stops following, `f` resumes, `t` shows thinking, `k k` aborts, `esc` clears/backs/closes as specified, the tool row still repaints, and no-runs `/agents` reports no runs.

- [ ] **Step 7: Commit**

```bash
git add subagent/run-drawer.ts subagent/index.ts subagent/test/run-drawer.test.ts
git commit -m "feat(subagent): add live /agents drawer"
```

---

## Self-Review Notes

- Spec coverage: activity line (Tasks 2/4), drawer (Tasks 5/6), single-writer store/snapshots (Tasks 1/3), abort including pending (Tasks 1/3/6), no persistence (Task 3), fallback when no record (Task 4), caps and byte limits (Task 5), tests (Tasks 1/2/5/6), overlay pre-flight (Task 0).
- Type consistency: `RunActivity`, `UsageStats`, `ChildStatus`, `NewRun`, `TranscriptBlock`, `AgentDrawerOptions`, and registry method names are defined once and reused verbatim; `RunActivity` constructor accepts `now`; `AgentDrawer` implements `invalidate`; `registerAgentDrawer` uses `ExtensionContext`.
- Review Focus tests: each Review Focus line names the task/tests that pin it; parent-abort integration remains a manual check in Tasks 3/4 with registry-level automated tests.
- Deliberate omissions: exact frame styling/geometry, whether the run list uses `SelectList` or hand-rolled rows, and the final key chord remain with the builder, as the spec allows.
