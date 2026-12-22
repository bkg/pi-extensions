import { test } from "node:test";
import assert from "node:assert/strict";
import { initialGateState, createPlan, setStepStatus } from "../state.ts";
import {
  buildGuidelineMessage,
  buildStatusMessage,
  prunePlanGateMessages,
  GUIDELINE_CUSTOM_TYPE,
  STATUS_CUSTOM_TYPE,
} from "../inject.ts";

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
  let s = createPlan(
    initialGateState(),
    "Ship it",
    ["tests pass", "docs"],
    ["code", "verify"],
  );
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

// pi runs transformContext (the context event) before convertToLlm, so the
// handler sees the transcript's plan-gate custom messages verbatim. These
// tests pin the context-handler contract: the guideline and the forced-verify
// instructions must SURVIVE into the request (model-visible); only the
// per-request status artifact is dropped, and guideline copies dedupe to the
// latest one.
test("prunePlanGateMessages keeps verify or foreign messages, drops ALL status copies", () => {
  type Msg = { role?: string; customType?: string; content?: string };
  const verify: Msg = {
    role: "custom",
    customType: "plan-gate-verify",
    content: "verify instructions",
  };
  const otherExt: Msg = {
    role: "custom",
    customType: "other-ext",
    content: "x",
  };
  const out = prunePlanGateMessages<Msg>([
    { role: "user" },
    {
      role: "custom",
      customType: "plan-gate-status",
      content: "stale status 1",
    },
    { role: "assistant" },
    verify,
    otherExt,
    {
      role: "custom",
      customType: "plan-gate-status",
      content: "stale status 2",
    },
  ]);
  assert.deepEqual(out, [
    { role: "user" },
    { role: "assistant" },
    verify,
    otherExt,
  ]);
});

test("prunePlanGateMessages dedupes guideline copies to the latest only", () => {
  type Msg = { role?: string; customType?: string; content?: string };
  const older: Msg = {
    role: "custom",
    customType: GUIDELINE_CUSTOM_TYPE,
    content: "old guideline",
  };
  const older2: Msg = {
    role: "custom",
    customType: GUIDELINE_CUSTOM_TYPE,
    content: "another old guideline",
  };
  const latest: Msg = {
    role: "custom",
    customType: GUIDELINE_CUSTOM_TYPE,
    content: "latest guideline",
  };
  const out = prunePlanGateMessages<Msg>([
    { role: "user" },
    older,
    older2,
    latest,
  ]);
  // one single guideline copy survives — the LATEST one, at its own position
  assert.deepEqual(out, [{ role: "user" }, latest]);
});

test("prunePlanGateMessages keeps a single guideline untouched and tolerates nulls", () => {
  type Msg = { role?: string; customType?: string; content?: string | null };
  const guideline: Msg = {
    role: "custom",
    customType: GUIDELINE_CUSTOM_TYPE,
    content: "only copy",
  };
  assert.deepEqual(prunePlanGateMessages<Msg>([guideline]), [guideline]);
  assert.deepEqual(prunePlanGateMessages<Msg>([]), []);
  const verify: Msg = {
    role: "custom",
    customType: "plan-gate-verify",
    content: "v",
  };
  // stray null elements are tolerated (not thrown on) and left as-is — pruning
  // only ever removes plan-gate artifacts
  assert.deepEqual(prunePlanGateMessages([guideline, null as never, verify]), [
    guideline,
    null as never,
    verify,
  ]);
});
