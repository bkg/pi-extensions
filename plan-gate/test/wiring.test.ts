/**
 * Stub-ExtensionAPI wiring tests for index.ts (pure node, no model, no pi
 * runtime): the extension factory is registered against a hand-rolled stub
 * `pi` object that captures registered handlers/tools/commands, then events
 * are driven directly at the handlers.
 *
 * Pins the wiring contracts that pure-module tests cannot:
 *   - the headline edit gate: unplanned edit/write calls are BLOCKED with the
 *     plan-gate reason, and planning/exempting unblocks them (spec §14.1);
 *   - per-handler fail-open: an internal fault returns undefined (never a
 *     block — a throwing tool_call handler would otherwise brick editing);
 *   - the PLAN_GATE_DISABLED kill-switch parse (any non-empty value = off);
 *   - exemption expiry on the next genuine user message (message_start);
 *   - settle-gate result shapes for all four actions (allow/complete/force/
 *     defer), including the append (not replace) of event.entries;
 *   - updateUi right after every persist (live TUI status refresh).
 *
 * Error injection uses poisoned event properties (a getter that throws) or a
 * throwing sessionManager — the handlers' real cancellations. The
 * before_agent_start handler has no injectable fault path (it reads only the
 * validated GateState and builds a constant message), so its fail-open
 * behavior is covered by construction; its happy wiring is pinned in
 * "before_agent_start injects the guideline exactly when it should".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import planGate from "../index.ts";
import { createPlan, setRequirementStatus } from "../state.ts";

// -- Stub plumbing -----------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */

type Handler = (event: any, ctx: any) => any;

interface RecordedEntry {
  customType: string;
  data: unknown;
}
interface StatusCall {
  id: string;
  text: string | undefined;
}
interface NotifyCall {
  text: string;
  type: string;
}

function makeStub() {
  const handlers = new Map<string, Handler[]>();
  const entries: RecordedEntry[] = [];
  const statuses: StatusCall[] = [];
  const notifications: NotifyCall[] = [];
  let tool: any;
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  const sentMessages: unknown[] = [];

  const pi: any = {
    on(event: string, handler: Handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(handler);
      return () => {};
    },
    registerTool(t: any) {
      tool = t;
    },
    registerCommand(
      name: string,
      options: { handler: (args: string, ctx: any) => Promise<void> },
    ) {
      commands.set(name, options.handler);
    },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry(customType: string, data?: unknown) {
      entries.push({ customType, data });
    },
    sendMessage(message: unknown) {
      sentMessages.push(message);
    },
  };

  const sessionManager = { getBranch: (): unknown[] => [] };

  const ctx: any = {
    mode: "tui",
    hasUI: true,
    cwd: process.cwd(),
    sessionManager,
    ui: {
      setStatus(id: string, text: string | undefined) {
        statuses.push({ id, text });
      },
      notify(text: string, type?: string) {
        notifications.push({ text, type: type ?? "info" });
      },
    },
  };

  return {
    pi: pi as ExtensionAPI,
    ctx: ctx as ExtensionContext,
    handlers,
    tool: () => tool,
    commands,
    sessionManager,
    entries,
    statuses,
    notifications,
    sentMessages,
  };
}

function setup() {
  const s = makeStub();
  planGate(s.pi);
  return s;
}

/** Fire an event at the extension's registered handler(s), sequentially.
 * The payload object is passed through as-is ("type" is filled in place) so
 * poisoned getters are NOT re-evaluated here — they must throw inside the
 * handler, i.e. inside its try/catch. Handler results are dynamic by design
 * (undefined / a block result / boundary drafts), so this returns any. */
async function fire(
  s: ReturnType<typeof setup>,
  event: string,
  payload: Record<string, unknown>,
): Promise<any> {
  const list = s.handlers.get(event) ?? [];
  if (!("type" in payload)) {
    Object.defineProperty(payload, "type", {
      value: event,
      enumerable: true,
      writable: true,
    });
  }
  let out: any;
  for (const h of list) out = await h(payload, s.ctx);
  return out;
}

/** Replace `key` with a throwing getter: reads inside a handler throw. */
function poison(
  event: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  Object.defineProperty(event, key, {
    get() {
      throw new Error(`injected fault in ${key}`);
    },
    enumerable: true,
  });
  return event;
}

const writeCall = () => ({ toolName: "write", toolCallId: "t1", input: {} });
const editCall = () => ({ toolName: "edit", toolCallId: "t2", input: {} });
const readCall = () => ({ toolName: "read", toolCallId: "t3", input: {} });

