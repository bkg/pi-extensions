# HANDOFF — plan-gate SDD execution (session interrupted)

**Repo:** /work, branch `plan-gate-impl` (master = docs only). **Date:** 2026-10-07.
**Project:** two pi extensions — `/work/plan-gate/` (enforced plan-first editing) and `/work/subagent/` (delegation, vendored from pi's `subagent/` example).
**Spec:** `docs/superpowers/specs/2026-10-02-plan-gate-design.md` · **Plan (10 tasks):** `docs/superpowers/plans/2026-10-02-plan-gate.md`

## SDD workspace (ledger is the source of truth)
`/work/.superpowers/sdd/2026-10-02-plan-gate/` — `progress.md` (ledger), `task-N-brief.md`, `task-N-dispatch.md`, `task-N-report.md`, `task-N-review-dispatch.md`, `review-<base>..<head>.diff`.

Resume by reading the ledger first line (names this plan) → skip tasks with `complete` lines → resume mid-loop task at its fix round.

## Status (verify against ledger)

- **Tasks 1–5: complete, review clean** (state machine, gate decisions, rebuild, inject builders, plan tool). 34 unit tests passing; tsc clean.
  - Commits: 572bfd3 (T1) · 40f3df8+246f959 (T2) · d64e9e7 (T3) · 82ca0a5 (T4) · 77e8c18+fab6868 (T5, one Important finding fixed + re-reviewed ADDRESSED).
- **Task 6: HALF-DONE, interrupted.** `plan-gate/index.ts` (7.1KB) + `widget.ts` (1KB) exist ON DISK, UNCOMMITTED. Unknown whether they compile/pass smoke. **BASE for Task 6's review package: fab6868.**
- **Tasks 7–10: not started** (settle gate wiring + command + renderers; e2e harness; subagent vendoring; subagent e2e + READMEs).

## Exact next steps

1. Re-dispatch Task 6 completion (fresh implementer, one-shot): "a prior attempt created plan-gate/index.ts and widget.ts but was interrupted before typecheck/commit/report — verify against task-6-brief.md, complete what's missing, typecheck + unit suite + smoke (`cd /tmp && timeout 120 pi --extension /work/plan-gate --mode json 'say hi'`), commit per brief, write task-6-report.md". Dispatch prompt pattern: template at `task-6-dispatch.md` (read it fully — it carries interfaces, env notes, contract points).
2. Review package: `bash /home/brian/.pi/agent/git/github.com/obra/superpowers/skills/subagent-driven-development/scripts/review-package /work/docs/superpowers/plans/2026-10-02-plan-gate.md fab6868 <new-HEAD>` → reviewer dispatch (adapt `task-5-review-dispatch.md` paths) → fix loop (max 5 rounds) → ledger `Task N: complete (commits <base>..<head>, review clean)`.
3. Tasks 7→10 same loop. Task briefs: `bash /home/brian/.pi/agent/git/github.com/obra/superpowers/skills/subagent-driven-development/scripts/task-brief <PLAN> <N>`.
4. After Task 10: final whole-branch review (`review-package <PLAN> dd5de89... actually merge-base master..HEAD`, strongest model), one fix wave + scoped re-review, then `finishing-a-development-branch`.

## Dispatch mechanics (how subagents run here)

`cd /work && timeout 1200 pi --no-session --no-extensions -p --provider <p> --model <m> "$(cat <dispatch.md>)" 2>&1 | tail -N; echo exit=${PIPESTATUS[0]}`
- `--no-session` = ephemeral; `--no-extensions` = bypasses interactive-only pi-permission-system + user packages so implementers can run npm/tsc/git (user-approved ruling; their config untouched).
- One-shot: implementer cannot be asked questions mid-run — template's "ask now" = report NEEDS_CONTEXT/BLOCKED instead of guessing.
- Implementers NEVER dispatch subagents; review comes from the controller (user enforced this once — see rulings).

## Model assignments (user-confirmed; AA Intelligence Index, artificialanalysis.ai)

- Transcription implementers (T1–T5): `opencode-go/deepseek-v4-flash` (AA II 34) — DONE, worked well.
- Wiring/harness implementers (T6–T10): `opencode-go/glm-5.3-flash` (AA II 42).
- **Task reviewers + re-reviewers: `opencode-go/mimo-v2.6-pro`** (user overrode kimi-k3 mid-run — honor this).
- Final whole-branch review: `github-copilot/claude-sonnet-5.5` (AA II 56, most capable available).
- Full sourced ranking table is in the ledger (`progress.md`, "Setup rulings").

## Environment quirks

- **pnpm, not npm** (user settings npmCommand=pnpm; npm absent). Tests: `node --import tsx --test test/*.test.ts` from /work/plan-gate — `pnpm exec`/`pnpm test` break on the box's global 7-day release-age policy (`--config.minimumReleaseAge=0` unblocks install if needed). Typecheck: `./node_modules/.bin/tsc --noEmit`.
- pi installed at ~/.local/share/pnpm/bin/pi (v1.0.4); default provider opencode-go/glm-5.3-flash; providers: opencode-go (funded), github-copilot (funded), opencode (NO funds — all claude-* there fail).
- /work/.gitignore committed (e91ae84): node_modules/, .pnpm-store/, .superpowers/, *.log.
- pi's reference examples live at: `/home/brian/.local/share/pnpm/store/v11/links/@earendil-works/pi-coding-agent/1.0.0/a95b951f4ec2624f770b3bd98fc6e9216b48c9f86337e146c6ffc3bbc614d18b/node_modules/@earendil-works/pi-coding-agent/examples/extensions/` (plan-mode/, todo.ts, subagent/, jev-router.ts) and docs/ beside them.

## Rulings made (all also in ledger)

1. Branch `plan-gate-impl` in /work directly, no worktree — plan pins absolute paths /work/plan-gate, /work/subagent.
2. Subagent dispatches use `pi --no-session --no-extensions -p` (bypass interactive-only permission gate for child runs; user config untouched).
3. Model assignments by AA Intelligence Index (table in ledger); reviewers → mimo-v2.6-pro (user override).
4. One-shot dispatches; NEEDS_CONTEXT/BLOCKED replaces mid-task questions.
5. Task 2: spec §8 loop-guard prose off-by-one corrected to `settleForces >= 2` (commit dd5de89) — matches G5's "up to 2 verification passes".
6. Task 2: auto-generated pnpm-lock.yaml chore commit excluded from its review package (55KB would truncate reviewer's 50KB read).
7. Edit gate stays closed while plan is complete/abandoned (next task needs a new plan or exempt) — intended behavior; carry into Task 6/8 wiring awareness.

## Deferred minors (final review triages)

- Corrupted unknown ReqStatus treated as resolved (fail-open) in gates.ts.
- rebuild.ts:70 unreachable defensive branch; NaN passes settleForces check.
- inject.ts duplicates state.ts's private activePlan helper; strip throws on null array elements.
- `set_requirement` non-met summary wording (`Requirement #<id> → <status>.`) needs ratification.
