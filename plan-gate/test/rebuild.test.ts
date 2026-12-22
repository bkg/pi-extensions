import { test } from "node:test";
import assert from "node:assert/strict";
import { initialGateState, createPlan, declareExempt } from "../state.ts";
import { rebuildFromEntries, isValidGateState } from "../rebuild.ts";

const planState = createPlan(initialGateState(), "g", ["r"], ["st"]);
const customEntry = (state: unknown) => ({
  type: "custom",
  customType: "plan-gate",
  data: { state },
});
const toolResultEntry = (state: unknown) => ({
  type: "message",
  message: {
    role: "toolResult",
    toolName: "plan",
    details: { op: "create", state },
  },
});

test("empty and foreign entries → initial state", () => {
  assert.deepEqual(rebuildFromEntries([]), initialGateState());
  assert.deepEqual(
    rebuildFromEntries([{ type: "message", message: { role: "assistant" } }]),
    initialGateState(),
  );
});

test("isValidGateState accepts real states and rejects junk", () => {
  assert.equal(isValidGateState(planState), true);
  assert.equal(isValidGateState(initialGateState()), true);
  assert.equal(isValidGateState(null), false);
  assert.equal(
    isValidGateState({ plan: "nope", exempt: null, enabled: true }),
    false,
  );
  assert.equal(isValidGateState({ exempt: null, enabled: true }), false);
});

test("last valid custom entry wins", () => {
  const exempt = declareExempt(initialGateState(), "typo");
  const entries = [customEntry(planState), customEntry(exempt)];
  assert.deepEqual(rebuildFromEntries(entries), exempt);
});

test("tool result details used when no custom entry (post-compaction fallback)", () => {
  assert.deepEqual(rebuildFromEntries([toolResultEntry(planState)]), planState);
});

test("later candidate wins across the two sources", () => {
  const exempt = declareExempt(initialGateState(), "typo");
  // custom entry (older) then tool result (newer) → tool result state
  assert.deepEqual(
    rebuildFromEntries([customEntry(exempt), toolResultEntry(planState)]),
    planState,
  );
  // tool result (older) then custom entry (newer) → custom entry state
  assert.deepEqual(
    rebuildFromEntries([toolResultEntry(planState), customEntry(exempt)]),
    exempt,
  );
});

test("corrupt snapshots are skipped, falling back to older valid ones or initial", () => {
  const entries = [customEntry(planState), customEntry({ garbage: true })];
  assert.deepEqual(rebuildFromEntries(entries), planState);
  assert.deepEqual(
    rebuildFromEntries([toolResultEntry({ garbage: true })]),
    initialGateState(),
  );
});

test("warning-only entries (data.warning, no state) are ignored", () => {
  const entries = [
    customEntry(planState),
    { type: "custom", customType: "plan-gate", data: { warning: "w" } },
  ];
  assert.deepEqual(rebuildFromEntries(entries), planState);
});