/** Drive the plan tool through the registered tool definition. */
async function planEx(
  s: ReturnType<typeof setup>,
  params: Record<string, unknown>,
): Promise<{
  content: Array<{ type: string; text?: string }>;
  details: unknown;
}> {
  return await s.tool().execute("plan-1", params, undefined, undefined, s.ctx);
}

const CREATE = {
  op: "create",
  goal: "ship",
  requirements: ["done"],
  steps: ["code"],
};

// -- i. Headline behavior: unplanned edit/write → block with the plan reason --

test("unplanned edit/write is blocked with the plan-gate reason; other tools are not", async () => {
  const s = setup();
  assert.equal(s.tool().name, "plan");

  for (const event of [writeCall(), editCall()]) {
    const r = await fire(s, "tool_call", event);
    assert.ok(r, `unplanned ${event.toolName} must be blocked`);
    assert.equal(r.block, true);
    assert.match(r.reason, /^plan-gate: this task has no active plan/);
    assert.match(r.reason, /plan tool with op:"create"/);
    assert.match(r.reason, /op:"exempt"/);
  }
  // Non-mutating tools are never gated.
  assert.equal(await fire(s, "tool_call", readCall()), undefined);

  // Nested calls (codemode scripts) are the parent tool's business (§6).
  const nested = await fire(s, "tool_call", {
    ...writeCall(),
    parentToolCallId: "parent-7",
  });
  assert.equal(nested, undefined);
});

test("plan create unblocks editing; abandoned plan re-blocks; exempt unblocks again", async () => {
  const s = setup();
  await planEx(s, CREATE);
  assert.equal(await fire(s, "tool_call", editCall()), undefined);

  await planEx(s, { op: "abandon", reason: "reqs changed" });
  const blocked = await fire(s, "tool_call", writeCall());
  assert.equal(
    blocked?.block,
    true,
    "an abandoned plan does not unblock editing",
  );

  await planEx(s, { op: "exempt", reason: "single typo" });
  assert.equal(
    await fire(s, "tool_call", writeCall()),
    undefined,
    "exempt unblocks editing",
  );
});

// -- ii. Per-handler fail-open ------------------------------------------------

test("fail-open: an internal fault returns undefined (never a block) and notifies", async () => {
  const s = setup();

  // tool_call: must NEVER brick editing (spec §6/§13).
  let r = await fire(
    s,
    "tool_call",
    poison({ toolCallId: "t9", input: {} }, "toolName"),
  );
  assert.equal(
    r,
    undefined,
    "faulting tool_call handler must fail OPEN, not block",
  );
  assert.match(s.notifications.at(-1)!.text, /injected fault in toolName/);
  // Nothing stuck: a healthy call still behaves normally afterwards.
  const blocked = await fire(s, "tool_call", writeCall());
  assert.equal(blocked?.block, true);

  // context: fail-open leaves pi's messages untouched.
  r = await fire(s, "context", poison({}, "messages"));
  assert.equal(r, undefined);
  assert.match(s.notifications.at(-1)!.text, /injected fault in messages/);

  // message_start: fail-open.
  r = await fire(s, "message_start", poison({}, "message"));
  assert.equal(r, undefined);
  assert.match(s.notifications.at(-1)!.text, /injected fault in message/);

  // agent_before_settle: fail-open lets pi settle.
  r = await fire(
    s,
    "agent_before_settle",
    poison({ entries: [], continue: false, outcome: "completed" }, "outcome"),
  );
  assert.equal(r, undefined, "faulting settle handler must allow the settle");
  assert.match(s.notifications.at(-1)!.text, /injected fault in outcome/);
});

test("fail-open: throwing sessionManager on session_start yields a plan-less state", async () => {
  const s = setup();
  s.sessionManager.getBranch = () => {
    throw new Error("injected fault in getBranch");
  };
  const r = await fire(s, "session_start", {});
  assert.equal(r, undefined);
  assert.match(s.notifications.at(-1)!.text, /injected fault in getBranch/);
  // Still gated: no plan was adopted, nothing crashed the factory.
  const blocked = await fire(s, "tool_call", editCall());
  assert.equal(blocked?.block, true);
});

