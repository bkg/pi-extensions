# Live Subagent View — Design

Date: 2026-12-13
Status: Proposed
Location: `subagent/`

## Intent

Today a subagent tool row tells you almost nothing about what the child is doing.
It repaints only when a whole message ends, so a long generation, a slow tool, or
a hung child all look the same. There is no clock, no "last event", and no way to
see the content the collapsed view omits (tool results, thinking, intermediate
text). Once the row scrolls away there is nothing to reopen.

This design adds two things:

1. **Live activity (A):** every running agent reports elapsed time, the current
   action, and how long it has been quiet, so "working" and "stalled" are
   distinguishable at a glance.
2. **Live drawer (B):** `/agents` opens an in-session drawer that lists active and
   recent runs and streams the selected child's transcript, so you can follow
   along without leaving the dispatching conversation.

Both read from one in-memory event store. Nothing is written to disk, and the
child session is never switched into the main TUI.

## Goals

- Show real activity for every running child: elapsed, current tool or stream,
  and a "quiet for Ns" warning after 20s without a child event.
- Let the user drill into any active or recent run from the TUI and follow its
  transcript live: assistant text as it streams, tool calls with arguments,
  tool-result previews, and failures.
- Let the user abort one child from the drawer without affecting its siblings.
- Keep the model-facing tool result and the persisted tool details schema
  unchanged.
- Keep the existing collapsed/expanded tool rendering as the fallback when no
  live record exists (for example, after resuming a session).
- Put new code in focused modules; `index.ts` gains wiring, not the feature.

## Non-goals

- Persisting child sessions or reading them back after a restart.
- Switching the main TUI into a child session (`ctx.switchSession`) or forking
  one. Live follow-along is enough for v1.
- Resuming or continuing a finished child.
- Rendering diffs, images, or tool-specific rich output in the drawer; text
  previews only.
- Mouse-driven interaction beyond what `ScrollView` provides.
- Changing spawn arguments, model/thinking selection, or bundled agents.

## Anti-goals

- No new file writes, no session files, no background timers started from the
  extension factory.
- No UI work in the model-facing result path: streaming events must not trigger
  `onUpdate` per token.
- No unbounded transcript growth in the drawer.
- No hidden failure of the dispatching tool because the drawer had a rendering
  problem.

## Constraints

- pi 1.10 extension APIs: `ctx.ui.custom(..., { overlay: true })`,
  `pi.registerCommand`, `pi.registerShortcut`, `ctx.ui.notify`.
- Child stdout is JSONL; `message_update` records are delta-only. Per
  `docs/json.md`, buffer deltas, replace reconstructed data with `text_end` /
  `thinking_end` / `toolcall_end`, and replace the whole message with
  `message_end.message`.
- `RunActivity` is the single writer for a live record's messages and usage;
  `SingleResult` is populated from it at finish and remains authoritative for
  the tool result and persisted details.
- Timers only run while at least one child is running, and are cleared on
  `session_shutdown`.
