import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  abandonPlan,
  createPlan,
  declareExempt,
  requestFinish,
  setRequirementStatus,
  setStepStatus,
  type GateState,
  type ReqStatus,
  type Requirement,
  type StepStatus,
} from "./state.ts";

export const PLAN_OPS = [
  "create",
  "set_step",
  "set_requirement",
  "finish",
  "abandon",
  "exempt",
] as const;

export const PlanParams = Type.Object({
  op: StringEnum(PLAN_OPS),
  goal: Type.Optional(Type.String({ description: "Goal (create)" })),
  requirements: Type.Optional(
    Type.Array(Type.String(), {
      description: "Verifiable requirement texts (create)",
    }),
  ),
  steps: Type.Optional(
    Type.Array(Type.String(), { description: "Ordered step texts (create)" }),
  ),
  id: Type.Optional(
    Type.Number({ description: "Requirement/step id (set_*)" }),
  ),
  status: Type.Optional(
    StringEnum(["pending", "in_progress", "done", "skipped", "met", "failed"]),
  ),
  evidence: Type.Optional(
    Type.String({ description: "Required when marking a requirement met" }),
  ),
  reason: Type.Optional(
    Type.String({ description: "Reason (abandon/exempt)" }),
  ),
});

export const PLAN_TOOL_DESCRIPTION =
  "Manage the working plan. Ops: create (goal, requirements[], steps[]) — required before editing on non-trivial tasks; set_step (id, status); set_requirement (id, status, evidence when met); finish — signal the plan's work is done (requirements must still be verified); abandon (reason); exempt (reason) — declare the current request trivial, expires on the next user message. Call plan in its own step (not batched with edit/write — the gate blocks batched writes).";

export interface PlanParamsType {
  op: (typeof PLAN_OPS)[number];
  goal?: string;
  requirements?: string[];
  steps?: string[];
  id?: number;
  status?: StepStatus | ReqStatus;
  evidence?: string;
  reason?: string;
}

export interface PlanOpResult {
  next: GateState;
  summary: string;
}

function hasEvidence(r: Requirement): boolean {
  return typeof r.evidence === "string" && r.evidence.trim().length > 0;
}

// Mirrors gates.ts's canonical `unresolvedRequirements` predicate (replicated
// because tools.ts must not import gates.ts): pending, or met without evidence.
function isUnresolved(r: Requirement): boolean {
  return r.status === "pending" || (r.status === "met" && !hasEvidence(r));
}

export function executePlanOp(
  state: GateState,
  params: PlanParamsType,
): PlanOpResult {
  switch (params.op) {
    case "create": {
      if (
        params.goal === undefined ||
        params.requirements === undefined ||
        params.steps === undefined
      ) {
        const missing = [
          ...(params.goal === undefined ? ["goal"] : []),
          ...(params.requirements === undefined ? ["requirements"] : []),
          ...(params.steps === undefined ? ["steps"] : []),
        ];
        throw new Error(`op:"create" requires ${missing.join(", ")}`);
      }
      const next = createPlan(
        state,
        params.goal,
        params.requirements,
        params.steps,
      );
      return {
        next,
        summary: `Plan created: "${params.goal}" — ${params.requirements.length} requirements, ${params.steps.length} steps. Editing is now unblocked.`,
      };
    }

    case "set_step": {
      if (params.id === undefined || params.status === undefined) {
        const missing = [
          ...(params.id === undefined ? ["id"] : []),
          ...(params.status === undefined ? ["status"] : []),
        ];
        throw new Error(`op:"set_step" requires ${missing.join(", ")}`);
      }
      if (params.status === "met" || params.status === "failed") {
        throw new Error(
          '"met"/"failed" are requirement statuses, not step statuses',
        );
      }
      const next = setStepStatus(state, params.id, params.status);
      return { next, summary: `Step #${params.id} → ${params.status}.` };
    }

    case "set_requirement": {
      if (params.id === undefined || params.status === undefined) {
        const missing = [
          ...(params.id === undefined ? ["id"] : []),
          ...(params.status === undefined ? ["status"] : []),
        ];
        throw new Error(`op:"set_requirement" requires ${missing.join(", ")}`);
      }
      if (
        params.status === "in_progress" ||
        params.status === "done" ||
        params.status === "skipped"
      ) {
        throw new Error(
          `"${params.status}" is a step status, not a requirement status`,
        );
      }
      const next = setRequirementStatus(
        state,
        params.id,
        params.status,
        params.evidence,
      );
      const summary =
        params.status === "met"
          ? `Requirement #${params.id} marked met (evidence: "${params.evidence}").`
          : `Requirement #${params.id} → ${params.status}.`;
      return { next, summary };
    }

    case "finish": {
      const next = requestFinish(state);
      const unresolved =
        next.plan?.requirements.filter(isUnresolved).length ?? 0;
      const summary =
        unresolved === 0
          ? "Finish requested. All requirements resolved."
          : `Finish requested. Verification of ${unresolved} unresolved requirement(s) is still required before this run can end.`;
      return { next, summary };
    }

    case "abandon": {
      if (params.reason === undefined) {
        throw new Error('op:"abandon" requires reason');
      }
      const next = abandonPlan(state, params.reason);
      return { next, summary: `Plan abandoned (${params.reason}).` };
    }

    case "exempt": {
      if (params.reason === undefined) {
        throw new Error('op:"exempt" requires reason');
      }
      const next = declareExempt(state, params.reason);
      return {
        next,
        summary: `Exemption recorded: "${params.reason}". Editing is unblocked for this request only.`,
      };
    }

    default:
      throw new Error(`Unknown op: ${params.op}`);
  }
}
