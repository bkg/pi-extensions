import type { GateState, Requirement } from "./state.ts";

export const GATED_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

export const MAX_SETTLE_FORCES = 2;

export type SettleDecision =
  | { action: "allow" } // no gate, or loop-guard tripped / cannot continue
  | { action: "complete" } // all requirements resolved → caller completes the plan
  | { action: "force"; message: string }
  | { action: "defer"; warning: string }; // loop-guard or !canContinue

const BLOCK_REASON =
  'plan-gate: this task has no active plan, so editing is blocked. Call the plan tool with op:"create" (goal, requirements, steps) before editing, or op:"exempt" with a short reason if the task is genuinely trivial (single-step, one file, no judgment required).';

const VERIFY_FOOTER =
  'Verify each one: run the actual check (tests, build, manual inspection), then call plan op:"set_requirement" with status:"met" and evidence citing the command and result. If a requirement turned out wrong, mark it "failed" with evidence explaining why.';

function isActivePlan(s: GateState): boolean {
  return s.plan !== null && s.plan.status === "active";
}

function hasEvidence(r: Requirement): boolean {
  return typeof r.evidence === "string" && r.evidence.trim().length > 0;
}

function requirementLines(reqs: Requirement[]): string {
  return reqs
    .map((r) => `- #${r.id} ${r.text} (status: ${r.status})`)
    .join("\n");
}

export function shouldBlockEdit(
  s: GateState,
  toolName: string,
  isNested: boolean,
): { block: boolean; reason?: string } {
  if (
    !s.enabled ||
    !GATED_TOOLS.has(toolName) ||
    isNested ||
    isActivePlan(s) ||
    s.exempt !== null
  ) {
    return { block: false };
  }
  return { block: true, reason: BLOCK_REASON };
}

export function unresolvedRequirements(s: GateState): Requirement[] {
  if (s.plan === null) {
    return [];
  }
  return s.plan.requirements.filter(
    (r) => r.status === "pending" || (r.status === "met" && !hasEvidence(r)),
  );
}

export function settleDecision(
  s: GateState,
  canContinue: boolean,
): SettleDecision {
  if (!s.enabled || s.plan === null || s.plan.status !== "active") {
    return { action: "allow" };
  }
  const unresolved = unresolvedRequirements(s);
  if (unresolved.length === 0) {
    return { action: "complete" };
  }
  if (s.plan.settleForces >= MAX_SETTLE_FORCES || !canContinue) {
    return {
      action: "defer",
      warning:
        `[plan-gate] giving up forcing verification after ${s.plan.settleForces} forced passes (or continuation unavailable). Unresolved requirements:\n` +
        requirementLines(unresolved),
    };
  }
  const prefix = s.plan.finishRequested
    ? "[plan-gate] You requested finish, but these requirements are still unresolved:"
    : "[plan-gate] The plan's requirements are not all verified yet:";
  return {
    action: "force",
    message: `${prefix}\n${requirementLines(unresolved)}\n${VERIFY_FOOTER}`,
  };
}