test("session_start adopts a restored plan from the session branch", async () => {
  const s = setup();
  const snapshot = createPlan(
    { plan: null, exempt: null, enabled: true },
    "restored goal",
    ["restored requirement"],
    ["restored step"],
  );
  s.sessionManager.getBranch = () => [
    { type: "custom", customType: "plan-gate", data: { state: snapshot } },
  ];
  await fire(s, "session_start", {});
  assert.equal(
    await fire(s, "tool_call", editCall()),
    undefined,
    "restored plan unblocks editing",
  );
});

// -- iii. Kill-switch parse ----------------------------------------------------

test("PLAN_GATE_DISABLED: any non-empty value starts the gate disabled", async () => {
  for (const value of ["1", "true", "false", "0", "yes"]) {
    process.env.PLAN_GATE_DISABLED = value;
    try {
      const s = setup();
      const r = await fire(s, "tool_call", writeCall());
      assert.equal(
        r,
        undefined,
        `PLAN_GATE_DISABLED=${JSON.stringify(value)} must disable the edit gate`,
      );
    } finally {
      delete process.env.PLAN_GATE_DISABLED;
    }
  }
});

test("PLAN_GATE_DISABLED empty or unset starts the gate enabled", async () => {
  delete process.env.PLAN_GATE_DISABLED;
  const s = setup();
  assert.equal(
    (await fire(s, "tool_call", editCall()))?.block,
    true,
    "unset → gated",
  );
  delete process.env.PLAN_GATE_DISABLED;

  const s2 = setup();
  assert.equal(
    (await fire(s2, "tool_call", editCall()))?.block,
    true,
    "empty → gated",
  );
});

// -- iv. Exemption expiry on message_start ------------------------------------

test("exemption expires on the next genuine user message only", async () => {
  const s = setup();
  await planEx(s, { op: "exempt", reason: "trivial one-word fix" });
  assert.equal(await fire(s, "tool_call", writeCall()), undefined);

  // A plan-gate custom message (e.g. our own forced-verify message) is a
  // turn artifact, not a new user request — it must not consume the exemption.
  await fire(s, "message_start", {
    message: { role: "user", customType: "plan-gate-verify" },
  });
  assert.equal(
    await fire(s, "tool_call", writeCall()),
    undefined,
    "plan-gate messages never clear an exemption",
  );

  // Neither does the assistant's own message start.
  await fire(s, "message_start", { message: { role: "assistant" } });
  assert.equal(await fire(s, "tool_call", writeCall()), undefined);

  // A genuine user message clears it — before/after status UI evidence of the
  // persist + updateUi pairing on that path (vi).
  const statusesBefore = s.statuses.length;
  await fire(s, "message_start", { message: { role: "user" } });
  const blocked = await fire(s, "tool_call", writeCall());
  assert.equal(blocked?.block, true, "exempt expired on the next user message");
  assert.ok(
    s.statuses.length > statusesBefore,
    "updateUi runs after the exemption-clear persist",
  );
});

// -- v. Settle handler result shapes for all four actions ----------------------

test("settle: allow (no active plan) returns undefined without touching state", async () => {
  const s = setup();
  const r = await fire(s, "agent_before_settle", {
    entries: [],
    continue: false,
    outcome: "completed",
  });
  assert.equal(r, undefined);
  assert.equal(s.entries.length, 0);
});

test("settle: complete persists a completed plan and refreshes the status", async () => {
  const s = setup();
  await planEx(s, CREATE);
  await planEx(s, {
    op: "set_requirement",
    id: 1,
    status: "met",
    evidence: "npm test: 42 passed",
  });
  const statusCalls = s.statuses.length;
  const entriesBefore = s.entries.length;
  const r = await fire(s, "agent_before_settle", {
    entries: [],
    continue: false,
    outcome: "completed",
  });
  assert.equal(r, undefined);
  const last = s.entries.at(-1)!;
  assert.equal(last.customType, "plan-gate");
  assert.equal((last.data as any).state.plan.status, "complete");
  assert.ok(
    s.entries.length > entriesBefore,
    "plan-gate entry appended on completion",
  );
  assert.ok(
    s.statuses.length > statusCalls,
    "updateUi runs after the completion persist",
  );
});

