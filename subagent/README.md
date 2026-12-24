# subagent — a pi extension

`subagent` delegates tasks to specialized agents by spawning a separate `pi`
process for each invocation. Each child runs in its own context window, so
delegated work does not pollute the dispatching session; child output is
captured from the child's JSON stream (messages, tool calls, token usage) and
surfaced through the `subagent` tool result.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Try this first](#try-this-first)
- [Modes and parameters](#modes-and-parameters)
- [Bundled agents](#bundled-agents)
- [Custom agents](#custom-agents)
- [Agent scopes and project trust](#agent-scopes-and-project-trust)
- [Live view](#live-view)
- [Permissions (pi-permission-system)](#permissions-pi-permission-system)
- [Shared-working-tree limitation](#shared-working-tree-limitation)
- [Output, limits, and failures](#output-limits-and-failures)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Provenance and license](#provenance-and-license)

## Requirements

- [pi](https://pi.dev) 1.10 or newer (tested with `@earendil-works/pi-coding-agent`
  1.10+).
- Node.js 22.19 or newer.
- Optional: [`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system)
  installed globally for permission forwarding and per-agent rules.

## Install

From the repository root (see the [repository README](../README.md) for
cloning):

```bash
# Try it for one session without installing
pi --extension ./subagent

# Install permanently
pi install ./subagent
pi list
```

`pi install` records the local source path in your personal settings. Note the
exact source string `pi list` shows — a relative path such as `./subagent`, or
an absolute path. `pi remove` matches that recorded string.

To remove it:

```bash
pi remove ./subagent
```

If `pi list` recorded an absolute path, repeat that absolute path instead. The
extension writes no files; there is no cache to clean up. Permission entries
live in your permission-system config (see
[Permissions](#permissions-pi-permission-system)).

## Try this first

You do not need to configure anything to start. Ask in plain language:

**You**

> Use scout to map how child output is parsed.

**Pi**

> Delegates to `scout` and returns its findings.

**You**

> Use a chain: scout gathers context, planner writes the plan, then worker implements it.

**Pi**

> Runs scout → planner → worker and returns the worker’s summary.

**You**

> Run parallel reviewers: one for correctness and one for test coverage.

**Pi**

> Runs two `reviewer` tasks concurrently and returns both reports.

Pi decides whether to call the `subagent` tool, which agent to use, and how to
compose the work. To watch active runs while they work, run `/subagents` in the
TUI (see [Live view](#live-view)).

## Modes and parameters

The `subagent` tool takes **exactly one** mode per call:

| Mode         | Parameters                                   | Behavior                                                        |
| ------------ | -------------------------------------------- | --------------------------------------------------------------- |
| **single**   | `{ agent, task, cwd?, model? }`              | One agent, one task.                                            |
| **parallel** | `{ tasks: [{ agent, task, cwd?, model? }] }` | Run several agents concurrently (max 8 tasks, 4 at a time).     |
| **chain**    | `{ chain: [{ agent, task, cwd?, model? }] }` | Run agents sequentially; `{previous}` becomes the prior output. |

Two optional per-call parameters apply to any mode:

| Parameter              | Default  | Meaning                                                                                                                     |
| ---------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `agentScope`           | `"user"` | Which agent directories to search: `"user"`, `"project"`, or `"both"`. See [Agent scopes](#agent-scopes-and-project-trust). |
| `confirmProjectAgents` | `true`   | Prompt before using project-local agents from a project that is not trusted (UI only).                                      |

In single mode, top-level `cwd` sets the child's working directory. In
parallel and chain modes, set `cwd` on each task or step. The directory is
resolved relative to the dispatching session's directory and also changes which
project agents directory is discovered.

Set `model` on a single call or an individual task/step to override the model
for that child. The value is passed to `pi --model` as `<provider>/<model-id>`,
optionally with a `:<thinking>` suffix such as `provider/model-id:high`;
`pi --list-models` lists available models.

Examples of the tool arguments:

```json
{
  "agent": "scout",
  "task": "Find how child output is parsed.",
  "model": "provider/model-id"
}
```

```json
{
  "tasks": [
    { "agent": "reviewer", "task": "Review the diff for correctness." },
    {
      "agent": "reviewer",
      "task": "Review the diff for test coverage.",
      "model": "provider/model-id:high"
    }
  ]
}
```

```json
{
  "chain": [
    { "agent": "scout", "task": "Find the relevant code for the change." },
    {
      "agent": "planner",
      "task": "Plan the change using: {previous}",
      "model": "provider/model-id"
    },
    { "agent": "worker", "task": "Implement this plan: {previous}" }
  ]
}
```

Mode behavior and errors:

- **Single** returns the final assistant output, or the failure evidence
  described under [Output, limits, and failures](#output-limits-and-failures).
- **Chain** replaces every `{previous}` in a step's task with the previous
  step's final assistant text. It stops at the first failed step and reports
  the error plus results from the steps that ran. The chain result is the last
  step's final output.
- **Parallel** runs up to four children at once, queuing the rest. A failed task
  does not stop the other tasks. The result starts with
  `Parallel: N/M succeeded` followed by each task's status and output.
- Passing zero or more than one mode, or omitting `agent` or `task` in single
  mode, returns an error listing the available agents. An unknown agent name
  also returns an error listing the available agents. More than 8 parallel tasks
  returns `Too many parallel tasks (N). Max is 8.`
- Model precedence is per-call/per-item `model` > agent frontmatter `model` >
  the dispatching session's model. Any explicit model uses that model's normal
  thinking default (or its `:<thinking>` suffix); the dispatching session's
  thinking level is inherited only when neither the call/item nor the agent sets
  a model. Blank or whitespace-only model values are ignored.

The files in [`prompts/`](prompts/) are reference examples of chain dispatches.
pi does not load them as slash commands or prompt templates from this package.

## Bundled agents

Four agents ship with the extension in [`agents/`](agents/):

| Agent      | Tools                         | Role                                           |
| ---------- | ----------------------------- | ---------------------------------------------- |
| `scout`    | read, grep, find, ls, bash    | fast codebase recon, compressed handoff        |
| `planner`  | read, grep, find, ls          | implementation planning from a scout's context |
| `worker`   | unrestricted (child defaults) | autonomous implementation and file changes     |
| `reviewer` | read, grep, find, ls, bash    | read-only quality/security review              |

Their frontmatter has **no `model:` line**, so unless a single call or task/step
sets `model`, every child inherits the dispatching session's model and thinking
level. A `tools:` line becomes the child's `--tools` allowlist; `worker` has no
`tools:` line and uses the child's normal default tool selection.

Bundled agents are **lowest precedence**: a user or project agent with the same
`name` overrides its bundled counterpart.

## Custom agents

Agent definitions are Markdown files with YAML frontmatter. The body becomes the
child's system prompt.

Directories searched:

- `~/.pi/agent/agents/` — user agents (or your configured pi agent directory,
  set with `--agent-dir` or `PI_CODING_AGENT_DIR`).
- `<nearest ancestor>/.pi/agents/` — project agents, found by walking up from
  the child's working directory.
- `subagent/agents/` — bundled agents, always available as fallback defaults.

When two agents share a `name`, precedence is **project > user > bundled**.
Project agents load only when `agentScope` includes `"project"` (see
[Agent scopes](#agent-scopes-and-project-trust)).

| Frontmatter field | Required | Value / behavior                                                                                                                                                                                                                                                             |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | yes      | String name used in `agent` fields and for override precedence.                                                                                                                                                                                                              |
| `description`     | yes      | String describing what the agent is for.                                                                                                                                                                                                                                     |
| `tools`           | no       | Comma-separated string (`tools: read, grep, find, ls`) or YAML list (`tools: [read, grep]`). Passed to the child as `--tools`. Omit to use the child's normal tool selection.                                                                                                |
| `model`           | no       | Model argument passed to the child's `--model` (for example `provider/model-id`, optionally with `:<thinking>`). Overridden by a per-call or per-item `model`. Omit to inherit the dispatching model and thinking level. Set it to use that model's normal thinking default. |

Agent files that do not have string `name` and `description` fields are
ignored. Other frontmatter fields are ignored by this extension; the
[permission system](#permissions-pi-permission-system) reads a `permission:`
block from agent files itself. Keep the file name and `name` the same if you use
per-agent permissions, because the child's permission tag uses the file name.

Example `~/.pi/agent/agents/my-reviewer.md`:

```markdown
---
name: my-reviewer
description: Reviews a change for correctness and regressions
tools: read, grep, find, ls, bash
---

You are a senior reviewer. Read the requested change and report findings by
severity with file paths and line numbers. Do not modify files.
```

## Agent scopes and project trust

`agentScope` and `confirmProjectAgents` are **per-call tool parameters**, not
saved extension settings. The tool schema defaults to `agentScope: "user"` and
`confirmProjectAgents: true`.

| `agentScope` | Directories searched                        |
| ------------ | ------------------------------------------- |
| `"user"`     | `~/.pi/agent/agents`, plus bundled          |
| `"project"`  | nearest ancestor `.pi/agents`, plus bundled |
| `"both"`     | user + project + bundled                    |

Because the default is `"user"`, project-local agents in `.pi/agents` do not
appear unless the tool call asks for them. Ask pi to use `agentScope: "both"`
(for example, “use the subagent tool with agentScope both to run the project
reviewer”) or pass it in the tool call yourself.

Project-agent confirmation:

- If the project is **already trusted** in pi, project agents run without an
  extra prompt.
- In an **untrusted project with a UI**, a dispatch that selects project agents
  shows a confirmation listing the source files. Declining cancels the dispatch
  (`Canceled: project-local agents not approved.`). Set
  `confirmProjectAgents: false` only when you intend to skip that prompt.
- **Headless/non-UI runs** skip the confirmation dialog entirely. Only request
  project agents in repositories you trust.

## Live view

While a subagent runs, its tool row shows elapsed time, the current action (tool
or streaming activity), and a quiet warning after 20 s without child activity.
Completed rows show status, usage, and final output; the full output remains
available in the tool result details (toggle with `Ctrl+O` in the TUI).

### Drawer

In the TUI:

- `/subagents [filter]` opens the drawer listing active and recent runs.
  `filter` matches an agent name or run ID substring (case-insensitive). With
  one matching run, its transcript opens directly; otherwise the list opens.
  With no matching runs it notifies `subagents: no runs`.
- `ctrl+shift+a` opens the drawer with no filter.
- `/subagents` requires TUI mode; other modes notify `subagents: TUI only`.

The list shows active runs first, then finished runs newest-first. When the
registry grows past 20 runs, the oldest finished runs are dropped first. Nothing
is persisted across restarts: the drawer covers the current session only.

Schematic list view:

```text
⏳ scout   24s  quiet 21s  find how the event parser works
✓ reviewer 4s              check the abort path
✗ worker   failed (exit 1) implement the drawer
```

Schematic transcript view:

```text
scout · running · 24s · 3 tools · ↑6.1k ↓84 · model · quiet 21s
─────────────────────────────────────────────────────────────
Task: find how the event parser works

→ read src/activity.ts:1-120
  ↳ import { parseChildEvent } from "./activity.ts";
The parser currently only feeds message_end, so a long stream
produces no visible activity▍
─────────────────────────────────────────────────────────────
↑↓ scroll · f follow · t thinking · k abort · esc close
```

Keys:

| Key          | Action                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `↑` / `↓`    | Move in the list, or scroll one line in a transcript. Scrolling up stops follow mode.                                            |
| Page Up/Down | Move or scroll by a page (follows pi's `tui.select` bindings).                                                                   |
| `enter`      | Open the selected run's transcript.                                                                                              |
| `f`          | Follow live output again.                                                                                                        |
| `t`          | Toggle thinking blocks (hidden by default).                                                                                      |
| `k`          | Arm an abort for the selected/viewed run; press `k` again within 2 s to abort it.                                                |
| `esc`        | Clear an armed abort first; otherwise go back to the list (when opened from the list) or close the drawer. In list mode, closes. |

Drawer display caps: at most 500 transcript blocks, 8 KiB per text-bearing
block, and 8 lines / 1 KiB previews for tool results. Omitted content is marked,
and the full content remains in the tool result details. Drawer failures append
the error and last stderr lines; the termination signal remains in the failed
tool result.

## Permissions (pi-permission-system)

When [`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system)
is installed globally, each child `pi` process loads it normally and enforces
your policy on its own tool calls. No configuration is needed in this extension.

- The dispatcher passes `PI_SUBAGENT_PARENT_SESSION=<parent session id>` to
  every child, so an `ask` decision is forwarded to the dispatching session's
  UI while the child waits. Nested subagents keep targeting the root session.
- A headless parent cannot answer forwarded asks; those calls are denied unless
  auto-approve covers forwarded asks.
- The dispatcher's own `subagent` tool call is governed by the same policy.

Per-agent `permission:` frontmatter is supported. The child's appended system
prompt starts with `<active_agent name="<file>"></active_agent>`, where `<file>`
is the agent file name without `.md` (not necessarily the frontmatter `name`).
The permission system reads rules from `~/.pi/agent/agents/<file>.md` and
`<child cwd>/.pi/agents/<file>.md`. Agent files discovered higher up the tree
are outside those directories, so their per-agent rules do not apply. The tag
also labels forwarded prompts with the requesting agent.

Example agent frontmatter:

```yaml
---
name: my-reviewer
description: Read-only reviewer
tools: read, grep, find, ls, bash
permission:
  bash: ask
  write: deny
---
```

Install the permission extension globally — the child loads globally installed
extensions, not the dispatcher's `--extension` flag. See the
[permission-system docs](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system)
for the full `permission:` schema.

## Shared-working-tree limitation

All agents run on the **host working tree**: they are not sandboxed, and a
child's `cwd` defaults to the dispatching session's directory. Children are
regular pi processes: they load your globally installed extensions and do not
inherit `--extension` flags given to the dispatcher. Files created or modified
by one child (or by the dispatcher) are immediately visible to every other
child. There is no merge step and no arbitration of overlapping writes.

Practical consequence: **parallel mode is intended for exploration and review**.
Only `planner` is read-only by tool allowlist. `scout` and `reviewer` include
`bash`, so do not treat their read-only behavior as enforced. Never run writers
(e.g. `worker`) in parallel with each other or with the dispatching session's
own edits; sequence write work in single or chain steps instead.

Children run ephemerally with `--no-session`; their sessions are not saved and
cannot be resumed later.

## Output, limits, and failures

| Limit / behavior            | Value                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Parallel tasks              | Max 8 per call; 4 run concurrently, the rest queue.                                                                |
| Single / chain model output | Truncated around pi's default head limits (2000 lines / 50 KiB), with a notice; full output stays in tool details. |
| Parallel per-task output    | Each task's model-facing output capped at 50 KiB with a notice; full output stays in tool details.                 |
| Drawer retention            | Up to 20 recent runs per session; display capped at 500 blocks, 8 KiB per block, 8 lines / 1 KiB tool previews.    |
| Quiet warning               | After 20 s without a child event.                                                                                  |
| Child timeout               | None; a child runs until it finishes or is aborted.                                                                |
| Abort grace period          | `SIGTERM`, then `SIGKILL` after 5 s if the child does not exit.                                                    |

On failure, the result includes the error message, termination signal, stderr,
and the child's last assistant output as evidence. Statuses are `completed`,
`failed`, or `aborted`. In `parallel` mode failures stay per task; in `chain`
mode the first failed step stops the remaining steps.

Aborting the tool call cancels every run in that call. From the drawer, `k`
twice aborts just the selected/viewed run without affecting its siblings or the
parent session.

## Troubleshooting

**My project agent is not found.** The default `agentScope` is `"user"`, which
does not search `.pi/agents`. Ask pi to pass `agentScope: "both"` (or
`"project"`), check that the file has string `name` and `description`
frontmatter fields, and remember discovery walks up to the nearest ancestor
`.pi/agents`.

**Why did a prompt ask about project-local agents?** The project is not trusted
and a dispatch selected a project agent. Review the listed source files; trust
the project in pi to stop the prompt, or pass `confirmProjectAgents: false` in a
trusted context. Headless runs skip the dialog.

**A child failed immediately or is missing an extension.** Children are normal
pi processes: they use your pi config and globally installed extensions, not the
dispatcher's `--extension` flag. Check the error, signal, and stderr evidence in
the failed result or drawer.

**How do I stop a run?** Abort the tool call to cancel all runs in it, or open
`/subagents` and press `k` twice on one run.

**Where is the child session? Can I resume it?** Child sessions use
`--no-session` and are ephemeral; they are not persisted or resumable.

**Can I run several writers at once?** No. Parallel writers race on the shared
working tree; see [Shared-working-tree limitation](#shared-working-tree-limitation).

**`/subagents` says TUI only or shows no runs.** The drawer is available only
in TUI mode and lists runs from the current session (not after a restart).

## Development

Install dependencies once from the repository root:

```bash
pnpm install --frozen-lockfile
```

Then run the package checks:

```bash
pnpm --dir subagent test
pnpm --dir subagent run typecheck
```

Or run everything from the root with `pnpm check` (format, lint, typecheck, all
tests, docs link check). The subagent suite covers agent discovery and
precedence, child running and output truncation, the activity registry, drawer
rendering/keys, and the tool renderers. The live-view design reference is
[`docs/specs/2026-12-13-subagent-live-view-design.md`](../docs/specs/2026-12-13-subagent-live-view-design.md).

## Provenance and license

Vendored from the pi-coding-agent example `extensions/subagent`
(`examples/extensions/subagent` in `@earendil-works/pi-coding-agent` 1.10.0),
then adapted for this repository. Local adaptations include bundled agents,
output truncation, permission-system forwarding, and the live view. MIT
license; see [`LICENSE`](../LICENSE) and
[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md). Security reports go
through [`SECURITY.md`](../SECURITY.md).
