# Live Subagent View — Design

Date: 2026-12-13
Status: Implemented
Location: `subagent/`

This is a historical design record; the [package README](../../subagent/README.md)
documents current behavior.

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
2. **Live drawer (B):** `/subagents` opens an in-session drawer that lists active and
   recent runs and streams the selected child's transcript, so you can follow
   along without leaving the dispatching conversation.

Both read from one in-memory event store. Nothing is written to disk, and the
child session is never switched into the main TUI.

## Goals

- Show real activity for every running child: elapsed, current tool or stream,
  and a "quiet for Ns" warning after 20s without a child event.
- Let the user drill into any active or recent run from the TUI and follow its
  transcript live: assistant text as it streams, tool calls with arguments,
  in-flight tools with elapsed time, tool-result previews, and failures.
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
- Mouse-driven interaction beyond keyboard scrolling.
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
  `message_end.message`. Use a line buffer that carries partial lines across
  chunks and splits only on `\n`.
- `RunActivity` is the single writer for a live record's messages and usage.
  `SingleResult` snapshots its fields at `message_end` for partial updates and
  at finish for the authoritative tool result and persisted details; it does not
  share mutable message/usage references with the live record.
- Overlays are rendered by `compositeOverlays()` as `component.render(width)`
  plus `maxHeight` truncation; they do not pass through the layout engine. The
  drawer therefore owns its viewport, `scrollTop`, and follow state and clamps
  its own output to the overlay height. It does not depend on `ScrollView`.
- Timers only run while at least one run is pending or running, and are cleared
  on `session_shutdown`. The drawer's abort-arm timer is cleared on close,
  dispose, abort, and Esc.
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
- **B — live drawer.** In-memory registry + `/subagents` overlay with a run list and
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
  format.ts         # formatTokens/formatUsageStats/formatToolCall/formatDuration/formatActivity
  activity.ts       # child-event parsing, JsonLineBuffer, RunActivity, RunRegistry, limits
  drawer.ts         # /subagents command, shortcut, transcript builder, viewport, list/transcript components
  test/activity.test.ts
  test/format.test.ts
  test/drawer.test.ts
```

`formatTokens`, `formatUsageStats`, and `formatToolCall` move out of `index.ts`
into `format.ts` because the drawer reuses them. Everything else that exists
today stays where it is; the new modules hold the new feature.

### Live run model (`activity.ts`)

```ts
type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

interface CurrentTool {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  startedAt: number;
}

interface ToolCallDraft {
  contentIndex: number;
  toolCallId?: string;
  toolName: string;
  argsText: string;
  args?: Record<string, unknown>;
  startedAt: number;
}