test("settle: force returns continue+verify message, persists the counter, and APPENDS to event.entries", async () => {
  const s = setup();
  await planEx(s, CREATE);
  await planEx(s, { op: "finish" });
  const foreignDraft = {
    type: "custom",
    customType: "other-ext",
    data: { marker: true },
  };
  const statusCalls = s.statuses.length;

  const r: any = await fire(s, "agent_before_settle", {
    entries: [foreignDraft],
    continue: false,
    outcome: "completed", // natural stop; a force re-opens continuation
  });

  assert.equal(r.continue, true, "a forced pass continues the run");
  assert.equal(r.entries.length, 2);
  assert.deepEqual(
    r.entries[0],
    foreignDraft,
    "foreign extensions' boundary drafts are kept (emitBoundary replaces; we must append)",
  );
  const verify = r.entries[1];
  assert.equal(verify.type, "custom_message");
  assert.equal(verify.customType, "plan-gate-verify");
  assert.equal(verify.display, true);
  assert.match(
    verify.content,
    /\[plan-gate\] You requested finish, but these requirements are still unresolved:/,
  );
  assert.match(verify.content, /- #1 done \(status: pending\)/);
  assert.match(verify.content, /set_requirement/);

  const last = s.entries.at(-1)!;
  assert.equal(
    (last.data as any).state.plan.settleForces,
    1,
    "force persists the counter",
  );
  assert.ok(
    s.statuses.length > statusCalls,
    "updateUi runs after the force persist",
  );
});

test("settle: defer after MAX_SETTLE_FORCES returns the give-up warning entry only", async () => {
  const s = setup();
  await planEx(s, CREATE);

  // Two forced passes, then the loop guard gives up on the third settle.
  const first: any = await fire(s, "agent_before_settle", {
    entries: [],
    continue: false,
    outcome: "completed",
  });
  assert.equal(first.continue, true);
  const second: any = await fire(s, "agent_before_settle", {
    entries: [],
    continue: false,
    outcome: "completed",
  });
  assert.equal(second.continue, true);

  const warningsBefore = s.notifications.filter(
    (n) => n.type === "warning",
  ).length;
  const third: any = await fire(s, "agent_before_settle", {
    entries: [],
    continue: false,
    outcome: "completed",
  });
  assert.equal(
    third.continue,
    undefined,
    "a deferred settle does not continue",
  );
  assert.equal(third.entries.length, 1);
  const draft = third.entries[0];
  assert.equal(draft.type, "custom");
  assert.equal(draft.customType, "plan-gate");
  assert.match(draft.data.warning, /giving up forcing verification/);
  assert.match(draft.data.warning, /- #1 done \(status: pending\)/);
  assert.ok(
    s.notifications.length > warningsBefore,
    "the give-up warning is surfaced to the user",
  );
});

// -- vi. updateUi right after persist in the plan tool's execute -------------

test("plan execute persists state and refreshes the live status", async () => {
  const s = setup();
  const statusCalls = s.statuses.length;
  const entriesBefore = s.entries.length;

  const result = await planEx(s, CREATE);

  assert.match(result.content[0].text!, /^Plan created: "ship"/);
  const last = s.entries.at(-1)!;
  assert.equal(last.customType, "plan-gate");
  assert.equal((last.data as any).state.plan.goal, "ship");
  assert.ok(
    s.entries.length > entriesBefore,
    "persist appends a plan-gate entry",
  );
  assert.ok(
    s.statuses.length > statusCalls,
    "updateUi runs right after persist",
  );
  assert.match(
    s.statuses.at(-1)!.text ?? "",
    /^plan: steps 0\/1 · reqs 0\/1$/,
    "the footer shows the fresh plan state",
  );
});

// -- Context-handler request shape (model visibility: guideline + verify) ----

test("context: stale status dropped, fresh status appended last, latest guideline kept, verify kept", async () => {
  const s = setup();
  await planEx(s, CREATE); // active plan → a fresh status is appended per request

  const staleStatus = {
    role: "user",
    content: "stale status",
    customType: "plan-gate-status",
    display: false,
  };
  const guidelineOld = {
    role: "custom",
    content: "old guideline copy",
    customType: "plan-gate-guideline",
    display: false,
  };
  const guidelineLatest = {
    role: "custom",
    content: "latest guideline copy",
    customType: "plan-gate-guideline",
    display: false,
  };
  const verify = {
    role: "custom",
    content: "verify each requirement",
    customType: "plan-gate-verify",
    display: true,
  };
  const plain = { role: "assistant", content: "thinking ahead" };
  const foreign = {
    role: "user",
    content: "injected by another extension",
    customType: "other-ext",
  };

  const out: any = await fire(s, "context", {
    messages: [
      staleStatus,
      guidelineOld,
      plain,
      verify,
      foreign,
      guidelineLatest,
    ],
  });
  const messages = out.messages;

  // Every stale artifact is gone…
  assert.ok(
    !messages.some((m: any) => m.content === "stale status"),
    "old status copies are pruned",
  );
  assert.ok(
    !messages.some((m: any) => m.content === "old guideline copy"),
    "older guideline deduped",
  );
  // …and everything model-visible survives.
  assert.deepStrictEqual(
    messages.find((m: any) => m.customType === "plan-gate-verify"),
    verify,
    "the forced-verify instructions stay in the request",
  );
  assert.deepStrictEqual(
    messages.find((m: any) => m.customType === "plan-gate-guideline"),
    guidelineLatest,
    "exactly the latest guideline copy stays",
  );
  assert.ok(
    messages.some((m: any) => m.customType === "other-ext"),
    "foreign extensions untouched",
  );
  assert.ok(
    messages.some((m: any) => m.role === "assistant"),
    "transcript messages untouched",
  );

  // Exactly one fresh status, last, for the ACTIVE plan.
  const statusesOut = messages.filter(
    (m: any) => m.customType === "plan-gate-status",
  );
  assert.equal(statusesOut.length, 1, "exactly one status message per request");
  assert.match(statusesOut[0].content, /^\[plan-gate status\] Goal: ship/);
  assert.equal(
    messages.at(-1).customType,
    "plan-gate-status",
    "status is positioned last (recency)",
  );
});

test("context without an active plan: no status appended, guidelines deduped to latest", async () => {
  const s = setup();
  const guidelineOld = {
    role: "custom",
    content: "g1",
    customType: "plan-gate-guideline",
  };
  const guidelineLatest = {
    role: "custom",
    content: "g2",
    customType: "plan-gate-guideline",
  };
  const stale = {
    role: "user",
    content: "stale",
    customType: "plan-gate-status",
  };
  const out: any = await fire(s, "context", {
    messages: [stale, guidelineOld, guidelineLatest],
  });
  assert.deepEqual(out.messages, [guidelineLatest]);
});

// -- Guideline injection (before_agent_start) ---------------------------------

test("before_agent_start injects the guideline exactly when it should", async () => {
  const s = setup();
  const base = { prompt: "do the thing" };

  // Enabled + no plan + no exemption → the guideline (model-visible after I1).
  const injected: any = await fire(s, "before_agent_start", base);
  assert.equal(injected?.message?.customType, "plan-gate-guideline");
  assert.equal(injected.message.display, false);
  assert.match(injected.message.content, /op:"create"/);
  assert.match(injected.message.content, /op:"exempt"/);
  assert.match(
    injected.message.content,
    /delegate substantial independent work items/,
  );

  // Active plan → no guideline.
  await planEx(s, CREATE);
  assert.equal(await fire(s, "before_agent_start", base), undefined);

  // Exemption → no guideline.
  await planEx(s, { op: "abandon", reason: "done" });
  await planEx(s, { op: "exempt", reason: "trivial" });
  assert.equal(await fire(s, "before_agent_start", base), undefined);
});

// -- /plan-gate on|off wiring ---------------------------------------------------

test("/plan-gate off|on toggles the gate and persists", async () => {
  const s = setup();
  const handler = s.commands.get("plan-gate")!;
  assert.ok(handler, "the /plan-gate command is registered");

  await handler("off", s.ctx);
  assert.equal(
    await fire(s, "tool_call", editCall()),
    undefined,
    "gate off → editing allowed",
  );
  const persistedOff = s.entries.at(-1)!;
  assert.equal((persistedOff.data as any).state.enabled, false);

  await handler("on", s.ctx);
  assert.equal(
    (await fire(s, "tool_call", editCall()))?.block,
    true,
    "gate on → editing blocked again",
  );
  assert.equal((s.entries.at(-1)!.data as any).state.enabled, true);

  // The restore path honors an enabled:false snapshot too (a branch whose
  // latest plan-gate entry is the off one).
  s.sessionManager.getBranch = () => [
    { type: "custom", customType: "plan-gate", data: persistedOff.data },
  ];
  await fire(s, "session_start", {});
  assert.equal(
    await fire(s, "tool_call", editCall()),
    undefined,
    "restored disabled state keeps the gate off",
  );
});

// Pure-module cross-check used by the wiring tests above.
test("sanity: restored snapshot must be validation-graded GateState", () => {
  const snapshot = createPlan(
    { plan: null, exempt: null, enabled: true },
    "goal",
    ["requirement"],
    ["step"],
  );
  const bumped = setRequirementStatus(snapshot, 1, "met", "evidence");
  assert.equal(bumped.plan!.requirements[0]!.evidence, "evidence");
});