- Node ≥ 20 for `AbortSignal.any` (pi's supported range).

## Current state

- `runSingleAgent` parses each stdout line and currently keeps only `message_end`
  for `user`/`assistant`/`toolResult` roles; all `message_update` and
  `tool_execution_*` events are discarded.
- `getDisplayItems` exposes only assistant text and tool-call names. Tool
  results and thinking never reach the renderer.
- The renderer's collapsed view shows the last 10 (single) or 5
  (chain/parallel) items and repaints only when `onUpdate` fires at
  `message_end`.
- A running single agent with no finished message shows `(no output)`.
- Children are spawned with `--no-session`, so there is no transcript on disk.

## Approaches considered

- **A — activity line only.** Stream events into the existing rows and show
  elapsed + current action + quiet time. Small, fixes stall detection, no
  drill-down.
- **B — live drawer.** In-memory registry + `/agents` overlay with a run list and
  a streamed transcript. Keeps the dispatcher in place; no persistence.
- **C — persisted child sessions.** Give children real session files, then view
  them with `parseSessionEntries`/`buildContextEntries`, or `switchSession` into
  a finished child. Full fidelity and post-run inspection, but more I/O,
  cleanup, and a disruptive session switch mid-run.

**Chosen: A + B.** A alone does not meet the drill-down request; C is a larger
change whose main benefit (post-run resume/fork) is explicitly out of scope
now. The event store is shaped so C can be added later without rework: it already
receives the complete event stream and keeps final messages.

## Design

### Module layout

```
subagent/
  index.ts              # tool wiring, mode orchestration, existing renderers
  run-format.ts         # formatTokens/formatUsageStats/formatToolCall/formatDuration/formatActivity
  run-activity.ts       # child-event parsing, RunActivity, RunRegistry, limits
  run-drawer.ts         # /agents command, shortcut, list and transcript components
  test/run-activity.test.ts
  test/run-format.test.ts
  test/run-drawer.test.ts
```

`formatTokens`, `formatUsageStats`, and `formatToolCall` move out of `index.ts`
into `run-format.ts` because the drawer reuses them. Everything else that exists
today stays where it is; the new modules hold the new feature.

### Live run model (`run-activity.ts`)

```ts
type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

interface LiveRun {
  id: string;                 // `${toolCallId}:${index}`
  toolCallId: string;
  agent: string;
  task: string;
  step?: number;              // chain steps
  status: ChildStatus;
  startedAt: number;
  lastEventAt: number;
  finishedAt?: number;
  currentTool?: { toolName: string; args: Record<string, unknown>; startedAt: number };
  draft: Map<number, { kind: "text" | "thinking"; text: string }>;
  messages: Message[];        // same array the tool result uses
  usage: UsageStats;
  model?: string;
  errorMessage?: string;
  stderrTail: string[];       // last 5 lines, bounded
  abort: () => void;
}
```

`RunActivity.ingest(event)` updates the record:

- Every event sets `lastEventAt = Date.now()`.
- `message_update` applies `assistantMessageEvent` by `contentIndex`:
  - `text_start` / `thinking_start`: create a draft block.
  - `*_delta`: append.
  - `*_end`: replace the block with authoritative `content`.
  - `toolcall_start`: remember the tool name for a "calling" state.
  - `toolcall_end`: keep the call for display; runtime starts follow.
  - `done` / `error`: no-op; `message_end` follows.
- `tool_execution_start`: set `currentTool`; `tool_execution_update`: touch
  `lastEventAt`; `tool_execution_end`: clear `currentTool`.
- `message_end`: clear draft entries, push the message into `messages`, update
  usage/model/stop reason/error in the record, and append stderr to the bounded
  tail. This is the only path that writes messages and usage; `runSingleAgent`
  copies the fields into `SingleResult` at finish instead of counting again.
- Unknown or malformed events are ignored.

`RunRegistry` owns the session's runs:

- `create(fields)`, `get(id)`, `list()`, `active()`, `finish(id)`.
- Listeners for UI repaint; per-run `invalidate` callbacks for tool rows.
- One `setInterval` at `TICK_MS = 250` starts when the first run becomes active
  and stops when none are running. Each tick calls the registered invalidators
  and listeners, then the drawer repaints at most 4×/s. Streaming content is
  updated in memory per event, but painted on the tick — no per-token work in
  the UI path.
- `dispose()` clears the interval; called from `session_shutdown`.

Retention: keep the 20 most recent runs; active runs are never dropped. Completed
records keep references to final messages, not copies.

### Inline activity (A)

`formatActivity(run, now)` produces a short suffix:

- no event yet: `starting · 3s`
- current tool: `grep /message_update/ in src · 2s`
- draft text/thinking: `writing…` / `thinking…`
- otherwise: `waiting for model…`
- while running, when `now - lastEventAt >= QUIET_WARN_MS` (20s), append
  ` · quiet 21s` in `warning` color. This is a display hint, not a failure.

Placement:

- Single header: `⏳ reviewer (bundled) [running] · 12s · grep /foo/ in src`.
  Completed: `✓ reviewer (bundled) · 4.2s`.
- Chain step line: `─── Step 1: scout ✓ · 4.2s`; the running step carries the
  activity suffix.
- Parallel per-agent line: `─── scout ⏳ · 12s · running grep …`.
- Pending parallel tasks show `· queued`; chain steps get a live record when
  they start, so only parallel runs can be queued. A running agent with no
  finished content shows the activity line instead of `(no output)`.

`renderResult` registers `context.invalidate` with the registry for its
`toolCallId` run ids on every render, so the 250 ms tick keeps the elapsed and
quiet counters live even when no child event arrives. When no live record exists
(session resumed), the renderer keeps today's output.

### Drawer (B)

Entry points:

- `/agents [filter]` — opens the drawer. With one matching run, open its
  transcript directly; otherwise open the run list. `filter` matches agent name
  or run id substring.
- `ctrl+shift+a` — same as `/agents` with no filter.
- Guard on `ctx.mode === "tui"`; otherwise `ctx.ui.notify("subagents: TUI only")`.
  (`ctx.hasUI` is also true in RPC mode, where `ctx.ui.custom()` returns
  undefined.) The command handler must not call `ctx.waitForIdle()`: it is
  read-only and may open while a run is active.

Mount: `ctx.ui.custom((tui, theme, keybindings, done) => new AgentDrawer(...), { overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" } })`.
`OverlayOptions` has no `height`; `maxHeight` is the height bound.
If overlay rendering or scrolling is unreliable in practice, fall back to the
non-overlay mount (temporarily replacing the editor). The drawer refuses to block
the parent: all data comes from memory, no awaits on the run.

List view (active first, then finished newest-first):

```
⠋ scout   12s  quiet 1s   find how the event parser works
✓ reviewer 4s              check the abort path
✗ worker   failed (exit 1) implement the drawer
```

`↑`/`↓` move, `enter` opens, `esc` closes.

Transcript view:

```
scout · running · 12s · 3 tools · ↑6.1k ↓84 · model · quiet 4s
─────────────────────────────────────────────────────────────
Task: find how the event parser works

✎ thinking…

→ read src/run-activity.ts:1-120
  ↳ import { parseChildEvent } from "./run-activity.ts";
→ grep /message_update/ in src
  ↳ src/run-activity.ts:88: case "message_update":
The parser currently only feeds message_end, so a long
stream produces no visible activity▍
─────────────────────────────────────────────────────────────
↑↓ scroll · f follow · t thinking · k abort · esc close
```

Rendering:

- Body in a `ScrollView` with `follow: "end"`, auto scrollbar, wrapped `Text`
  blocks; finalized assistant text uses `Markdown` with `getMarkdownTheme()`,
  streaming text uses `Text` with a `▍` cursor.
- Thinking hidden by default, one `✎ thinking…` row per block; `t` toggles the
  full text in `dim`.
- Tool call rows reuse `formatToolCall`; tool result rows show the first 8 lines
  of text content, indented and muted; errors red; non-text blocks show
  `[image]`/`[content]`.
- The in-flight tool is shown once, with elapsed; it is replaced by its result
  when `message_end` arrives.
- Header carries status, duration, tool count, usage, model, and the quiet
  warning; failures add the error message and the last 5 stderr lines.
- Keys use the injected `keybindings` manager for `tui.select.up/down`,
  `tui.select.pageUp/pageDown`, and `tui.select.confirm/cancel`; literal `f`,
  `t`, `k` are documented in the footer.

Caps: render at most the last 500 transcript blocks and 8 KB of any one text
block, with a `⚠ earlier output omitted` row. Tool-result previews are 8 lines /
1 KB. The full content remains available in the tool result details, which the
model and `Ctrl+O` keep.

Abort: `k` arms for 2s (`press k again to abort`); a second `k` aborts that run.
Esc clears the arm. Aborting sets the child to `aborted` via the existing process
kill path; siblings and the parent continue.

### Abort plumbing in `runSingleAgent`

Create one `AbortController` per run and combine it with the tool's `signal`:

```ts
const own = new AbortController();
const combined = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
```

Use `combined` for the pre-start check and the process listeners; expose
`own.abort` as `LiveRun.abort`. The existing SIGTERM → 5s SIGKILL path and
`status: "aborted"` handling stay unchanged.

### Lifecycle

- The registry lives in the extension factory closure, so it is per session.
- `session_shutdown` calls `registry.dispose()`; UI is torn down by pi.
- On resume (no live records), renderers fall back to today's behavior and
  `/agents` reports no runs.
- Timers start lazily on the first active run; no factory-time resources.

### What changes in `index.ts`

- Import `RunRegistry`/`LiveRun`/`ChildStatus`/`UsageStats` from
  `run-activity.ts` and the format helpers from `run-format.ts`.
- Create the registry in the factory; pass it to mode orchestration.
- Create a `LiveRun` per chain step / parallel task / single call; register its
  abort controller; call `registry.finish(id)` in `runSingleAgent`'s `finally`.
- Feed every parsed JSON event to `activity.ingest`; remove the duplicate
  message/usage bookkeeping and copy the fields into `SingleResult` at finish;
  keep `onUpdate` on `message_end` only.
- Feed the child's stderr listener into the record's bounded `stderrTail`.
- Add the activity suffix to the three header sites (single, chain step,
  parallel task) and register invalidators in `renderResult`.
- Register the command and shortcut through `run-drawer.ts` (`registerAgentDrawer(pi, registry)`).
- No details schema change.

## Edge cases

- Malformed or split JSON lines: existing chunk buffering stays; unparseable
  lines are ignored.
- Unknown agent / spawn failure: the record finishes immediately as failed; the
  drawer shows the error and no quiet warning.
- Parallel and chain runs share the parent `toolCallId`; ids are suffixed with
  `:single`, `:chain:<n>`, `:parallel:<n>`.
- Two subagent calls running concurrently (parallel tool execution): separate
  `toolCallId`s; the drawer lists all.
- Parent abort (Ctrl+C): `AbortSignal.any` kills every child; statuses become
  `aborted`.
- Non-TUI (`-p`, JSON, RPC): no overlay; `/agents` notifies.
- Very long outputs: render caps apply; the tool details stay complete.
- Narrow terminals: `Text`/`truncateToWidth` handle wrapping; the footer drops
  the least important hints first.
- Theme changes while the drawer is open: components re-render via pi; no extra
  work.

## Testing

Unit tests (node:test, no provider needed):

- `run-activity.test.ts`: feed a recorded fixture through `parseChildLine` and
  `RunActivity.ingest`:
  - text/thinking deltas assemble, `*_end` replaces them, `message_end` clears
    drafts and appends the final message;
  - tool start/update/end set and clear `currentTool`;
  - usage/model/turns/stop reason/error accumulate exactly once per finished
    assistant message;
  - `lastEventAt` advances on every event, including `tool_execution_update`;
  - malformed and unknown events are ignored;
  - status transitions and `finish` timestamps.
- `run-format.test.ts`: duration formatting; activity suffix at 0s, after a
  tool start, while writing, pending, completed; quiet warning at 19s vs 20s.
- `run-drawer.test.ts`: pure transcript-block builder — task first, thinking
  collapsed by default, tool result preview capped, error block styled, block cap
  and omitted row.
- Existing `agents.test.ts` stays unchanged.

Manual verification: run a delegation with a deliberately slow tool, open
`/agents` while it runs, confirm live text, quiet warning, scrolling/follow, and
`k k` abort; confirm the tool row still renders sensibly after the run.
Day-1 spike: open the drawer over a live tool row that repaints at 250 ms; if
the overlay and the row fight over rendering or input, switch to the docked
fallback before building out the rest. `pnpm run typecheck` and `pnpm test` must
pass.

## Calls made

These are the choices made here; correct any before the plan:

- A + B now, C later; no persistence and no `switchSession`.
- `/agents` + `ctrl+shift+a` as entry points (no `Download`-style conflicts;
  `ctrl+shift+a` is unused by pi defaults).
- Overlay drawer at 90% × maxHeight 85%, `ScrollView` follow-end; docked
  fallback.
- 250 ms repaint tick while runs are active; 20s quiet threshold.
- Thinking hidden by default with a `t` toggle.
- Double-`k` abort with a 2s arm, no nested confirm dialog.
- Tool result details schema unchanged; live state is memory-only.
- `RunActivity` is the only counter: messages and usage are written once, and
  `SingleResult` copies them at finish.
- Format helpers move to `run-format.ts`; new feature code lives in
  `run-activity.ts` and `run-drawer.ts`.

## Left to the builder

- Exact overlay geometry and whether the fallback mount is needed on the current
  pi build.
- Caps and preview sizes (500 blocks / 8 KB / 8 lines / 1 KB are starting
  points).
- Whether the run list uses `SelectList` or a hand-rolled row list; behavior is
  specified, the component is not.
- Final key chord if `ctrl+shift+a` is taken in a user's config (shortcuts are
  configurable; the command always works).
