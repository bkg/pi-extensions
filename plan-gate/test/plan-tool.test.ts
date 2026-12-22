import { test } from "node:test";
import assert from "node:assert/strict";
import { initialGateState } from "../state.ts";
import { executePlanOp } from "../tools.ts";

test("create → set_requirement → finish happy path with summaries", () => {
  const c = executePlanOp(initialGateState(), {
    op: "create",
    goal: "g",
    requirements: ["r"],
    steps: ["s"],
  });
  assert.match(
    c.summary,
    /^Plan created: "g" — 1 requirements, 1 steps\. Editing is now unblocked\.$/,
  );
  const m = executePlanOp(c.next, {
    op: "set_requirement",
    id: 1,
    status: "met",
    evidence: "npm test: ok",
  });
  assert.match(
    m.summary,
    /Requirement #1 marked met \(evidence: "npm test: ok"\)/,
  );
  const f = executePlanOp(m.next, { op: "finish" });
  assert.match(f.summary, /All requirements resolved/);
  assert.equal(f.next.plan?.finishRequested, true);
});

test("missing fields produce per-op errors", () => {
  assert.throws(
    () => executePlanOp(initialGateState(), { op: "create", goal: "g" }),
    /op:"create" requires/,
  );
  assert.throws(
    () => executePlanOp(initialGateState(), { op: "set_step", id: 1 }),
    /op:"set_step" requires/,
  );
  assert.throws(
    () => executePlanOp(initialGateState(), { op: "abandon" }),
    /op:"abandon" requires/,
  );
});

test("status enums validated per op", () => {
  const s = executePlanOp(initialGateState(), {
    op: "create",
    goal: "g",
    requirements: ["r"],
    steps: ["st"],
  }).next;
  assert.throws(
    () => executePlanOp(s, { op: "set_step", id: 1, status: "met" }),
    /not step statuses/,
  );
  assert.throws(
    () => executePlanOp(s, { op: "set_requirement", id: 1, status: "done" }),
    /step status, not a requirement/,
  );
});

test("finish reports unresolved count", () => {
  const s = executePlanOp(initialGateState(), {
    op: "create",
    goal: "g",
    requirements: ["r1", "r2"],
    steps: ["st"],
  }).next;
  assert.match(
    executePlanOp(s, { op: "finish" }).summary,
    /2 unresolved requirement/,
  );
});

test("exempt records and is cleared by create", () => {
  const e = executePlanOp(initialGateState(), { op: "exempt", reason: "typo" });
  assert.match(
    e.summary,
    /^Exemption recorded: "typo"\. Editing is unblocked for this request only\.$/,
  );
  const c = executePlanOp(e.next, {
    op: "create",
    goal: "g",
    requirements: ["r"],
    steps: ["s"],
  });
  assert.equal(c.next.exempt, null);
});

test("finish counts failed-with-evidence as resolved (canonical predicate)", () => {
  const s = executePlanOp(initialGateState(), {
    op: "create",
    goal: "g",
    requirements: ["r"],
    steps: ["st"],
  }).next;
  const failed = executePlanOp(s, {
    op: "set_requirement",
    id: 1,
    status: "failed",
    evidence: "npm test: 3 failing",
  });
  const f = executePlanOp(failed.next, { op: "finish" });
  assert.match(f.summary, /All requirements resolved\.$/);
});

test("finish counts met-without-evidence as unresolved (state bypass)", () => {
  const created = executePlanOp(initialGateState(), {
    op: "create",
    goal: "g",
    requirements: ["r"],
    steps: ["st"],
  }).next;
  assert.ok(created.plan !== null);
  const bypassed = {
    ...created,
    plan: {
      ...created.plan,
      requirements: created.plan.requirements.map((r) => ({
        id: r.id,
        text: r.text,
        status: "met" as const,
      })),
    },
  };
  const f = executePlanOp(bypassed, { op: "finish" });
  assert.match(f.summary, /1 unresolved requirement/);
});
