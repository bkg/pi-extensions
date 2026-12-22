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
  const currentText =
    current === undefined ? "none" : `#${current.id} ${current.text}`;

  const pendingRequirements = plan.requirements.filter(
    (req) => req.status === "pending",
  );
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

/**
 * Prune stale plan-gate custom messages out of the outgoing context.
 *
 * Pi runs `transformContext` (the `context` event) BEFORE `convertToLlm`, so
 * this handler sees the transcript's custom messages verbatim — including the
 * ones this extension put there deliberately for the model:
 *
 * - `plan-gate-status` is dropped outright. The handler re-injects a fresh
 *   status every request; keeping an old copy would accumulate one message per
 *   request. (Status messages are never persisted, so this is belt-and-braces.)
 * - `plan-gate-guideline` is deduped to its LATEST copy. The guideline is
 *   persisted per prompt (`before_agent_start`), so without deduping one copy
 *   per prompt would accumulate; the latest copy is the live one.
 * - Everything else stays — this extension's other custom types are
 *   model-visible content, in particular `plan-gate-verify` (the settle gate's
 *   forced-verification instructions must reach the model on every forced
 *   pass).
 *
 * The `?.` guards make stray null elements inert (skip, don't throw).
 */
export function prunePlanGateMessages<T extends { customType?: string }>(
  messages: T[],
): T[] {
  let lastGuidelineIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.customType === GUIDELINE_CUSTOM_TYPE) {
      lastGuidelineIndex = i;
      break;
    }
  }
  return messages.filter((m, index) => {
    if (m?.customType === STATUS_CUSTOM_TYPE) return false; // re-injected fresh each request
    if (
      m?.customType === GUIDELINE_CUSTOM_TYPE &&
      index !== lastGuidelineIndex
    ) {
      return false; // guideline dedupe: only the latest copy stays
    }
    return true; // verify, status replies, and any other plan-gate messages are model-visible
  });
}
