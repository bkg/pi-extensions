# Two pi extensions: plan-gate + subagent

This tree holds the plan-gate project's two extensions, meant to be loaded
together:

| Directory | What it is |
| --- | --- |
| [`plan-gate/`](plan-gate/) | enforced plan-first editing: non-trivial tasks must create a plan with the `plan` tool before any `edit`/`write` runs; trivial tasks declare an exemption; the settle gate forces requirement verification before a run ends; the plan survives branch switches (rebuilt from the session). |
| [`subagent/`](subagent/) | task delegation: spawns isolated `pi` child processes for `scout`/`planner`/`worker`/`reviewer` agents (bundled at lowest precedence), dispatching in single, parallel, or chain mode. |

## Install (both extensions)

Load both by repeating the `--extension`/`-e` flag:

```bash
pi --extension /work/plan-gate --extension /work/subagent
```

Or install them permanently by symlinking both into your agent extensions dir:

```bash
ln -s /work/plan-gate ~/.pi/agent/extensions/plan-gate
ln -s /work/subagent ~/.pi/agent/extensions/subagent
```

## How they interact

- **The guideline teaches delegation.** While no plan is active, plan-gate
  injects a guideline that tells the model to plan before editing *and* to
  delegate substantial independent work items (exploration, well-scoped
  implementation steps) to the subagent tool when available.
- **Children run ungated.** The subagent tool spawns every child with
  `PLAN_GATE_DISABLED=1`; plan-gate's kill switch turns the edit/write gate off
  inside children. A delegated worker can create or modify files without the
  gate's "no active plan" block — the gate never trips inside a child. (If you
  ever see that block text in a child's output, that is a bug: report it.)
- **The dispatcher still owns the plan.** Gating is per-session: the plan is
  created and requirements verified in the dispatching session (plan-gate's
  settle gate — Gate 3 — forces verification of every requirement before the
  run can end), no matter which session actually did the work. Delegation
  moves the doing, not the accountability.
- **Consequence for parallelism.** Children bypass the gate and share the
  host working tree, so nothing serializes two concurrent writers. Parallel
  mode is exploration/review only; sequence write work in single or chain
  steps. (Also note plan-gate does not gate `bash`.)

## Tests

Each extension is a self-contained package with its own suite:

```bash
cd plan-gate && pnpm test             # unit suite (state, gates, tools, inject, rebuild)
cd plan-gate && pnpm run typecheck
cd plan-gate && pnpm run e2e          # real pi runs against sandbox dirs (needs a provider; skips gracefully without one)

cd subagent && pnpm test              # unit suite (agent discovery, bundling, precedence)
cd subagent && pnpm run typecheck
```

The plan-gate e2e harness (`plan-gate/test/e2e.mjs`, plain node, no deps) runs
five scenarios: plan-before-edit, trivial-exempt, settle-gate forced
verification, the loop guard, and (scenario 5) subagent delegation with both
extensions loaded — a read-only scout delegation and an implementation
delegation through the gate. `node test/e2e.mjs 5` runs only scenario 5;
`PLAN_GATE_E2E_KEEP=1` keeps sandboxes and raw JSONL logs for inspection.
