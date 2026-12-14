# Live Subagent View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a live subagent activity line and an in-session `/agents` drawer that streams the selected child's transcript.

**Architecture:** A session-scoped `RunRegistry` receives the child's JSON event stream and keeps one `RunActivity` per child (drafts, finalized messages, usage, timings, abort controller). The existing tool renderers read activity suffixes from the registry; a new overlay component lists runs and renders a followed transcript from the same records. Nothing is persisted.

**Tech Stack:** TypeScript, pi 1.10 extension APIs, `@earendil-works/pi-tui` (`Container`, `Text`, `Markdown`, `ScrollView`), Node's built-in test runner via `tsx`.

**Spec:** `docs/superpowers/specs/2026-12-13-subagent-live-view-design.md`

## Global Constraints

- pi 1.10.0 APIs only; add no dependencies.
- New code lives in `subagent/run-activity.ts`, `subagent/run-format.ts`, `subagent/run-drawer.ts`; `subagent/index.ts` gains wiring only.
- Do not persist child sessions, call `ctx.switchSession`, or change the tool-result `details` schema; the model-facing result must stay byte-identical in shape.
- `RunActivity` is the single writer for messages and usage; `SingleResult` copies them.
- Constants: `TICK_MS = 250`, `QUIET_WARN_MS = 20_000`, `MAX_RETAINED_RUNS = 20`, transcript cap 500 blocks, 8 KB per text block, tool-result preview 8 lines / 1 KB, abort arm window 2000 ms.
- Command `/agents`; shortcut `ctrl+shift+a`; guard with `ctx.mode === "tui"` (not `ctx.hasUI`).
- Overlay: `{ anchor: "center", width: "90%", maxHeight: "85%" }`; `OverlayOptions` has no `height`.
- Timers start only when a run exists and are cleared by `session_shutdown`.
- Run commands from `subagent/`: `pnpm test`, `pnpm run typecheck`. pnpm may print a lockfile-policy WARN before scripts; tests still run.
- Never say "stalled"/"hung" in UI copy; the quiet warning says `quiet Ns`.
- Tests use `node:test` + `assert/strict`.

## Review Focus

1. A child emits a malformed or split JSON line → it is ignored, the run keeps going, nothing throws. Pinned by Task 1 `parseChildLine` tests.
2. A tool runs 30s without stdout events → the row says `quiet 22s` in warning color but the status stays `running`, and the counter resumes when events return. Pinned by Task 2 `formatActivity` tests.
3. Two subagent tool calls run concurrently → registry records never mix; `forTool` returns only that call's runs. Pinned by Task 1 registry tests.
4. Parent abort (Ctrl+C) while runs are live → every child aborts, statuses become `aborted`, and the ticker does not keep firing. Pinned by Task 1 abort/finish tests.
5. A child produces a very long transcript → the drawer renders the last 500 blocks with an "earlier output omitted" row and previews capped, while tool details stay complete. Pinned by Task 5 `capTranscriptBlocks` tests.

---

### Task 1: Activity store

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
  - `class RunActivity` with public fields `id, toolCallId, agent, task, step?, status, startedAt, lastEventAt, finishedAt?, eventCount, currentTool?: { toolCallId; toolName; args; startedAt }, draft: Map<number, { kind: "text" | "thinking"; text: string }>, messages: Message[], usage: UsageStats, stderrTail: string[], model?, stopReason?, errorMessage?, controller: AbortController` and methods `start(now?)`, `ingest(event)`, `addStderr(chunk)`, `elapsedMs(now?)`, `isQuiet(now?)`, `abort()`, `finish(status, errorMessage?, now?)`.
  - `function parseChildLine(line: string): JsonAgentSessionEvent | null`
  - `class RunRegistry` with `create(fields): RunActivity`, `get(id)`, `forTool(toolCallId): RunActivity[]`, `list()`, `active()`, `finish(id, status, errorMessage?)`, `attachInvalidator(id, fn)`, `addListener(fn): () => void`, `dispose()`.
  - `const TICK_MS = 250`, `QUIET_WARN_MS = 20_000`, `MAX_RETAINED_RUNS = 20`.

- [ ] **Step 1: Write the fixture helpers**

`subagent/test/run-fixtures.ts`:

```ts
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { RunActivity, type NewRun } from "../run-activity.ts";

export function makeActivity(overrides: Partial<NewRun> = {}, now = 0): RunActivity {
  return new RunActivity(
    { id: "tc:single", toolCallId: "tc", agent: "scout", task: "map the parser", ...overrides },
    now,
  );
}

const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };

export const assistantMessage = (content: unknown[], extra: Record<string, unknown> = {}) => ({
  role: "assistant", content, api: "openai-completions", provider: "test", model: "test/model",
  usage, stopReason: "stop", timestamp: 1, ...extra,
});

export const messageEnd = (message: unknown) =>
  ({ type: "message_end", message }) as unknown as JsonAgentSessionEvent;
export const textDelta = (delta: string, contentIndex = 0) =>
  ({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex, delta } }) as unknown as JsonAgentSessionEvent;
export const textEnd = (content: string, contentIndex = 0) =>
  ({ type: "message_update", usage, assistantMessageEvent: { type: "text_end", contentIndex, content } }) as unknown as JsonAgentSessionEvent;
export const thinkingDelta = (delta: string, contentIndex = 0) =>
  ({ type: "message_update", usage, assistantMessageEvent: { type: "thinking_delta", contentIndex, delta } }) as unknown as JsonAgentSessionEvent;
export const toolStart = (toolCallId: string, toolName: string, args: Record<string, unknown> = {}) =>
  ({ type: "tool_execution_start", toolCallId, toolName, args }) as unknown as JsonAgentSessionEvent;
export const toolUpdate = (toolCallId: string, toolName: string) =>
  ({ type: "tool_execution_update", toolCallId, toolName, args: {}, partialResult: {} }) as unknown as JsonAgentSessionEvent;
export const toolEnd = (toolCallId: string, toolName: string) =>
  ({ type: "tool_execution_end", toolCallId, toolName, result: {}, isError: false }) as unknown as JsonAgentSessionEvent;
```

- [ ] **Step 2: Write the failing tests**

`subagent/test/run-activity.test.ts` — at minimum these tests:

