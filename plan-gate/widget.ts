import { MAX_SETTLE_FORCES } from "./gates.ts";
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

/**
 * Multi-line human summary for the /plan-gate command.
 *
 * Active plan → goal, step checklist, requirement checklist (with evidence
 * where present), and the settle-force counter relative to the loop-guard
 * maximum. No active plan → `No active plan.` A disabled gate is always
 * announced with a leading `Gate is OFF.` line.
 */
export function planSummaryText(s: GateState): string {
  const gateOff = s.enabled ? null : "Gate is OFF.";
  if (s.plan === null || s.plan.status !== "active") {
    return gateOff === null ? "No active plan." : `No active plan.\n${gateOff}`;
  }
  const plan = s.plan;
  const lines: string[] = [];
  if (gateOff !== null) lines.push(gateOff);
  lines.push(`Goal: ${plan.goal}`);

  const done = plan.steps.filter(
    (st) => st.status === "done" || st.status === "skipped",
  ).length;
  lines.push(`Steps ${done}/${plan.steps.length}:`);
  for (const step of plan.steps) {
    if (step.status === "done") {
      lines.push(`  ☑ #${step.id} ${step.text}`);
    } else if (step.status === "skipped") {
      lines.push(`  ☑ #${step.id} ${step.text} (skipped)`);
    } else if (step.status === "in_progress") {
      lines.push(`  → #${step.id} ${step.text}`);
    } else {
      lines.push(`  ☐ #${step.id} ${step.text}`);
    }
  }

  const met = plan.requirements.filter((r) => r.status === "met").length;
  lines.push(`Requirements ${met}/${plan.requirements.length}:`);
  for (const req of plan.requirements) {
    if (req.status === "met") {
      lines.push(
        `  ✓ #${req.id} ${req.text}${req.evidence ? ` — ${req.evidence}` : ""}`,
      );
    } else if (req.status === "failed") {
      lines.push(
        `  ✗ #${req.id} ${req.text}${req.evidence ? ` — ${req.evidence}` : ""}`,
      );
    } else {
      lines.push(`  ○ #${req.id} ${req.text}`);
    }
  }

  lines.push(`Settle forces: ${plan.settleForces}/${MAX_SETTLE_FORCES}`);
  return lines.join("\n");
}
