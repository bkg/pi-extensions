import type { GateState, PlanState } from "./state.ts";

export interface InjectedMessage {
  customType: string;
  content: string;
  display: boolean;
}

export const GUIDELINE_CUSTOM_TYPE = "plan-gate-guideline";
export const STATUS_CUSTOM_TYPE = "plan-gate-status";

const GUIDELINE_CONTENT =
  '[plan-gate] This session enforces plan-first editing. For any non-trivial task (multi-step, multiple files, or judgment calls), call the plan tool with op:"create" (goal, verifiable requirements, ordered steps) BEFORE your first edit or write — editing is blocked until you do. If this task is genuinely trivial (single-step, one file, no judgment required), call plan with op:"exempt" and a short reason instead. When a subagent tool is available, delegate substantial independent work items (exploration, well-scoped implementation steps) to it; delegated work runs ungated in its own context.';

function activePlan(s: GateState): PlanState | null {
  return s.plan !== null && s.plan.status === "active" ? s.plan : null;
}

export function buildGuidelineMessage(): InjectedMessage {
  return {
    customType: GUIDELINE_CUSTOM_TYPE,
    content: GUIDELINE_CONTENT,
    display: false,
  };
}

export function buildStatusMessage(s: GateState): InjectedMessage | null {
  const plan = activePlan(s);
  if (plan === null) {
    return null;
  }

  const doneCount = plan.steps.filter(
    (step) => step.status === "done" || step.status === "skipped",
  ).length;
  const current =
    plan.steps.find((step) => step.status === "in_progress") ??
    plan.steps.find((step) => step.status === "pending");
  const currentText = current === undefined ? "none" : `#${current.id} ${current.text}`;

  const pendingRequirements = plan.requirements.filter((req) => req.status === "pending");
  const requirementLines =
    pendingRequirements.length === 0
      ? "- (none)"
      : pendingRequirements.map((req) => `- #${req.id} ${req.text}`).join("\n");

  const content = [
    `[plan-gate status] Goal: ${plan.goal}`,
    `Steps: ${doneCount}/${plan.steps.length} done. Current: ${currentText}`,
    "Requirements pending:",
    requirementLines,
  ].join("\n");

  return {
    customType: STATUS_CUSTOM_TYPE,
    content,
    display: false,
  };
}

export function isPlanGateMessage(m: { customType?: string }): boolean {
  return typeof m.customType === "string" && m.customType.startsWith("plan-gate-");
}

export function stripPlanGateMessages<T extends { customType?: string }>(messages: T[]): T[] {
  return messages.filter((m) => !isPlanGateMessage(m));
}
