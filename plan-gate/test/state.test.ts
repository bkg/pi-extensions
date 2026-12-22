import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initialGateState,
  createPlan,
  setRequirementStatus,
  setStepStatus,
  requestFinish,
  completePlan,
  abandonPlan,
  declareExempt,
  clearExemption,
  setEnabled,
  noteSettleForced,
} from "../state.ts";

test("createPlan builds an active plan with sequential ids and clears exemption", () => {
  const s0 = declareExempt(initialGateState(), "trivial task");
  const s = createPlan(
    s0,
    "Ship feature",
    ["tests pass", "docs updated"],
    ["write code", "run tests"],
  );
  assert.equal(s.plan?.status, "active");
  assert.deepEqual(
    s.plan?.requirements.map((r) => [r.id, r.text, r.status]),
    [
      [1, "tests pass", "pending"],
      [2, "docs updated", "pending"],
    ],
  );
  assert.deepEqual(
    s.plan?.steps.map((st) => [st.id, st.status]),
    [
      [1, "pending"],
      [2, "pending"],
    ],
  );
  assert.equal(s.plan?.finishRequested, false);
  assert.equal(s.plan?.settleForces, 0);
  assert.equal(s.exempt, null);
});

test("createPlan rejects empty goal, empty lists, and blank texts", () => {
  assert.throws(
    () => createPlan(initialGateState(), "  ", ["r"], ["s"]),
    /goal must be non-empty/,
  );
  assert.throws(
    () => createPlan(initialGateState(), "g", [], ["s"]),
    /at least 1 requirement/,
  );
  assert.throws(
    () => createPlan(initialGateState(), "g", ["r"], []),
    /at least 1 step/,
  );
  assert.throws(
    () => createPlan(initialGateState(), "g", [" "], ["s"]),
    /must be non-empty/,
  );
});

test("createPlan rejects while a plan is active and names the recovery", () => {
  const s = createPlan(initialGateState(), "g", ["r"], ["st"]);
  assert.throws(
    () => createPlan(s, "g2", ["r"], ["st"]),
    /already active.*abandon/i,
  );
});

test("setRequirementStatus met requires evidence; failed does not", () => {
  const s = createPlan(initialGateState(), "g", ["r1", "r2"], ["st"]);
  assert.throws(
    () => setRequirementStatus(s, 1, "met"),
    /Evidence is required/,
  );
  assert.throws(
    () => setRequirementStatus(s, 1, "met", "  "),
    /Evidence is required/,
  );
  const s2 = setRequirementStatus(s, 1, "met", "npm test: 42 passed");
  assert.equal(s2.plan?.requirements[0]?.status, "met");
  assert.equal(s2.plan?.requirements[0]?.evidence, "npm test: 42 passed");
  const s3 = setRequirementStatus(s2, 2, "failed");
  assert.equal(s3.plan?.requirements[1]?.status, "failed");
});

test("transitions reject unknown ids and missing plan", () => {
  const s = createPlan(initialGateState(), "g", ["r"], ["st"]);
  assert.throws(
    () => setStepStatus(s, 9, "done"),
    /No step #9 \(valid ids: 1\.\.1\)/,
  );
  assert.throws(
    () => setRequirementStatus(initialGateState(), 1, "met", "e"),
    /No active plan/,
  );
});

test("requestFinish sets flag but plan stays active; completePlan completes", () => {
  let s = createPlan(initialGateState(), "g", ["r"], ["st"]);
  s = requestFinish(s);
  assert.equal(s.plan?.finishRequested, true);
  assert.equal(s.plan?.status, "active");
  s = completePlan(s);
  assert.equal(s.plan?.status, "complete");
  assert.throws(() => completePlan(s), /No active plan/); // complete is not active
});

test("abandonPlan keeps the plan object with status abandoned", () => {
  let s = createPlan(initialGateState(), "g", ["r"], ["st"]);
  assert.throws(() => abandonPlan(s, " "), /non-empty reason/);
  s = abandonPlan(s, "superseded");
  assert.equal(s.plan?.status, "abandoned");
  // and a new plan may now be created:
  assert.doesNotThrow(() => createPlan(s, "g2", ["r"], ["st"]));
});

test("declareExempt rejects with active plan; clearExemption clears", () => {
  const withPlan = createPlan(initialGateState(), "g", ["r"], ["st"]);
  assert.throws(() => declareExempt(withPlan, "x"), /while a plan is active/);
  const s = declareExempt(initialGateState(), "typo fix");
  assert.deepEqual(s.exempt, { reason: "typo fix" });
  assert.equal(clearExemption(s).exempt, null);
});

test("setEnabled toggles; noteSettleForced increments", () => {
  assert.equal(setEnabled(initialGateState(), false).enabled, false);
  let s = createPlan(initialGateState(), "g", ["r"], ["st"]);
  s = noteSettleForced(noteSettleForced(s));
  assert.equal(s.plan?.settleForces, 2);
});

test("transitions do not mutate the input state", () => {
  const s0 = createPlan(initialGateState(), "g", ["r"], ["st"]);
  const frozen = structuredClone(s0);
  setStepStatus(s0, 1, "done");
  assert.deepEqual(s0, frozen);
});
