import { test } from "node:test";
import assert from "node:assert/strict";
import { initialGateState, createPlan, setStepStatus } from "../state.ts";
import { buildGuidelineMessage, buildStatusMessage, stripPlanGateMessages,
         GUIDELINE_CUSTOM_TYPE, STATUS_CUSTOM_TYPE } from "../inject.ts";

test("guideline message is stable, hidden, and names both obligations", () => {
  const m = buildGuidelineMessage();
  assert.equal(m.customType, GUIDELINE_CUSTOM_TYPE);
  assert.equal(m.display, false);
  assert.match(m.content, /op:"create"/);
  assert.match(m.content, /op:"exempt"/);
  assert.match(m.content, /BEFORE your first edit or write/);
  assert.match(m.content, /delegate substantial independent work items/);
});

test("status message: null without active plan, full content with one", () => {
  assert.equal(buildStatusMessage(initialGateState()), null);
  let s = createPlan(initialGateState(), "Ship it", ["tests pass", "docs"], ["code", "verify"]);
  s = setStepStatus(s, 1, "in_progress");
  const m = buildStatusMessage(s)!;
  assert.equal(m.customType, STATUS_CUSTOM_TYPE);
  assert.equal(m.display, false);
  assert.match(m.content, /^\[plan-gate status\] Goal: Ship it/);
  assert.match(m.content, /Steps: 0\/2 done\. Current: #1 code/);
  assert.match(m.content, /Requirements pending:\n- #1 tests pass\n- #2 docs/);
});

test("status message: done counts and none-remaining cases", () => {
  let s = createPlan(initialGateState(), "g", ["r"], ["a", "b"]);
  s = setStepStatus(s, 1, "done");
  s = setStepStatus(s, 2, "skipped");
  const m = buildStatusMessage(s)!;
  assert.match(m.content, /Steps: 2\/2 done\. Current: none/);
  assert.match(m.content, /Requirements pending:\n- #1 r/);
});

test("stripPlanGateMessages removes only plan-gate customTypes", () => {
  const msgs = [
    { role: "user", customType: undefined },
    { role: "user", customType: "plan-gate-status" },
    { role: "assistant" },
    { role: "user", customType: "plan-gate-guideline" },
    { role: "user", customType: "other-ext" },
  ];
  const out = stripPlanGateMessages(msgs);
  assert.deepEqual(out.map(m => m.customType), [undefined, undefined, "other-ext"]);
});
