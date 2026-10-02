# Plan-Gate: Enforced Plan-First Execution for Pi

- **Date:** 2026-10-02
- **Status:** Approved design, pending spec review
- **Sub-project:** 1 of 3 ("better than claude/codex/opencode": capability + model intelligence)

## 1. Background and problem

Pi is a minimal, extensible terminal agent. The user's primary pain versus
claude/codex/opencode: **the agent dives into multi-step tasks without planning
and the result misses half the requirements.** The user must break work down
by hand — hand-holding the tool should do itself.

Root cause classification: this is an **enforcement** problem, not an
intelligence problem. The models can plan; nothing requires them to.

Secondary dimension (future sub-projects): cost/model intelligence — once work
is structured into plan phases, per-phase model routing and subagent
delegation become cheap to add.

## 2. Design thesis

Make planning a **first-class artifact the agent cannot skip**:

1. The agent may not edit files until an explicit plan with a **requirements
   checklist** exists (or it has explicitly declared the task trivial).
2. The plan status is **re-injected every turn** so it cannot silently drift.
3. The agent may not finish until every requirement is marked met **with
   evidence** — pi itself forces a verification pass.

We borrow proven mechanisms from pi's shipped `plan-mode` example extension
(`tool_call` blocking, `context` injection, `turn_end` follow-ups,
`appendEntry` persistence, progress widget) but replace its two fragile
points: it parses `Plan:` text sections (fragile) and trusts `[DONE:n]`
self-marks (no enforcement). Ours uses a structured tool and code-level gates.

## 3. Goals and non-goals

### Goals (MVP)

- G1: Edit/write tool calls are blocked while a non-trivial task has no plan.
- G2: Trivial tasks proceed without ceremony via an explicit, cheap exemption.
- G3: Plans are structured data: goal, requirements checklist (with evidence),
  ordered steps.
- G4: Plan status is visible to the model every turn (anti-drift) and survives
  compaction and session resume.
- G5: The agent cannot settle with unmet requirements; pi forces up to 2
  verification passes, then defers to the user.
- G6: Minimal TUI visibility: status widget + transcript rendering of plans.
- G7: User override: `/plan-gate` command to inspect, disable, re-enable.

### Non-goals (explicitly out of scope)

- Subagent delegation / orchestrator (sub-project 3; `subagent/` example is
  the base).
- Per-phase model routing (sub-project 2; `jev-router.ts` example is the base).
- Sandboxing bash (the edit gate covers `edit`/`write`; bash could bypass the
  gate — accepted limitation, the gate exists to force planning, not to
  contain an adversarial model).
- Plan templates, multiple concurrent plans, fancy TUI components, metrics.

## 4. Pi APIs the design relies on

All verified against pi 1.0.0 docs (`docs/extensions.md`) and the shipped
`plan-mode` example:

| Need | API |
|---|---|
| Structured plan artifact | `pi.registerTool()` (TypeBox schema); result `details` follow the session branch |
| Edit gate | `pi.on("tool_call")` returning `{ block: true, reason }` — reason is fed back to the model |
| Planning guideline injection | `pi.on("before_agent_start")` — modify prompt sections/guidelines via `systemPromptOptions` |
| Per-turn status re-injection | `pi.on("context")` — transform conversation messages per request |
| Verification pass | `pi.on("agent_before_settle")` — chain a `custom_message` entry and return `{ continue: true }` for one more model request |
| Durable state (resume/compaction) | `pi.appendEntry("plan-gate", data)` — durable, excluded from context |
| State rebuild | `ctx.sessionManager.getBranch()` during `session_start` |
| Widget/notify | `ctx.ui`, guarded by `ctx.mode === "tui"` |
| User command | `pi.registerCommand("plan-gate", ...)` |
| E2E harness | `pi --mode json "prompt" --extension <path>` — JSONL events on stdout |

Handler-failure semantics that shape the code: **a throwing `tool_call`
handler blocks the tool** (fail-safe). Our handlers must therefore catch their
own errors and fail open (allow the call) with a notification.

## 5. The plan artifact

One tool named `plan` with an `op` discriminator (single tool keeps the
model-facing surface small):

```ts
type PlanOp =
  | { op: "create"; goal: string;
      requirements: { text: string }[];
      steps: { text: string }[] }
  | { op: "set_step"; id: number; status: StepStatus }
  | { op: "set_requirement"; id: number; status: ReqStatus; evidence?: string }
  | { op: "finish" }        // signal done-ness; Gate 3 decides (see §8)
  | { op: "abandon"; reason: string }
  | { op: "exempt"; reason: string };  // declare current user request trivial

type StepStatus = "pending" | "in_progress" | "done" | "skipped";
type ReqStatus  = "pending" | "met" | "failed";

interface PlanState {
  goal: string;
  requirements: { id: number; text: string; status: ReqStatus; evidence?: string }[];
  steps:        { id: number; text: string; status: StepStatus }[];
  status: "active" | "complete" | "abandoned";
  finishRequested: boolean;  // set by op=finish; plan stays "active" until Gate 3 resolves it
  settleForces: number;      // loop-guard counter for Gate 3
}
```

