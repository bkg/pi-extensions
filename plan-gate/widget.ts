import type { GateState } from "./state.ts";

/**
 * Footer status line for the plan-gate extension.
 *
 * - Active plan → compact progress: `plan: steps <d>/<t> · reqs <m>/<r>`
 *   (steps done includes skipped, matching inject.ts's status message; `m` =
 *   met requirements, `r` = total requirements).
 * - Exemption with no plan → `plan-gate: exempt (<reason>)`.
 * - Otherwise → undefined (no status entry shown).
 */
export function statusText(s: GateState): string | undefined {
  if (s.plan !== null && s.plan.status === "active") {
    const done = s.plan.steps.filter(
      (st) => st.status === "done" || st.status === "skipped",
    ).length;
    const met = s.plan.requirements.filter((r) => r.status === "met").length;
    return `plan: steps ${done}/${s.plan.steps.length} · reqs ${met}/${s.plan.requirements.length}`;
  }
  if (s.plan === null && s.exempt !== null) {
    return `plan-gate: exempt (${s.exempt.reason})`;
  }
  return undefined;
}