```ts
test("parseChildLine ignores malformed and non-event lines", () => {
  assert.equal(parseChildLine("not json"), null);
  assert.equal(parseChildLine(""), null);
  assert.equal(parseChildLine('{"no":"type"}'), null);
  assert.equal(parseChildLine('{"type":"message_end","message":{}}')?.type, "message_end");
});

test("text deltas assemble, text_end replaces, message_end clears the draft", () => {
  const run = makeActivity();
  run.ingest(textDelta("Hel", 0));
  run.ingest(textDelta("lo", 0));
  assert.equal(run.draft.get(0)?.text, "Hello");
  run.ingest(textEnd("Hello world", 0));
  assert.equal(run.draft.get(0)?.text, "Hello world");
  run.ingest(messageEnd(assistantMessage([{ type: "text", text: "Hello world" }])));
  assert.equal(run.draft.size, 0);
  assert.equal(run.messages.length, 1);
  assert.equal(run.eventCount, 4);
});

test("thinking is kept per contentIndex and never merged with text", () => {
  const run = makeActivity();
  run.ingest(textDelta("answer", 0));
  run.ingest(thinkingDelta("reason", 1));
  assert.equal(run.draft.get(0), { kind: "text", text: "answer" });
  assert.equal(run.draft.get(1), { kind: "thinking", text: "reason" });
});

test("tool execution sets and clears currentTool and touches lastEventAt", () => {
  const run = makeActivity({}, 0);
  run.ingest(toolStart("t1", "grep", { pattern: "x" }));
  assert.equal(run.currentTool?.toolName, "grep");
  run.lastEventAt = 1;
  run.ingest(toolUpdate("t1", "grep"));
  assert.ok(run.lastEventAt > 1);
  run.ingest(toolEnd("t1", "grep"));
  assert.equal(run.currentTool, undefined);
});

test("usage accumulates exactly once per assistant message", () => {
  const run = makeActivity();
  run.ingest(messageEnd(assistantMessage([{ type: "text", text: "a" }])));
  run.ingest(messageEnd(assistantMessage([{ type: "text", text: "b" }])));
  assert.equal(run.usage.turns, 2);
  assert.equal(run.usage.input, 200);
  assert.equal(run.usage.output, 20);
  assert.equal(run.usage.cost, 1);
  assert.equal(run.usage.contextTokens, 110);
  assert.equal(run.model, "test/model");
});

test("user and toolResult messages are appended without usage changes", () => {
  const run = makeActivity();
  run.ingest(messageEnd({ role: "user", content: [], timestamp: 1 }));
  run.ingest(messageEnd({ role: "toolResult", toolCallId: "t", toolName: "grep",
    content: [{ type: "text", text: "hit" }], isError: false, timestamp: 2 }));
  assert.deepEqual(run.messages.map((m) => m.role), ["user", "toolResult"]);
  assert.equal(run.usage.input, 0);
});

test("stderr tail keeps the last five non-empty lines", () => {
  const run = makeActivity();
  run.addStderr("a\nb\nc\nd\ne\nf\n");
  assert.deepEqual(run.stderrTail, ["b", "c", "d", "e", "f"]);
});

test("registry ticker invalidates live runs and stops after finish", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const runs = new RunRegistry();
  const run = runs.create({ id: "a", toolCallId: "tc", agent: "scout", task: "x" });
  let calls = 0;
  runs.attachInvalidator(run.id, () => calls++);
  t.mock.timers.tick(TICK_MS);
  assert.equal(calls, 1);
  runs.finish(run.id, "completed");
  t.mock.timers.tick(TICK_MS * 4);
  assert.equal(calls, 1);
  assert.equal(run.finishedAt !== undefined, true);
  runs.dispose();
});

test("registry keeps concurrent tool calls separate", () => {
  const runs = new RunRegistry();
  runs.create({ id: "tc1:single", toolCallId: "tc1", agent: "scout", task: "a" });
  runs.create({ id: "tc2:single", toolCallId: "tc2", agent: "scout", task: "b" });
  assert.deepEqual(runs.forTool("tc1").map((r) => r.id), ["tc1:single"]);
  assert.deepEqual(runs.forTool("tc2").map((r) => r.id), ["tc2:single"]);
  runs.dispose();
});

test("retention drops the oldest finished runs, never live ones", () => {
  const runs = new RunRegistry();
  for (let i = 0; i < 21; i++) {
    const run = runs.create({ id: `r${i}`, toolCallId: "tc", agent: "scout", task: "x" });
    if (i < 20) runs.finish(run.id, "completed");
  }
  assert.equal(runs.list().length, MAX_RETAINED_RUNS);
  assert.equal(runs.get("r0"), undefined);
  assert.ok(runs.get("r20"));
  runs.dispose();
});

test("pending runs start on demand and queued elapsed is zero", () => {
  const run = makeActivity({ status: "pending" });
  assert.equal(run.elapsedMs(5_000), 0);
  run.start(1_000);
  assert.equal(run.status, "running");
  assert.equal(run.elapsedMs(5_000), 4_000);
});

test("abort rejects the run's controller and finish records aborted", () => {
  const run = makeActivity();
  run.abort();
  assert.equal(run.controller.signal.aborted, true);
  run.finish("aborted", "Subagent was aborted", 1_000);
  assert.equal(run.status, "aborted");
  assert.equal(run.finishedAt, 1_000);
  assert.equal(run.isQuiet(99_999), false);
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd subagent && pnpm test`
Expected: FAIL — `run-activity.ts` does not exist.

- [ ] **Step 4: Implement `run-activity.ts`**

Key behavior:

- `parseChildLine`: trim, `JSON.parse`, return only objects with a string `type`; swallow errors.
- Constructor: copy `NewRun` fields; `status = fields.status ?? "running"`; `startedAt = lastEventAt = now`; `usage` zeroed; `stderrTail = []`; `eventCount = 0`; `controller = new AbortController()`.
- `start(now)`: if status is not `"running"`, set status, `startedAt = lastEventAt = now`.
- `ingest` always sets `lastEventAt = Date.now()` and increments `eventCount`, then:
  - `message_update`: apply `event.assistantMessageEvent` by `contentIndex`: `text_start`/`thinking_start` set an empty draft; `text_delta`/`thinking_delta` append; `text_end`/`thinking_end` replace with `content`; `toolcall_*` and `start`/`done`/`error` are no-ops.
  - `tool_execution_start`: `currentTool = { toolCallId, toolName, args, startedAt: Date.now() }`.
  - `tool_execution_update`: no-op.
  - `tool_execution_end`: clear `currentTool` when `toolCallId` matches.
  - `message_end`: for assistant, delete all draft entries, push the message, then `turns++`, add usage fields, `contextTokens = usage.totalTokens`, `cost += usage.cost.total`, set `model/stopReason/errorMessage`; for `user`/`toolResult`, push the message.
  - Everything else ignored.