Rules enforced by the tool's `execute()` (validation, not schema):

- `set_requirement` → `met` **requires non-empty `evidence`**. The tool
  description instructs: evidence cites a command run and its result
  ("npm test: 42 pass") or explicit user confirmation. We cannot verify truth;
  we force the claim to exist and render it in the transcript.
- `create` requires ≥1 requirement and ≥1 step; `goal` non-empty.
- `create` while a plan is active is rejected (must `abandon` or let Gate 3
  complete it first) — one active plan per session branch.
- "Rejected" means: `execute()` throws, producing a **failed tool result**
  whose message instructs the model how to recover (e.g. `abandon` first).
  The model sees the error and can retry with a valid op.
- `finish` sets `finishRequested = true` but keeps the plan `active`; Gate 3
  (§8) performs the actual transition to `complete`. The model can also just
  stop without `finish` — Gate 3 behaves identically either way.

Exemption state is separate from `PlanState`: `exempt: { reason: string } | null`,
valid only for the **current user request**; cleared when the next user
message arrives (tracked via message events). `exempt` while a plan is active
is rejected.

## 6. Gate 1 — edit gate

- `tool_call` handler fires for every tool call; it blocks only the built-in
  file-mutation tools (`edit`, `write`).
- **Allow** when any of: gate disabled (`/plan-gate off`); a plan is `active`;
  exemption valid for the current user request; the call is nested
  (`parentToolCallId` set — a parent tool such as a future subagent tool owns
  the decision).
- **Block** otherwise with a reason that teaches the recovery:
  `"plan-gate: no active plan for this task. Call plan {op:'create', ...} to
  plan the work, or plan {op:'exempt', reason} if it is genuinely trivial
  (single-step, one file, no judgment required)."`
- Triviality is **model-decided but code-enforced**: `before_agent_start`
  injects a short guideline (only while no plan is active) stating the
  obligation and the two legitimate escapes. The model judges size; the gate
  guarantees it judges explicitly. No heuristic auto-detection (brittle) and
  no default-on manual toggle (that is the hand-holding being removed).
- Handler body wrapped in try/catch: internal error → allow the call, notify,
  and append a `plan-gate` warning entry.

## 7. Gate 2 — anti-drift re-injection

- `context` event handler: while a plan is `active`, replace/append one
  compact synthetic message (target ≤ ~200 tokens) positioned **near the end
  of the conversation** (recency is what fights drift), containing: goal,
  steps summary (`2/5 done, current: #3`), and the **pending requirements
  list verbatim**. Exactly one status message per request: the handler first
  removes any status message it previously injected. Message role and precise
  placement are implementation details, constrained by provider
  role-alternation rules; the `plan-mode` example's `context` handler is the
  reference pattern.
- Rebuilt from state on every request, so it reflects the latest tool-result
  `details` and survives compaction (compaction may drop old tool results;
  §9 covers rebuild).
- When no plan is active, the handler is a no-op (and the `before_agent_start`
  guideline from Gate 1 carries the obligation instead).

## 8. Gate 3 — settle gate

- `agent_before_settle` handler, only when a plan is `active`:
  - All requirements resolved (`met` with evidence, or `failed`) → transition
    the plan to `complete` (append entry), no-op; pi settles. This applies
    whether or not `finish` was called.
  - Any requirement unresolved (`pending`, or `met` without evidence —
    impossible via tool validation, but hand-edited or corrupt history may
    contain it) → chain a `custom_message` listing the unresolved
    requirements with instructions to verify each (run the check, then
    `set_requirement` with evidence) and return `{ continue: true }`. If
    `finishRequested` is set, the message opens with "you requested finish,
    but these requirements are unresolved".
- **Loop guard:** `settleForces` increments per forced continuation. At
  `settleForces > 2`, stop forcing: allow the settle, append a note to the
  transcript listing still-unmet requirements, and notify the user
  (`ctx.ui.notify` in TUI; warning entry otherwise). Counter resets on
  `create`/`abandon`.
- Forced continuations are model requests and therefore cost tokens; the cap
  bounds this at 2 extra requests per plan.

## 9. State, persistence, and rebuild

- **Source of truth on the active branch:** the latest `plan` tool result's
  `details` (full `PlanState` snapshot after each op) plus `plan-gate`
  entries appended on every mutation (durable, excluded from context, survive
  compaction that drops tool results).
