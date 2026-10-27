# Three pi extensions: plan-gate, subagent, web-search

This tree holds three pi extension packages. The plan-gate pair is meant to be
loaded together; `web-search` is independent.

| Directory | What it is |
| --- | --- |
| [`plan-gate/`](plan-gate/) | enforced plan-first editing: non-trivial tasks must create a plan with the `plan` tool before any `edit`/`write` runs; trivial tasks declare an exemption; the settle gate forces requirement verification before a run ends; the plan survives branch switches (rebuilt from the session). |
| [`subagent/`](subagent/) | task delegation: spawns isolated `pi` child processes for `scout`/`planner`/`worker`/`reviewer` agents (bundled at lowest precedence), dispatching in single, parallel, or chain mode. |
| [`web-search/`](web-search/) | keyless web tools: `web_search` (Exa free search, Bing RSS fallback) and `web_fetch` (Jina Reader markdown), with model-facing results wrapped as untrusted data. |

## Install

Load the plan-gate pair by repeating the `--extension`/`-e` flag:

```bash
pi --extension /work/plan-gate --extension /work/subagent
```

Or install the pair permanently by symlinking both into your agent extensions dir:

```bash
ln -s /work/plan-gate ~/.pi/agent/extensions/plan-gate
ln -s /work/subagent ~/.pi/agent/extensions/subagent
```

`web-search` is independent. Load it with `--extension /work/web-search`, or
follow [its README](web-search/README.md) for permanent install, permissions,
and rollback.

## How they interact

- **The guideline teaches delegation.** While no plan is active, plan-gate
  injects a guideline that tells the model to plan before editing *and* to
  delegate substantial independent work items (exploration, well-scoped
  implementation steps) to the subagent tool when available.
- **Children run ungated and load no extensions.** The subagent tool spawns
  every child with `--no-extensions` (plus `PLAN_GATE_DISABLED=1`, which
  plan-gate's kill switch honors). Children therefore run without any of the
  user's installed pi packages; a delegated worker can create or modify files
  without the gate's "no active plan" block. Gating them would double-plan
  (spec §10) — and the dispatcher still verifies the plan's requirements
  afterwards, so delegation moves the doing, not the accountability.
- **What `--no-extensions` means for you.** Children run with no extension
  sandbox inside your project directory:
  - Your permission/sandbox extensions do not govern children. A delegated
    `worker` has ungoverned `bash` and `write` once the `subagent` call
    itself is approved — review the dispatch prompt, not just the tool call.
  - Extension-provided providers, MCP servers, and tools are unavailable in
    children. Model/thinking/tool selection comes only from the spawn args
    (`--model`, `--thinking`, `--tools`) and the dispatching session's config.
  - The `subagent` tool itself is not gated by plan-gate (spec §10): a model
    could delegate implementation without a plan. Accepted — Gate 3 still
    forces requirement verification before the run ends.
  - `subagent/prompts/` ships unregistered: those workflow templates are
    reference material for composing scout→planner→worker chains; pi does
    not load them as prompt templates.
- **plan-gate's kill switch is belt-and-braces.** `PLAN_GATE_DISABLED=1` (the
  user's global kill switch) normally turns the gate off; with
  `--no-extensions` no extension loads in children at all, so the variable
  pins the no-gating contract instead of actively disabling anything.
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

cd web-search && pnpm install         # once
cd web-search && pnpm test            # unit suite (fixtures, no network)
cd web-search && pnpm run typecheck
cd web-search && LIVE=1 pnpm test     # opt-in live tests (network)
```

The plan-gate e2e harness (`plan-gate/test/e2e.mjs`, plain node, no deps) runs
six scenarios: plan-before-edit (scenario 1), trivial-exempt (scenario 2),
settle-gate forced verification (scenario 3), the loop guard (scenario 4),
subagent delegation with both extensions loaded (scenario 5 — a read-only
scout delegation and an implementation delegation through the gate), and the
unplanned-write-blocked pin (scenario 6). `node test/e2e.mjs 5` runs only
scenario 5; an invalid scenario number exits 1 with usage.
`PLAN_GATE_E2E_KEEP=1` keeps sandboxes and raw JSONL logs for inspection.
