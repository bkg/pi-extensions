import { type GateState, initialGateState } from "./state.ts";

export interface RebuildEntry {
  type: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; toolName?: string; details?: unknown };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isRequirement(v: unknown): boolean {
  if (!isObject(v)) return false;
  if (typeof v.id !== "number" || typeof v.text !== "string") return false;
  if (v.status !== "pending" && v.status !== "met" && v.status !== "failed")
    return false;
  if (v.evidence !== undefined && typeof v.evidence !== "string") return false;
  return true;
}

function isStep(v: unknown): boolean {
  if (!isObject(v)) return false;
  if (typeof v.id !== "number" || typeof v.text !== "string") return false;
  if (
    v.status !== "pending" &&
    v.status !== "in_progress" &&
    v.status !== "done" &&
    v.status !== "skipped"
  ) {
    return false;
  }
  return true;
}

function isPlanState(v: unknown): boolean {
  if (!isObject(v)) return false;
  if (typeof v.goal !== "string") return false;
  if (!Array.isArray(v.requirements) || !v.requirements.every(isRequirement))
    return false;
  if (!Array.isArray(v.steps) || !v.steps.every(isStep)) return false;
  if (
    v.status !== "active" &&
    v.status !== "complete" &&
    v.status !== "abandoned"
  )
    return false;
  if (typeof v.finishRequested !== "boolean") return false;
  if (typeof v.settleForces !== "number") return false;
  return true;
}

export function isValidGateState(v: unknown): v is GateState {
  if (!isObject(v)) return false;
  if (v.plan !== null && !isPlanState(v.plan)) return false;
  if (v.exempt !== null) {
    if (!isObject(v.exempt) || typeof v.exempt.reason !== "string")
      return false;
  }
  if (typeof v.enabled !== "boolean") return false;
  return true;
}

function stateFromCustomEntry(entry: RebuildEntry): GateState | null {
  if (entry.type !== "custom" || entry.customType !== "plan-gate") return null;
  if (!isObject(entry.data)) return null;
  return isValidGateState(entry.data.state) ? entry.data.state : null;
}

function stateFromToolResultEntry(entry: RebuildEntry): GateState | null {
  if (entry.type !== "message") return null;
  const message = entry.message;
  if (
    !isObject(message) ||
    message.role !== "toolResult" ||
    message.toolName !== "plan"
  )
    return null;
  if (!isObject(message.details)) return null;
  return isValidGateState(message.details.state) ? message.details.state : null;
}

export function rebuildFromEntries(entries: RebuildEntry[]): GateState {
  let latest: GateState | null = null;
  let latestIndex = -1;
  entries.forEach((entry, index) => {
    if (index <= latestIndex || !isObject(entry)) return;
    const state =
      stateFromCustomEntry(entry) ?? stateFromToolResultEntry(entry);
    if (state !== null) {
      latest = state;
      latestIndex = index;
    }
  });
  return latest ?? initialGateState();
}
