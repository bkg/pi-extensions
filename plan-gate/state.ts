export type StepStatus = "pending" | "in_progress" | "done" | "skipped";
export type ReqStatus = "pending" | "met" | "failed";

export interface Requirement {
  id: number;
  text: string;
  status: ReqStatus;
  evidence?: string;
}

export interface Step {
  id: number;
  text: string;
  status: StepStatus;
}

export interface PlanState {
  goal: string;
  requirements: Requirement[];
  steps: Step[];
  status: "active" | "complete" | "abandoned";
  finishRequested: boolean;
  settleForces: number;
}

export interface GateState {
  plan: PlanState | null;
  exempt: { reason: string } | null;
  enabled: boolean;
}

export function initialGateState(): GateState {
  return { plan: null, exempt: null, enabled: true };
}

function activePlan(s: GateState): PlanState | null {
  return s.plan !== null && s.plan.status === "active" ? s.plan : null;
}

function requireActivePlan(s: GateState): PlanState {
  const plan = activePlan(s);
  if (plan === null) {
    throw new Error('No active plan. Create one with op:"create".');
  }
  return plan;
}

function isBlank(text: string): boolean {
  return typeof text !== "string" || text.trim().length === 0;
}

export function createPlan(
  s: GateState,
  goal: string,
  requirements: string[],
  steps: string[],
): GateState {
  if (isBlank(goal)) {
    throw new Error("goal must be non-empty");
  }
  if (requirements.length < 1) {
    throw new Error("create requires at least 1 requirement");
  }
  if (steps.length < 1) {
    throw new Error("create requires at least 1 step");
  }
  if (requirements.some(isBlank) || steps.some(isBlank)) {
    throw new Error("requirement/step texts must be non-empty");
  }
  const current = activePlan(s);
  if (current !== null) {
    throw new Error(
      `A plan is already active (goal: "${current.goal}"). Abandon it first with op:"abandon", or update it with set_step/set_requirement.`,
    );
  }
  return {
    ...s,
    exempt: null,
    plan: {
      goal,
      requirements: requirements.map((text, i) => ({
        id: i + 1,
        text,
        status: "pending",
      })),
      steps: steps.map((text, i) => ({ id: i + 1, text, status: "pending" })),
      status: "active",
      finishRequested: false,
      settleForces: 0,
    },
  };
}

export function setStepStatus(
  s: GateState,
  id: number,
  status: StepStatus,
): GateState {
  const plan = requireActivePlan(s);
  const index = plan.steps.findIndex((step) => step.id === id);
  if (index === -1) {
    throw new Error(`No step #${id} (valid ids: 1..${plan.steps.length}).`);
  }
  const steps = plan.steps.map((step, i) =>
    i === index ? { ...step, status } : step,
  );
  return { ...s, plan: { ...plan, steps } };
}

export function setRequirementStatus(
  s: GateState,
  id: number,
  status: ReqStatus,
  evidence?: string,
): GateState {
  const plan = requireActivePlan(s);
  const index = plan.requirements.findIndex((req) => req.id === id);
  if (index === -1) {
    throw new Error(
      `No requirement #${id} (valid ids: 1..${plan.requirements.length}).`,
    );
  }
  const evidenceText = typeof evidence === "string" ? evidence.trim() : "";
  if (status === "met" && evidenceText.length === 0) {
    throw new Error(
      'Evidence is required to mark a requirement met: cite the check you ran and its result (e.g. "npm test: 42 passed"), or explicit user confirmation.',
    );
  }
  const requirements = plan.requirements.map((req, i): Requirement => {
    if (i !== index) {
      return req;
    }
    const next: Requirement = { id: req.id, text: req.text, status };
    if (status === "met" || (status === "failed" && evidenceText.length > 0)) {
      next.evidence = evidenceText;
    }
    return next;
  });
  return { ...s, plan: { ...plan, requirements } };
}

export function requestFinish(s: GateState): GateState {
  const plan = requireActivePlan(s);
  return { ...s, plan: { ...plan, finishRequested: true } };
}

export function completePlan(s: GateState): GateState {
  const plan = requireActivePlan(s);
  return { ...s, plan: { ...plan, status: "complete" } };
}

export function abandonPlan(s: GateState, reason: string): GateState {
  const plan = requireActivePlan(s);
  if (isBlank(reason)) {
    throw new Error("abandon requires a non-empty reason");
  }
  return { ...s, plan: { ...plan, status: "abandoned" } };
}

export function declareExempt(s: GateState, reason: string): GateState {
  if (activePlan(s) !== null) {
    throw new Error(
      "Cannot declare exempt while a plan is active. Finish or abandon the plan first.",
    );
  }
  if (isBlank(reason)) {
    throw new Error("exempt requires a non-empty reason");
  }
  return { ...s, exempt: { reason } };
}

export function clearExemption(s: GateState): GateState {
  return { ...s, exempt: null };
}

export function setEnabled(s: GateState, enabled: boolean): GateState {
  return { ...s, enabled };
}

export function noteSettleForced(s: GateState): GateState {
  const plan = requireActivePlan(s);
  return { ...s, plan: { ...plan, settleForces: plan.settleForces + 1 } };
}