- `addStderr`: split on `\n`, drop empties, keep the last 5.
- `elapsedMs(now = Date.now())`: `(finishedAt ?? now) - startedAt`, but `0` for `pending`.
- `isQuiet(now)`: status `"running"` and `now - lastEventAt >= QUIET_WARN_MS`.
- `abort()`: `controller.abort()`.
- `finish(status, errorMessage, now = Date.now())`: only when current status is not final; set `status`, `finishedAt = now`, `currentTool = undefined`, `errorMessage ??= errorMessage`.
- `RunRegistry`:
  - `create`: add to a `Map`, start the ticker when the map has a live run, notify listeners, enforce retention, return.
  - Ticker: one `setInterval(TICK_MS)`; each tick calls every attached invalidator and every listener. `stopTicker` when `list().every(r => r.status === "completed" || r.status === "failed" || r.status === "aborted")`.
  - `finish`: look up, call `activity.finish`, clear its invalidator, notify, stop ticker if nothing live.
  - `attachInvalidator`: store one callback per run id.
  - `addListener`: returns an unsubscribe function.
  - `list()`: insertion order; `forTool()` filters and sorts by `step ?? 0`.
  - Retention: while `size > MAX_RETAINED_RUNS`, remove the oldest entry that is not live; never remove live entries.
  - `dispose()`: clear interval, clear maps/listeners.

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
- Modify: `subagent/index.ts` (remove the moved helpers)
- Test: `subagent/test/run-format.test.ts`

**Interfaces:**
- Consumes: `RunActivity` from `./run-activity.ts`; `formatReadLineRange` from `@earendil-works/pi-coding-agent`.
- Produces:
  - `formatTokens(count: number): string`
  - `formatUsageStats(usage: { input; output; cacheRead; cacheWrite; cost; contextTokens?; turns? }, model?: string): string`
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
    formatUsageStats({ input: 6100, output: 84, cacheRead: 256, cacheWrite: 0, cost: 0.00096,
      contextTokens: 6200, turns: 1 }, "opencode-go/deepseek-v4.1-flash"),
    "1 turn ↑6.1k ↓84 R256 $0.0010 ctx:6.2k opencode-go/deepseek-v4.1-flash",
  );
});

test("formatToolCall summarizes the built-in tools", () => {
  const fg = (_c: string, t: string) => t;
  assert.equal(formatToolCall("grep", { pattern: "x", path: "src" }, fg), "grep /x/ in src");
  assert.equal(formatToolCall("read", { file_path: "/tmp/x.ts", offset: 10, limit: 20 }, fg), "read /tmp/x.ts:10-29");
  assert.equal(formatToolCall("bash", { command: "ls -la" }, fg), "$ ls -la");
});

test("formatActivity: starting, tool, writing, thinking, waiting", () => {
  const fg = (_c: string, t: string) => t;
  const run = makeActivity({}, 1000);
  assert.equal(formatActivity(run, 1000, fg), "0.0s · starting");
  run.ingest(toolStart("t", "grep", { pattern: "foo", path: "src" }));
  run.currentTool!.startedAt = 10_000;
  assert.equal(formatActivity(run, 12_000, fg), "11s · running grep /foo/ in src · 2.0s");
  const writing = makeActivity({}, 0);
  writing.ingest(textDelta("abc"));
  assert.equal(formatActivity(writing, 4_200, fg), "4.2s · writing…");
  const thinking = makeActivity({}, 0);
  thinking.ingest(thinkingDelta("hmm"));
  assert.equal(formatActivity(thinking, 4_200, fg), "4.2s · thinking…");
  const waiting = makeActivity({}, 0);
  waiting.ingest(messageEnd({ role: "user", content: [], timestamp: 1 }));
  assert.equal(formatActivity(waiting, 4_200, fg), "4.2s · waiting for model…");
});

