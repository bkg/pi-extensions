# subagent — a pi extension

`subagent` delegates tasks to specialized agents by spawning a separate `pi`
process for each invocation, so delegated work runs in an isolated context
window that does not pollute the dispatching session. Child output is captured
from the child's JSON stream (messages, tool calls, token usage) and surfaced
through the tool result.

## Provenance

Vendored from the pi-coding-agent example `extensions/subagent`
(`examples/extensions/subagent` in the `@earendil-works/pi-coding-agent`
package, 1.10.0), then adapted for this repo. One deliberate adaptation,
confined to the vendored extension itself (`agents.ts`, `agents/*.md`):

1. **Bundled agents.** Four agents ship with the extension in `agents/`:
   `scout`, `planner`, `worker`, `reviewer` (see _Agent scopes_ below for
   precedence). Their frontmatter has **no `model:` line** — every child
   inherits the dispatching session's model, so the configured default just
   works and the bundle never pins an unavailable model. A `tools:` line in an
   agent's frontmatter becomes the child's `--tools` allowlist.

## Modes

The `subagent` tool takes **exactly one** mode per call:

- **single** — `{ agent, task, cwd? }`: one agent, one task.
- **parallel** — `{ tasks: [{ agent, task, cwd? }, ...] }`: run several agents
  concurrently (max 8 tasks, 4 at a time).
- **chain** — `{ chain: [{ agent, task, cwd? }, ...] }`: run agents
  sequentially; `{previous}` in a task is replaced with the prior agent's
  final output (e.g. scout → planner → worker).

Unknown agent names, more than one mode, or too many parallel tasks surface a
tool error listing the available agents.

The workflow templates in `prompts/` (scout→planner→worker etc.) are reference
material for composing chain dispatches; pi does not load them as prompt
templates.

## Agent scopes

`agentScope` selects which agent directories are searched:

- `"user"` (default) — `~/.pi/agent/agents`
- `"project"` — `.pi/agents` in the working directory
- `"both"` — both of the above

The bundled `scout` / `planner` / `worker` / `reviewer` are always offered as
fallback defaults at the **lowest** precedence: a user or project agent of the
same name overrides its bundled counterpart. With a UI, project-local agents
outside an already-trusted project agents directory are confirmed with the
user before first run (`confirmProjectAgents`, default true); headless runs
skip the dialog.

| Agent      | Tools                      | Role                                           |
| ---------- | -------------------------- | ---------------------------------------------- |
| `scout`    | read, grep, find, ls, bash | fast codebase recon, compressed handoff        |
| `planner`  | read, grep, find, ls       | implementation planning from a scout's context |
| `worker`   | all                        | autonomous implementation and file changes     |
| `reviewer` | read, grep, find, ls, bash | read-only quality/security review              |

## Permissions (pi-permission-system)

When [`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system)
is installed globally, each child `pi` process loads it normally and enforces
your policy on its own tool calls. The dispatcher passes
`PI_SUBAGENT_PARENT_SESSION=<parent session id>` to every child, so an `ask`
decision is forwarded to the dispatching session's UI while the child waits.
Nested subagents preserve the inherited marker and keep forwarding to the root
session. A headless parent cannot answer forwarded asks, so those calls are
denied unless auto-approve covers forwarded asks.

Per-agent `permission:` frontmatter is supported: the child's appended system
prompt starts with `<active_agent name="<agent>"></active_agent>`, where `<agent>`
is the agent file's name without `.md`. Rules are read from
`~/.pi/agent/agents/<agent>.md` and `<child cwd>/.pi/agents/<agent>.md`; agent
files found higher up the tree are outside those directories, so their rules
do not apply. The tag also labels forwarded prompts with the requesting agent.

The permission extension must load in the child too: install it globally. The
dispatcher's own `subagent` tool call is governed by the same policy.

## Shared-working-tree limitation

All agents run on the **host working tree**: they are not sandboxed, and a
child's `cwd` defaults to the dispatching session's directory. Children are
regular pi processes: they load your globally installed extensions and do not
inherit `--extension` flags given to the dispatcher. Files created or modified
by one child (or by the dispatcher) are immediately visible to every other
child. There is no merge step and no arbitration of overlapping writes.

Practical consequence: **parallel mode is for exploration and review only** —
multiple `scout`/`planner`/`reviewer` runs are safe because they only read.
Never run writers (e.g. `worker`) in parallel with each other or with the
dispatching session's own edits; sequence write work in single or chain steps
instead.

## Install

From the repository root, for a single session:

```bash
pi --extension ./subagent
```

Permanently:

```bash
pi install ./subagent
```

Then just ask: “use the subagent tool to delegate … to the worker”.

## Testing

Install dependencies once from the repository root (`pnpm install
--frozen-lockfile`), then from this directory:

```bash
pnpm test             # unit suite (agent discovery, bundling, precedence)
pnpm run typecheck    # tsc --noEmit
```
