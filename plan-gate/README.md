# plan-gate — a pi extension

`plan-gate` makes pi plan before it edits: non-trivial tasks must create a plan
(and verify its requirements) before any `edit`/`write` runs, trivial tasks can
declare an exemption instead, and the plan lives on in the session — it is
rebuilt from the session log, and survives branch switches.

## Install

For a single session:

```bash
pi --extension /path/to/plan-gate
```

Permanently, copy or symlink this directory into your agent extensions dir:

```bash
ln -s /path/to/plan-gate ~/.pi/agent/extensions/plan-gate
```

Set `PLAN_GATE_DISABLED=1` to start pi with the gate off (the user's global
kill switch; subagent sets it for children that must run ungated). Subagent
children are also spawned with `--no-extensions`, so they never load the
user's globally installed packages — the variable is belt-and-braces there,
pinning the no-gating contract for anyone who re-includes plan-gate. See the
subagent README for the full `--no-extensions` consequences.

## The three gates

- **Edit gate** — `edit`/`write` tool calls are blocked (with an explanatory
  error) until a plan is created with the `plan` tool, or an exemption is
  declared; the block reason tells the model exactly how to proceed.
- **Settle gate** — when an agent run ends with plan requirements still
  unverified, the extension injects `plan-gate-verify` messages to force up to
  `MAX_SETTLE_FORCES` (2) verification passes; beyond that it gives up with a
  persisted `plan-gate` warning entry rather than looping forever.
- **Exemption expiry** — an `exempt` declaration is good for the current
  request only; it expires on the next genuine user message.

## The `/plan-gate` command

- `/plan-gate` — print the current plan summary (goal, steps, requirements,
  settle forces), or `No active plan.`
- `/plan-gate on` / `/plan-gate off` — enable or disable gating at runtime.

## Testing

```bash
pnpm test             # unit suite (pure modules: state, gates, tools, inject, rebuild)
pnpm run typecheck    # tsc --noEmit
pnpm run e2e          # end-to-end: spawns real `pi --mode json` runs (needs a configured provider)
```

The E2E harness (`test/e2e.mjs`, plain node, no deps) runs six scenarios
against fresh sandbox directories: plan-before-edit, trivial-exempt,
settle-gate forced verification, the loop guard bounding forced passes,
subagent delegation (scenario 5 — loads the sibling `../subagent` extension
too: a read-only scout delegation, then plan → worker child writes the file
ungated → verify → finish — see the subagent README), and the
unplanned-write-blocked pin (scenario 6, the spec §14.1 block path). Without a
configured provider it prints a reason and exits 0 (graceful skip).
`PLAN_GATE_E2E_KEEP=1` keeps the per-scenario sandbox directories (raw JSONL
logs) around for inspection, and `node test/e2e.mjs 5` runs one scenario by
number (out-of-range inputs error with usage).

## Accepted limitation

`bash` is not gated — a model can still shell out (`cat >`, `sed -i`, …) while
a plan is pending. Gating only covers the `edit` and `write` tools.