test("formatActivity: quiet starts at 20s and is warning-colored", () => {
  const fg = (c: string, t: string) => `<${c}>${t}</>`;
  const run = makeActivity({}, 0);
  run.lastEventAt = 0;
  assert.equal(formatActivity(run, 19_999, fg), "19s · starting");
  assert.equal(formatActivity(run, 20_000, fg), "20s · starting<warning> · quiet 20s</>");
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

Cut `formatTokens`, `formatUsageStats`, and `formatToolCall` from `subagent/index.ts` into `subagent/run-format.ts` unchanged; export them and import them in `index.ts`. Keep `formatReadLineRange` usage for `read`.

- [ ] **Step 4: Add `formatDuration` and `formatActivity`**

`formatDuration`:
- `< 10_000`: `${(ms / 1000).toFixed(1)}s`
- `< 60_000`: `${Math.floor(ms / 1000)}s`
- otherwise `${Math.floor(ms / 60_000)}m ${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}s`

`formatActivity(run, now, fg)`:
- pending → `"queued"`
- final status → `formatDuration(run.elapsedMs(now))`
- running: `state` is `"starting"` when `eventCount === 0`; otherwise `"running " + formatToolCall(...) + " · " + formatDuration(now - currentTool.startedAt)` when `currentTool`; otherwise `"writing…"` if any draft is text; otherwise `"thinking…"` if any draft is thinking; otherwise `"waiting for model…"`.
- Return `duration + " · " + state`; when `run.isQuiet(now)`, append `fg("warning", " · quiet " + formatDuration(now - run.lastEventAt))`.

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
- Test: existing `subagent/test/*.test.ts` (no new unit test; this is wiring)

**Interfaces:**
- Consumes: `RunActivity`, `RunRegistry`, `parseChildLine` from Task 1; `formatActivity` from Task 2.
- Produces: `SingleResult` unchanged externally; every child run has a registry record with the final status, error, messages, usage, and stderr tail.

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

- [ ] **Step 3: Create records and pass them to `runSingleAgent`**

- Chain, inside the loop: `const activity = runs.create({ id: `${toolCallId}:chain:${i + 1}`, toolCallId, agent: step.agent, task: taskWithContext, step: i + 1 });`
- Parallel, before `mapWithConcurrencyLimit`: create all records with `status: "pending"` and ids `${toolCallId}:parallel:${i}`; inside the worker pass `parallelRuns[index]`.
- Single: `${toolCallId}:single`.
- New signature: `runSingleAgent(runs, dispatchDefaults, resolvedAgent, activity, task, step, signal, onUpdate, makeDetails)`; read `agentName` from `activity.agent`.

- [ ] **Step 4: Make `RunActivity` the single writer**

- After the unknown-agent check, set `currentResult.messages = activity.messages` and `currentResult.usage = activity.usage` (shared references).
- Delete all message pushing and usage accumulation from `runSingleAgent`.
- In `processLine`: `const event = parseChildLine(line); if (!event) return; activity.ingest(event);` then for `message_end` only: copy `currentResult.model = activity.model`, `currentResult.stopReason = activity.stopReason`, `currentResult.errorMessage = activity.errorMessage`, and `emitUpdate()`.
- Call `activity.start()` right before spawning (after the aborted check).
- In the stderr listener: `activity.addStderr(data.toString())` in addition to the existing `currentResult.stderr`.
- Ensure `runs.finish(activity.id, status, errorMessage)` runs on every exit: unknown agent, aborted-before-start, normal completion, spawn failure, and a thrown prompt-write error (`try/finally`; if `currentResult.status` is still `"running"` in `finally`, finish as `"failed"` with the thrown error message).

- [ ] **Step 5: Add per-run abort**

- `activity.controller` is created by `RunActivity`.
- In `runSingleAgent`: `const combined = signal ? AbortSignal.any([signal, activity.controller.signal]) : activity.controller.signal;`
- Replace every use of the old `signal` inside the function with `combined` (pre-start check, abort listener). Keep the existing SIGTERM → 5 s SIGKILL behavior.

- [ ] **Step 6: Run tests and typecheck**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS, no double-counted usage.

- [ ] **Step 7: Manual delegation smoke test**

Run in a temp directory (needs a configured provider):

```bash
tmp=$(mktemp -d) && cd "$tmp" && pi -ne --mode json -p --no-session \
  --extension /home/brian/projects/pi/subagent \
  "Use the subagent tool once in single mode with agent reviewer and task 'Reply with exactly OK'. Then report the output."
```

Expected: exit 0; the tool result text contains `OK`; `details.results[0].status` is `"completed"`; `usage.turns` is `1`; no extension errors.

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

- [ ] **Step 1: Register invalidators**

At the top of `renderResult`, before branching:

```ts
for (const run of runs.forTool(context.toolCallId)) runs.attachInvalidator(run.id, context.invalidate);
```

The renderer already receives `context` (currently `_context`); rename it.

- [ ] **Step 2: Add suffixes**

Helper inside `renderResult`:

```ts
const activityOf = (id: string) => runs.get(id);
const suffix = (run: RunActivity | undefined) =>
  run ? ` · ${formatActivity(run, Date.now(), theme.fg.bind(theme))}` : "";
```

- Single: append `suffix(runs.get(`${context.toolCallId}:single`))` to both collapsed and expanded headers.
- Chain: append `suffix(runs.get(`${context.toolCallId}:chain:${r.step}`))` after each step's status icon, in collapsed and expanded views.
- Parallel: use `details.results.entries()` so the index is available; append `suffix(runs.get(`${context.toolCallId}:parallel:${i}`))` after the icon.

- [ ] **Step 3: Replace dead placeholders while live**

- Single collapsed: when the run is live and `displayItems.length === 0`, do not add `(no output)` (the header suffix carries the activity). Keep `(no output)` when there is no live record.
- Parallel/chain collapsed: when a live record exists and `displayItems.length === 0`, omit `(running...)`/`(pending...)`; keep those placeholders only when no live record exists (resumed sessions).

- [ ] **Step 4: Run tests and typecheck**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS.

- [ ] **Step 5: Manual rendering check**

Run the smoke delegation from Task 3 with a task that takes longer (for example `agent: scout`, task: "run `sleep 30` in bash, then report done"). While it runs, confirm:
- the row shows `⏳ scout (bundled) [running] · Ns · running bash $ sleep 30 · Ns`;
- after 20s without events it adds ` · quiet Ns` in warning color;
- after completion it shows `✓ scout (bundled) · Ns`;
- `Ctrl+O` still shows Task/Output as before.

- [ ] **Step 6: Commit**

```bash
git add subagent/index.ts
git commit -m "feat(subagent): show live elapsed and quiet time in tool rows"
```

---

### Task 5: `/agents` drawer

**Files:**
- Create: `subagent/run-drawer.ts`
- Modify: `subagent/index.ts` (one registration call)
- Test: `subagent/test/run-drawer.test.ts`

**Interfaces:**
- Consumes: `RunRegistry`, `RunActivity`, `formatToolCall`, `formatDuration`, `formatActivity`, pi-tui components, `Theme`/`getMarkdownTheme` from pi-coding-agent.
- Produces:
  - `type TranscriptBlock = { kind: "task"; text: string } | { kind: "text"; text: string; streaming: boolean } | { kind: "thinking"; text: string } | { kind: "toolCall"; toolCallId: string; toolName: string; args: Record<string, unknown> } | { kind: "toolResult"; toolCallId: string; toolName: string; text: string; isError: boolean } | { kind: "notice"; text: string }`
  - `filterRuns(runs: RunActivity[], filter?: string): RunActivity[]`
  - `buildTranscriptBlocks(run: RunActivity, showThinking: boolean): TranscriptBlock[]`
  - `capTranscriptBlocks(blocks: TranscriptBlock[]): TranscriptBlock[]`
  - `class AgentDrawer implements Component` (constructor options: `runs, theme, keybindings, requestRender, done, filter?, initialRunId?`; methods `handleInput`, `render`, `close()`).
  - `registerAgentDrawer(pi: ExtensionAPI, runs: RunRegistry): void`

- [ ] **Step 1: Write the failing tests**

`subagent/test/run-drawer.test.ts` — at minimum:

```ts
test("filterRuns orders live first, finished newest-first, and matches agent or id", () => {
  const runs = new RunRegistry();
  const old = runs.create({ id: "tc:d:0", toolCallId: "tc", agent: "scout", task: "a", status: "pending" });
  old.start(0); runs.finish("tc:d:0", "completed", undefined);
  const recent = runs.create({ id: "tc:d:1", toolCallId: "tc", agent: "worker", task: "b", status: "pending" });
  const live = runs.create({ id: "tc:d:2", toolCallId: "tc", agent: "reviewer", task: "c" });
  const ordered = filterRuns(runs.list());
  assert.deepEqual(ordered.map((r) => r.agent), ["reviewer", "worker", "scout"]);
  assert.deepEqual(filterRuns(runs.list(), "WORK").map((r) => r.agent), ["worker"]);
  assert.deepEqual(filterRuns(runs.list(), "d:1").map((r) => r.agent), ["worker"]);
  runs.dispose();
});

test("buildTranscriptBlocks keeps message order and hides thinking by default", () => {
  const run = makeActivity();
  run.ingest(messageEnd(assistantMessage([
    { type: "thinking", thinking: "secret" },
    { type: "text", text: "hello" },
    { type: "toolCall", id: "t1", name: "grep", arguments: { pattern: "x", path: "src" } },
  ])));
  run.ingest(messageEnd({ role: "toolResult", toolCallId: "t1", toolName: "grep",
    content: [{ type: "text", text: "src/a.ts:1:x" }], isError: false, timestamp: 3 }));
  run.ingest(textDelta("partial"));
  const blocks = buildTranscriptBlocks(run, false);
  assert.deepEqual(blocks.map((b) => b.kind), ["task", "text", "toolCall", "toolResult", "text"]);
  assert.equal((blocks.at(-1) as { streaming: boolean }).streaming, true);
  assert.ok(!blocks.some((b) => b.kind === "thinking"));
  assert.ok(buildTranscriptBlocks(run, true).some((b) => b.kind === "thinking"));
});

test("tool result preview is capped at 8 lines and 1 KB", () => {
  const run = makeActivity();
  run.ingest(messageEnd({ role: "toolResult", toolCallId: "t", toolName: "bash",
    content: [{ type: "text", text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") }],
    isError: true, timestamp: 1 }));
  const block = buildTranscriptBlocks(run, false).find((b) => b.kind === "toolResult") as { text: string; isError: boolean };
  assert.equal(block.text.split("\n").length, 8);
  assert.equal(block.isError, true);
});

test("capTranscriptBlocks keeps the last 500 blocks and flags the cut", () => {
  const blocks = Array.from({ length: 600 }, (_, i) => ({ kind: "notice" as const, text: `n${i}` }));
  const capped = capTranscriptBlocks(blocks);
  assert.equal(capped.length, 501);
  assert.equal(capped[0].kind, "notice");
  assert.match(capped[0].text, /earlier output omitted/);
  assert.equal(capped.at(-1)?.text, "n599");
});

test("double k aborts, esc clears the arm", () => {
  const runs = new RunRegistry();
  const run = runs.create({ id: "tc:single", toolCallId: "tc", agent: "scout", task: "x" });
  let aborted = 0;
  run.controller.signal.addEventListener("abort", () => aborted++);
  const drawer = new AgentDrawer({ runs, theme: fakeTheme, keybindings: fakeKeybindings,
    requestRender() {}, done() {}, initialRunId: run.id });
  drawer.handleInput("k");
  assert.equal(aborted, 0);
  drawer.handleInput("k");
  assert.equal(aborted, 1);
  drawer.close();

  const run2 = runs.create({ id: "tc2:single", toolCallId: "tc2", agent: "scout", task: "y" });
  const drawer2 = new AgentDrawer({ runs, theme: fakeTheme, keybindings: fakeKeybindings,
    requestRender() {}, done() {}, initialRunId: run2.id });
  drawer2.handleInput("k"); drawer2.handleInput("escape"); drawer2.handleInput("k");
  assert.equal(run2.controller.signal.aborted, false);
  drawer2.close();
  runs.dispose();
});
```

Add local helpers: `fakeTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as Theme`; `fakeKeybindings = { matches: () => false } as unknown as KeybindingsManager`; create runs through a real `RunRegistry` (no `registryWith` helper).

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd subagent && pnpm test`
Expected: FAIL — `run-drawer.ts` does not exist.

- [ ] **Step 3: Implement the pure helpers**

- `filterRuns`: case-insensitive match on `agent` or `id`; sort live (pending/running) first by `startedAt` descending, then finished by `finishedAt ?? startedAt` descending.
- `buildTranscriptBlocks`: `task` first; then each message in order:
  - assistant text → `text` block (`streaming: false`); thinking → only when `showThinking`; tool calls → `toolCall` blocks with `toolCallId: part.id`.
  - toolResult → one block with text content joined; apply the 8-line/1 KB preview cap and keep `isError`.
  - draft entries (sorted by contentIndex) → `text` with `streaming: true` or `thinking` blocks when `showThinking`.
  - failed/aborted run with `errorMessage` → append `notice` `Error: …`; append `notice` `stderr: …` when `stderrTail` is non-empty.
- `capTranscriptBlocks`: if more than 500, keep the last 500 and prepend one `notice` `⚠ earlier output omitted`; truncate any text block above 8000 chars with `\n… (truncated)`.
- Tool-result preview: take the first 8 lines; when more lines were cut, replace the eighth line with `<its text> …` so the block stays 8 lines. Slice to 1 KB and append ` …` when bytes were cut.

- [ ] **Step 4: Implement `AgentDrawer`**

- Constructor stores options; if `initialRunId` is set and exists, or `filter` yields exactly one run, start in transcript mode on that run; otherwise list mode with `selectedIndex = 0`. `close()` unsubscribes the registry listener and calls `done()`.
- Subscribe to `runs.addListener(() => this.requestRender())`; unsubscribe when closing (`done()` wrapper).
- `visibleRuns()` uses `filterRuns(runs.list(), this.filter)`.
- List render: one row per run, `icon agent duration task-preview`; icon `⏳` live, `✓` completed, `✗` failed/aborted; selected row uses `theme.fg("accent", …)`; append `quiet Ns` from `formatActivity`; footer `↑↓ select · enter open · esc close`.
- Transcript render: header (`agent · status · activity · usage · model`), body blocks, footer `↑↓ scroll · f follow · t thinking · k abort · esc back/close`.
  - Body composition: a `ScrollView` with `follow: "end"` and `scrollbar: "auto"`; rebuild its child (a `Container`) from `buildTranscriptBlocks` + `capTranscriptBlocks` on every render; finalized text uses `Markdown(getMarkdownTheme())`, streaming text uses `Text` with `▍`, thinking uses dim `Text` with `✎ `, tool calls use `formatToolCall`, tool results use dim/error `Text`, notices use warning/error `Text`.
  - Frame the view with `┌─ agents ─…┐` / `│ … │` / `└…┘`; use `truncateToWidth` from pi-tui for fixed lines.
- `handleInput`:
  - list: `tui.select.up/down` via injected keybindings, `enter` opens, `esc` closes.
  - transcript: up/down scroll one line; page up/down scroll `scroll.viewportHeight || 10`; `f` `scrollToEnd`; `t` toggles thinking; `k` arms for 2000 ms then aborts on the second press; `esc` returns to the list when opened from it, otherwise closes.
  - `k` target: selected run in list mode; open run in transcript mode. Only abort live runs.

- [ ] **Step 5: Register the command and shortcut**

In `run-drawer.ts`:

```ts
export function registerAgentDrawer(pi: ExtensionAPI, runs: RunRegistry): void {
  const open = async (ctx: ExtensionCommandContext, filter?: string) => {
    if (ctx.mode !== "tui") { ctx.ui.notify("subagents: TUI only", "info"); return; }
    await ctx.ui.custom<void>((tui, theme, keybindings, done) => new AgentDrawer({
      runs, theme, keybindings, done: () => done(undefined), filter,
      requestRender: () => tui.requestRender(),
    }), { overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" } });
  };
  pi.registerCommand("agents", {
    description: "Inspect running and recent subagent sessions",
    handler: (args, ctx) => open(ctx, args.trim() || undefined),
  });
  pi.registerShortcut("ctrl+shift+a", {
    description: "Inspect subagent runs",
    handler: (ctx) => open(ctx),
  });
}
```

In `index.ts`, call `registerAgentDrawer(pi, runs);` after the registry creation.

- [ ] **Step 6: Run tests and typecheck**

Run: `cd subagent && pnpm test && pnpm run typecheck`
Expected: PASS.

- [ ] **Step 7: Day-1 overlay spike**

Run the extension with a live run (slow task from Task 4), press `ctrl+shift+a` (or `/agents`) while the row is repainting at 250 ms. Confirm: overlay opens, the run is listed, `enter` streams text, `↑` stops following, `f` resumes, `t` shows thinking, `esc` closes, and the tool row still repaints. If overlay and row fight over rendering/input, switch the mount to the non-overlay form (`ctx.ui.custom(factory)` with no options) and note the change in the code comment; behavior otherwise stays.

- [ ] **Step 8: Commit**

```bash
git add subagent/run-drawer.ts subagent/index.ts subagent/test/run-drawer.test.ts
git commit -m "feat(subagent): add live /agents drawer"
```

---

## Self-Review Notes

- Spec coverage: activity line (Tasks 2/4), drawer (Task 5), single-writer store (Tasks 1/3), abort (Tasks 1/3/5), no persistence (Task 3), fallback when no record (Task 4), caps (Task 5), tests (Tasks 1/2/5).
- Type consistency: `RunActivity`, `UsageStats`, `ChildStatus`, `NewRun`, `TranscriptBlock`, and the registry method names are defined once in Tasks 1/5 and reused verbatim.
- Deliberate omissions: the exact `AgentDrawer` body, frame geometry, and overlay-vs-docked choice stay with the builder, as the spec allows.