interface LiveRun {
  id: string; // `${toolCallId}:single`, `:chain:<n>`, `:parallel:<n>`
  toolCallId: string;
  agent: string;
  task: string;
  step?: number; // chain steps
  status: ChildStatus;
  startedAt: number;
  lastEventAt: number;
  finishedAt?: number;
  eventCount: number;
  currentTool?: CurrentTool; // most recently started still-active tool
  activeTools: Map<string, CurrentTool>; // child tools can overlap
  draft: Map<number, { kind: "text" | "thinking"; text: string }>;
  toolDrafts: Map<number, ToolCallDraft>;
  messages: Message[]; // RunActivity owns the live array
  usage: UsageStats;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  stderrTail: string[]; // last 5 non-empty lines, each capped at 1 KB
  controller: AbortController;
  abort(now?: number): void; // pending runs finish immediately as aborted
}
```

`RunActivity.ingest(event, now?)` updates the record:

- Recognized child events (`message_start`, `message_update`, `message_end`,
  `tool_execution_start`/`update`/`end`, `agent_start`/`end`/`settled`,
  `turn_start`/`end`, `auto_retry_start`/`end`) set
  `lastEventAt = now ?? Date.now()` and increment `eventCount`.
  The JSONL `session` header, unknown event types, and malformed payloads are
  ignored without touching timestamps or counts.
- `message_update` applies `assistantMessageEvent` by `contentIndex`:
  - `text_start` / `thinking_start`: create a draft block.
  - `*_delta`: append.
  - `*_end`: replace the block with authoritative `content`.
  - `toolcall_start`: create a `toolDrafts` entry with `toolCallId`, `toolName`,
    empty `argsText`, and `startedAt`.
  - `toolcall_delta`: append argument text.
  - `toolcall_end`: replace the draft with the authoritative `ToolCall`
    (`id`, `name`, `arguments`).
  - `start` / `done` / `error`: no-op; `message_end` follows.
- `tool_execution_start`: add to `activeTools` and set `currentTool` to the new
  tool; `tool_execution_update`: touch `lastEventAt`; `tool_execution_end`:
  remove from `activeTools`; if it was `currentTool`, fall back to the most
  recently started remaining active tool or `undefined`.
- `message_end`: accept only `user`/`assistant`/`toolResult` roles. For
  `assistant`, clear `draft` and `toolDrafts`, push the message, and accumulate
  usage/model/stop reason/error exactly once per finished assistant message. For
  `user`/`toolResult`, push the message. Other roles and malformed messages are
  ignored without throwing.
- `addStderr(chunk)`: carry partial lines across chunks, split on `\n`, strip
  `\r`, drop empty lines, cap each line at 1 KB, and keep the last 5.
- `finish(status, errorMessage?, now?)`: idempotent; only applies if not already
  final; records `finishedAt`, clears `currentTool` and `activeTools`, flushes
  the stderr carry, and keeps the first error message when one was already
  recorded. Drafts are retained for display, but the transcript builder marks
  them non-streaming once the run is final.
- `abort(now?)`: aborts `controller`; a still-pending run is finished
  immediately as `aborted` so it cannot sit queued forever. A running child is
  stopped by the existing process-kill path and finished as `aborted` when the
  process exits.
- `SingleResult` snapshots `messages`, `usage`, `model`, `stopReason`,
  `errorMessage`, and `status` from `RunActivity` at each `message_end` (for
  partial `onUpdate` details) and at finish. `model` prefers the child-reported
  model and falls back to the requested model.

`RunRegistry` owns the session's runs:

- `create(fields, now?)`, `get(id)`, `forTool(toolCallId)`, `list()`,
  `active()`, `finish(id, status, errorMessage?, now?)`, `attachInvalidator`,
  `addListener(fn)`, `dispose()`.
- Listeners for UI repaint; per-run `invalidate` callbacks for tool rows.
- One `setInterval` at `TICK_MS = 250` starts when the first run becomes pending
  or running and stops when no run is pending or running. Each tick calls the
  registered invalidators and listeners, then the drawer repaints at most 4×/s.
  Streaming content is updated in memory per event, but painted on the tick —
  no per-token work in the UI path.
- `attachInvalidator` ignores missing or finished runs so a finished row is not
  repainted while another run is active.
- `dispose()` clears the interval, maps, invalidators, and listeners; called
  from `session_shutdown`.

Retention: keep the 20 most recent runs; active runs are never dropped. If more
than 20 runs are all active, allow temporary overflow rather than dropping live
records or looping forever; trim the oldest finished run whenever one exists.
Completed records keep references to final messages, not copies.

### Inline activity (A)

`formatActivity(run, now, fg)` returns a short suffix with the elapsed time
first:

- pending: `queued`
- final status: `4.2s`
- running: `12s · <state>`
  - no recognized event yet: `starting`
  - current tool: `<formatToolCall(args)> · <tool elapsed>` (for example
    `grep /message_update/ in src · 2.0s`)
  - streaming tool-call draft: `calling <toolName>…`
  - draft text/thinking: `writing…` / `thinking…`
  - otherwise: `waiting for model…`
- while running, when `now - lastEventAt >= QUIET_WARN_MS` (20s), append
  ` · quiet 21s` in `warning` color. This is a display hint, not a failure.

Placement:

- Single header: `⏳ reviewer (bundled) [running] · 12s · grep /foo/ in src · 2.0s`.
  Completed: `✓ reviewer (bundled) · 4.2s`.
- Chain step line: `─── Step 1: scout ✓ · 4.2s`; the running step carries the
  activity suffix.
- Parallel per-agent line: `─── scout ⏳ · 12s · grep /foo/ in src · 2.0s`.
- Pending parallel tasks show `· queued`; chain steps get a live record when
  they start, so only parallel runs can be queued. A running agent with no
  finished content shows the activity line instead of `(no output)`.

`renderResult` registers `context.invalidate` with the registry only for live
runs belonging to its `toolCallId` on every render, so the 250 ms tick keeps the
elapsed and quiet counters live even when no child event arrives. When no live
record exists (session resumed), the renderer keeps today's output.

### Drawer (B)

Entry points:

- `/subagents [filter]` — opens the drawer. With one matching run, open its
  transcript directly; otherwise open the run list. `filter` matches agent name
  or run id substring. With no matching runs, notify `subagents: no runs` and
  return without opening the drawer.
- `ctrl+shift+a` — same as `/subagents` with no filter.
- Guard on `ctx.mode === "tui"`; otherwise `ctx.ui.notify("subagents: TUI only")`.
  (`ctx.hasUI` is also true in RPC mode, where `ctx.ui.custom()` returns
  undefined.) The command handler must not call `ctx.waitForIdle()`: it is
  read-only and may open while a run is active.

Mount: `ctx.ui.custom((tui, theme, keybindings, done) => new AgentDrawer(...), { overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" } })`.
`OverlayOptions` has no `height`; `maxHeight` is the height bound. The factory
passes `maxHeight: () => Math.floor(tui.terminal.rows * 0.85)` so the drawer can
clamp its own output to the same bound the overlay enforces. If the pre-flight
overlay spike shows overlay rendering or input conflicts with live tool-row
repaints, fall back to the non-overlay mount (temporarily replacing the editor);
the explicit viewport works in both modes.

Viewport: `AgentDrawer` renders the list or transcript into lines and owns
`scrollTop` and `follow`. On each render it computes
`bodyHeight = max(1, maxHeight() - FRAME_LINES)`, renders only the capped
transcript/list content at the inner width, slices `[scrollTop, scrollTop +
bodyHeight)`, and returns at most `maxHeight()` lines including the frame. When
`follow` is true it keeps `scrollTop` at the end. It does not use `ScrollView`.

List view (active first, then finished newest-first):

```
⠋ scout   12s  quiet 1s   find how the event parser works
✓ reviewer 4s              check the abort path
✗ worker   failed (exit 1) implement the drawer
```

`↑`/`↓` move, `enter` opens, `esc` closes. Selection is clamped when the list
changes; an empty list shows `No runs`.

Transcript view:

```
scout · running · 12s · 3 tools · ↑6.1k ↓84 · model · quiet 4s
─────────────────────────────────────────────────────────────
Task: find how the event parser works

✎ thinking…

→ read src/activity.ts:1-120
  ↳ import { parseChildEvent } from "./activity.ts";
→ grep /message_update/ in src
  ↳ src/activity.ts:88: case "message_update":
The parser currently only feeds message_end, so a long
stream produces no visible activity▍
─────────────────────────────────────────────────────────────
↑↓ scroll · f follow · t thinking · k abort · esc close
```

Rendering:

- Finalized assistant text uses `Markdown` with `getMarkdownTheme()`;
  streaming text uses `Text` with a `▍` cursor. Thinking is hidden by default,
  one `✎ thinking…` row per block; `t` toggles the full text in `dim`.
- Tool call rows reuse `formatToolCall`; tool result rows show the first 8
  lines / 1 KB (UTF-8 bytes) of text content, indented and muted; errors red;
  non-text blocks show `[image]`/`[content]`.
- In-flight tools are shown once, with elapsed time: a finalized tool-call row
  from the assistant message is updated in place when its `toolCallId` matches
  the active tool, or a live tool-call row is appended if none exists yet.
  Streaming tool-call drafts are shown as live tool-call rows until
  `message_end` replaces them with the finalized assistant content. Tool result
  rows follow their tool calls; the live indicator ends when the tool execution
  ends / its result arrives.
- Header carries status, duration/activity, tool count, usage, model, and the
  quiet warning. Failures add the error message and the last 5 stderr lines as
  notices at the end of the transcript body; the list row shows the failure
  summary (`failed (exit N)` or the error text).
- Keys use the injected `keybindings` manager for `tui.select.up/down`,
  `tui.select.pageUp/pageDown`, and `tui.select.confirm/cancel`; literal `f`,
  `t`, `k` are documented in the footer. `f` follows, `t` toggles thinking,
  `k` arms for 2s (`press k again to abort`), and a second `k` aborts that live
  run. Esc clears an armed abort first; otherwise in transcript mode it returns
  to the list when the drawer was opened from the list, and closes the drawer
  when it was opened directly; in list mode it closes. The arm timer is cleared
  on Esc, abort, close, and dispose.

Caps: render at most the last 500 transcript blocks and 8 KB (UTF-8 bytes) of
any one text-bearing block, with a `⚠ earlier output omitted` row when blocks
were dropped. Tool-result previews are 8 lines / 1 KB (UTF-8 bytes). Apply caps
before constructing/render-marking dropped blocks. The full content remains
available in the tool result details, which the model and `Ctrl+O` keep.

Abort: `k` arms for 2s (`press k again to abort`); a second `k` aborts that run.
Aborting sets the child to `aborted` via the existing process kill path; a
pending run finishes immediately as aborted. Siblings and the parent continue.

### Abort plumbing in `runSingleAgent`

`RunActivity` creates one `AbortController` per run. Combine it with the tool's
`signal`:

```ts
const combined = signal
  ? AbortSignal.any([signal, activity.controller.signal])
  : activity.controller.signal;
```

Use `combined` for the pre-start check, the post-prompt-write check, and the
process listeners; expose `activity.controller` / `activity.abort()` to the
drawer. The existing SIGTERM → 5s SIGKILL path and `status: "aborted"` handling
stay unchanged.

### Lifecycle

- The registry lives in the extension factory closure, so it is per session.
- `session_shutdown` calls `registry.dispose()`; UI is torn down by pi.
- On resume (no live records), renderers fall back to today's behavior and
  `/subagents` reports no runs.
- Timers start lazily on the first pending/running run; no factory-time
  resources. The drawer's abort-arm timer is owned by the drawer and cleared on
  close/dispose.

### What changes in `index.ts`

- Import `RunRegistry`/`RunActivity`/`ChildStatus`/`UsageStats`/`JsonLineBuffer`/`parseChildLine`
  from `activity.ts` and the format helpers from `format.ts`.
- Create the registry in the factory; pass it to mode orchestration; register
  `session_shutdown`.
- Create a pending `RunActivity` per chain step / parallel task / single call;
  register its abort controller; call `activity.start()` at the start of
  `runSingleAgent`; finish the record on every exit path (pre-start abort,
  unknown agent, normal completion, spawn failure, thrown error) through one
  idempotent finish helper.
- Wrap `runSingleAgent` so `try/catch/finally` covers early returns, prompt
  writes, and process execution; snapshot `SingleResult` fields from
  `RunActivity` at each `message_end` and at finish.
- Feed every parsed JSON event to `activity.ingest`; use `JsonLineBuffer` for
  chunk buffering; keep `onUpdate` on `message_end` only.
- Feed the child's stderr listener into `activity.addStderr` in addition to the
  existing `currentResult.stderr`.
- Add the activity suffix to the three header sites (single, chain step,
  parallel task) and register invalidators for live runs in `renderResult`.
- Register the command and shortcut through `drawer.ts` (`registerAgentDrawer(pi, registry)`).
- No details schema change.

## Edge cases

- Malformed or split JSON lines: `JsonLineBuffer` carries partial lines across
  chunks and splits only on LF; unparseable lines and malformed events are
  ignored without throwing.
- Unknown agent / spawn failure: the record finishes immediately as failed; the
  drawer shows the error and no quiet warning.
- Parallel and chain runs share the parent `toolCallId`; ids are suffixed with
  `:single`, `:chain:<n>`, `:parallel:<n>`.
- Two subagent calls running concurrently (parallel tool execution): separate
  `toolCallId`s; the drawer lists all.
- Child tools running concurrently: `activeTools` tracks all; `currentTool` is
  the most recent still-active tool, so one tool ending does not clear another.
- Parent abort (Ctrl+C): `AbortSignal.any` kills every child; statuses become
  `aborted`; pending runs finish aborted immediately.
- Aborting a pending parallel run: it finishes aborted and `runSingleAgent`
  returns an aborted result without spawning.
- Aborted/error run with an unfinished draft: draft text is retained in the
  transcript but rendered without a streaming cursor.
- Non-TUI (`-p`, JSON, RPC): no overlay; `/subagents` notifies.
- Very long outputs: render caps apply before Markdown rendering; the tool
  details stay complete.
- Narrow terminals: `Text`/`truncateToWidth` handle wrapping; the footer drops
  the least important hints first.
- Theme changes while the drawer is open: components re-render via pi; no extra
  work.

## Testing

Unit tests (node:test, no provider needed):

- `activity.test.ts`: feed recorded fixtures through `parseChildLine`,
  `JsonLineBuffer`, and `RunActivity.ingest`:
  - split JSON lines and flush of a trailing partial line; malformed/unknown
    lines and session headers ignored;
  - text/thinking deltas assemble, `*_end` replaces them, toolcall
    start/delta/end drafts update, `message_end` clears drafts and appends the
    final message;
  - only `user`/`assistant`/`toolResult` message_end roles are accepted;
    malformed messages are ignored without throwing;
  - tool start/update/end set and clear `currentTool`; overlapping tools fall
    back to the remaining active tool;
  - usage/model/turns/stop reason/error accumulate exactly once per finished
    assistant message;
  - `lastEventAt` and `eventCount` advance on recognized events, including
    `tool_execution_update`, and do not change for unknown/session events;
  - stderr tail carries partial lines across chunks, keeps the last five
    non-empty lines, and caps line length;
  - status transitions, `start`, `abort` (including pending), and `finish`
    timestamps;
  - registry ticker invalidates live runs, stops after finish, and listeners
    stop receiving ticks after finish;
  - concurrent tool calls stay separate; retention drops oldest finished runs,
    never live ones, and does not loop when all runs are live.
- `format.test.ts`: duration formatting; activity suffix at 0s, after a
  tool start, while writing, while calling a tool, pending, completed; quiet
  warning at 19s vs 20s; quiet clears when a new event arrives; `toolcall` draft
  state.
- `drawer.test.ts`: pure transcript-block builder — task first, thinking
  collapsed by default, live/current tool deduped with finalized tool call,
  streaming tool-call draft, tool result preview capped at 8 lines / 1 KB bytes,
  non-text `[image]`/`[content]`, error/stderr notices, block cap and omitted
  row, 8 KB byte truncation; drawer render/viewport clamp, scrolling/follow,
  keybindings, abort arm expiry/cleanup, Esc back/close, no-runs notification.
- Existing `agents.test.ts` stays unchanged.

Manual verification: run a delegation with a deliberately slow tool, open
`/subagents` while it runs, confirm live text, in-flight tool elapsed, quiet
warning, scrolling/follow, and `k k` abort; confirm parent Ctrl+C aborts
children and leaves statuses `aborted`; confirm the tool row still renders
sensibly after the run and `Ctrl+O` still shows the complete details.
Pre-flight spike (before feature work): open a minimal overlay over a live
repainting tool row and confirm overlay rendering/input do not conflict; if
they do, choose the non-overlay mount before building the drawer. `pnpm run
typecheck` and `pnpm test` must pass.

## Calls made

These are the choices made here; correct any before the plan:

- A + B now, C later; no persistence and no `switchSession`.
- `/subagents` + `ctrl+shift+a` as entry points (no `Download`-style conflicts;
  `ctrl+shift+a` is unused by pi defaults). `/subagents` with no matching runs
  notifies and does not open.
- Overlay drawer at 90% × maxHeight 85%, with an explicit line viewport and
  `scrollTop`/follow state; no `ScrollView` dependency; docked fallback if the
  pre-flight spike finds overlay/input conflicts.
- 250 ms repaint tick while runs are pending/running; 20s quiet threshold.
- Thinking hidden by default with a `t` toggle.
- Double-`k` abort with a 2s arm, no nested confirm dialog; Esc clears an armed
  abort first; timer cleared on close/dispose.
- Tool result details schema unchanged; live state is memory-only.
- `RunActivity` is the only live writer; `SingleResult` snapshots messages and
  usage at `message_end` and finish.
- Format helpers move to `format.ts`; new feature code lives in
  `activity.ts` and `drawer.ts`.
- `formatActivity` puts duration first (`12s · grep … · 2.0s`); final runs show
  duration only; pending shows `queued`.

## Left to the builder

- Exact overlay geometry/frame lines and whether the fallback mount is needed
  on the current pi build (pre-flight spike decides).
- Whether the run list uses `SelectList` or a hand-rolled row list; behavior is
  specified, the component is not.
- Final key chord if `ctrl+shift+a` is taken in a user's config (shortcuts are
  configurable; the command always works).
- Exact visual styling of live tool rows and notices within the specified
  behavior and caps.