- **Rebuild:** on `session_start` (and after `ctx.reload()`), walk
  `ctx.sessionManager.getBranch()`; take the newest `details`/entry state.
  Missing or corrupt data → plan-less state (Gate 1 simply requires a new
  plan). Rebuild is idempotent; abandoned sibling branches are never read.
- Extension keeps no long-lived resources; `session_shutdown` cleanup is a
  no-op beyond widget teardown and remains idempotent.

## 10. Components

Project root `/work/plan-gate/` (pi extension directory; loadable via
`pi --extension /work/plan-gate`, installable into
`~/.pi/agent/extensions/plan-gate/`):

| File | Responsibility |
|---|---|
| `index.ts` | Extension factory: register tool, commands, handlers, widget |
| `state.ts` | `PlanState`, transitions, validation, rebuild-from-branch — **pure, no pi imports** |
| `tools.ts` | `plan` tool: TypeBox schema, `execute()` delegating to `state.ts` |
| `gates.ts` | Edit gate, settle gate, exemption expiry — decision logic as pure functions over state, pi wiring thin |
| `inject.ts` | Guideline injection (`before_agent_start`), status message (`context`) |
| `widget.ts` | TUI status text + transcript renderers for plan results and `plan-gate` entries; guarded by `ctx.mode === "tui"` |
| `test/*.test.ts` | Unit tests (`node:test` + `tsx`) |
| `test/e2e.sh` | E2E harness driving `pi --mode json --extension ... ` and asserting on the JSONL stream |
| `package.json` | Extension metadata + dev deps (`tsx`, types) |

Unit-testable logic lives in `state.ts`/`gates.ts` as pure functions; pi-facing
files stay thin so the tests need no pi runtime.

## 11. UI

- Status text (TUI only): `plan: steps 2/5 · reqs 1/4 · settle-forces 0` while
  active; hidden otherwise.
- Transcript renderers: `plan` tool results render as a checklist (goal,
  steps, requirements with evidence); `plan-gate` entries render as
  one-line status records. (Pattern: `entry-renderer.ts` example.)
- Command: `/plan-gate` → status dialog; `/plan-gate off|on` → disables /
  re-enables Gate 1 and Gate 3 for the session. Gate 2 is unaffected (if a
  plan is active its status keeps injecting — harmless and informative).
  Default: on. Session-scoped; persisted via entry and rebuilt on
  `session_start` like the rest of the state (§9).

## 12. Error handling

- Every event handler and `execute()` wrapped: internal error → fail open
  (allow the tool call / allow settle), `ctx.ui.notify` when UI exists, and a
  `plan-gate` warning entry always. **A plan-gate bug must never brick editing
  or trap the session in a continuation loop.**
- Loop guard on Gate 3 (§8) is the hard bound on continuation loops.
- Corrupt/partial state on rebuild → plan-less state (§9).
- Blocked tool reasons and forced-continuation messages are short and
  instructional; they are model-facing prompts, not stack traces.

## 13. Testing

- **Unit (`node:test` + `tsx`, runs without pi or API keys):**
  - State machine: create/set/finish/abandon/exempt transitions, validation
    rules (evidence required, one active plan, exemption expiry on new user
    message).
  - Gate decisions as pure functions: `shouldBlockEdit(state, toolName,
    isNested)` truth table; `settleDecision(state)` incl. loop-guard boundary
    (`settleForces` 0→1→2→allow).
  - Rebuild: synthetic branch entry sequences (empty, normal, corrupt,
    post-compaction) → expected state.
- **E2E (`test/e2e.sh`, requires one configured provider; use cheapest
  available model):** drive `pi --mode json --extension /work/plan-gate` and
  assert on the JSONL event stream:
  1. Non-trivial scripted task → first `edit`/`write` blocked with plan-gate
     reason → `plan create` appears → edits then allowed.
  2. Trivial task → `exempt` → edit allowed without plan.
  3. Plan closed with a requirement left pending → forced continuation appears
     → requirement gets evidence → session settles.
  4. Pathological case (model refuses to verify) → exactly 2 forced
     continuations, then settle allowed + warning.
  Assertions tolerate wording drift (match on tool names, op fields, and block
  reasons, not prose). If a scripted mock provider via pi's custom-provider
  API proves practical during implementation, prefer it for determinism; that
  is an implementation-time decision, not a spec requirement.

## 14. Future sub-projects (not this spec)

- **Sub-project 2 — adaptive model routing:** virtual model router keyed off
  plan phase (explore/implement/verify), base: `jev-router.ts` example.
- **Sub-project 3 — orchestrator/subagents:** plan steps delegated to
  subprocess agents with per-agent models, base: `subagent/` example. Gate 1
  already whitelists nested tool calls in anticipation.
