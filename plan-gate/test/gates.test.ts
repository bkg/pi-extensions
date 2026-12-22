import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initialGateState,
  createPlan,
  setRequirementStatus,
  requestFinish,
  declareExempt,
  setEnabled,
  noteSettleForced,
} from "../state.ts";
import {
  shouldBlockEdit,
  settleDecision,
  unresolvedRequirements,
  MAX_SETTLE_FORCES,
} from "../gates.ts";

const planned = () =>
  createPlan(initialGateState(), "g", ["req one", "req two"], ["step"]);

test("shouldBlockEdit truth table", () => {
  assert.deepEqual(shouldBlockEdit(initialGateState(), "read", false), {
    block: false,
  });
  assert.deepEqual(shouldBlockEdit(initialGateState(), "edit", true), {
    block: false,
  }); // nested
  assert.deepEqual(shouldBlockEdit(planned(), "edit", false), { block: false });
  assert.deepEqual(
    shouldBlockEdit(declareExempt(initialGateState(), "typo"), "write", false),
    { block: false },
  );
  assert.deepEqual(
    shouldBlockEdit(setEnabled(initialGateState(), false), "edit", false),
    { block: false },
  );
  const d = shouldBlockEdit(initialGateState(), "edit", false);
  assert.equal(d.block, true);
  assert.match(d.reason!, /^plan-gate: this task has no active plan/);
  assert.match(d.reason!, /op:"create"/);
  assert.match(d.reason!, /op:"exempt"/);
});

test("settleDecision: no plan or disabled → allow", () => {
  assert.deepEqual(settleDecision(initialGateState(), true), {
    action: "allow",
  });
  assert.deepEqual(settleDecision(setEnabled(planned(), false), true), {
    action: "allow",
  });
});

test("settleDecision: all requirements resolved → complete", () => {
  let s = planned();
  s = setRequirementStatus(s, 1, "met", "npm test: 42 passed");
  s = setRequirementStatus(s, 2, "failed");
  assert.deepEqual(settleDecision(s, true), { action: "complete" });
});

test("unresolvedRequirements: pending and met-without-evidence", () => {
  const s = planned();
  assert.deepEqual(
    unresolvedRequirements(s).map((r) => r.id),
    [1, 2],
  );
  // corrupt state: met without evidence (bypassing validation, as from hand-edited history)
  const corrupt = structuredClone(s);
  corrupt.plan!.requirements[0]!.status = "met";
  assert.deepEqual(
    unresolvedRequirements(corrupt).map((r) => r.id),
    [1, 2],
  );
});

test("settleDecision: unresolved → force with message; finishRequested prefix", () => {
  const d1 = settleDecision(planned(), true);
  assert.equal(d1.action, "force");
  if (d1.action !== "force") return;
  assert.match(
    d1.message,
    /^\[plan-gate\] The plan's requirements are not all verified yet:/,
  );
  assert.match(d1.message, /- #1 req one \(status: pending\)/);
  assert.match(d1.message, /set_requirement/);
  const d2 = settleDecision(requestFinish(planned()), true);
  assert.equal(d2.action, "force");
  if (d2.action !== "force") return;
  assert.match(
    d2.message,
    /^You requested finish|^\[plan-gate\] You requested finish/,
  );
});

test("settleDecision: loop guard defers after MAX_SETTLE_FORCES, and when !canContinue", () => {
  let s = planned();
  for (let i = 0; i < MAX_SETTLE_FORCES; i++) s = noteSettleForced(s);
  const d1 = settleDecision(s, true);
  assert.equal(d1.action, "defer");
  if (d1.action === "defer")
    assert.match(d1.warning, /giving up forcing verification after 2/);
  const d2 = settleDecision(planned(), false);
  assert.equal(d2.action, "defer");
  if (d2.action === "defer") assert.match(d2.warning, /- #1 req one/);
});
