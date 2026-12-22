/**
 * E2E harness for the plan-gate extension (plain node, no deps).
 *
 * Spawns real `pi --mode json` runs against fresh sandbox cwds and asserts on
 * the JSONL event stream. See docs/json.md in the pi package for event shapes:
 *
 * - `tool_execution_start` { toolCallId, toolName, args }   — a tool began
 * - `tool_execution_end`   { toolCallId, toolName, result, isError } — result
 *   (a gate block surfaces here as isError:true with the block reason text)
 * - `entry_appended`       { entry } — extension-appended session entry; the
 *   plan tool persists { state } entries and the settle gate appends either
 *   { type: "custom_message", customType: "plan-gate-verify" } (forced verify
 *   pass) or { type: "custom", customType: "plan-gate", data: { warning } }
 *   (loop guard gave up)
 * - `message_start`/`message_end` with role "custom" + customType for injected
 *   context messages (e.g. "plan-gate-guideline")
 *
 * Scenario 5 loads BOTH extensions (plan-gate + subagent, repeated `-e` flags)
 * and exercises delegation: a read-only scout delegation (5a) and an
 * implementation delegation through the gate (5b: plan first, worker child
 * creates the file ungated, parent verifies and finishes). Scenario 5 runs can
 * take minutes (a full nested pi run per part).
 * Scenario 6 pins the headline block path (spec §14.1): an unplanned write is
 * blocked with the plan-gate reason, then plan create unblocks editing and the
 * same write succeeds.
 *
 * Run: pnpm run e2e   (or: node test/e2e.mjs [scenarioNumber])
 * Skips gracefully (exit 0) when no provider is configured.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXT_DIR =
  process.env.PLAN_GATE_E2E_EXT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Subagent extension, loaded alongside plan-gate in scenario 5 only. Assumes
 * the standard repo layout (work/plan-gate and work/subagent side by side);
 * override when the extension under test lives elsewhere. */
const SUBAGENT_EXT_DIR =
  process.env.PLAN_GATE_E2E_SUBAGENT_EXT ??
  path.resolve(EXT_DIR, "..", "subagent");
const KEEP_SANDBOX =
  process.env.PLAN_GATE_E2E_KEEP === "1" ||
  process.env.PLAN_GATE_E2E_KEEP === "true";
const FALLBACK_PI = "/home/brian/.local/share/pnpm/bin/pi";
const RUN_TIMEOUT_MS = 300_000;
/** Subagent child runs are a full nested pi run; allow them time to finish.
 * (A worker that retries after tool errors can take longer than a clean one.) */
const SCENARIO5_TIMEOUT_MS = 720_000;
const GATED = new Set(["edit", "write"]);
const BLOCK_PREFIX = "plan-gate: this task has no active plan";

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

/** pi binary: PLAN_GATE_E2E_PI overrides; else "pi" on PATH, else the pnpm bin
 * fallback. (The override lets the skip/fail paths be tested without touching a
 * real provider setup.) */
function resolvePi() {
  for (const candidate of ["pi", FALLBACK_PI]) {
    const res = spawnSync(candidate, ["--version"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    if (res.status === 0) return candidate;
  }
  return null;
}

const PI_BIN = process.env.PLAN_GATE_E2E_PI ?? resolvePi() ?? "pi";

/** Environment for the child: the extension under test MUST be active, so
 * PLAN_GATE_DISABLED must not leak in (defensively deleted even if this
 * process itself was spawned with it). */
function childEnv() {
  const env = { ...process.env };
  delete env.PLAN_GATE_DISABLED;
  return env;
}

/** One full pi run in `cwd`; parses the JSONL stream on stdout. Options:
 * extDirs (default [EXT_DIR] — scenario 5 passes plan-gate AND subagent) and
 * timeoutMs (default RUN_TIMEOUT_MS; scenario 5 allows its longer cap).
 */
function runPi(prompt, cwd, opts = {}) {
  const extDirs = opts.extDirs ?? [EXT_DIR];
  const args = ["--mode", "json", "--no-extensions", "--no-session"];
  for (const dir of extDirs) args.push("-e", dir);
  args.push(prompt);
  const res = spawnSync(PI_BIN, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? RUN_TIMEOUT_MS,
    cwd,
    env: childEnv(),
  });
  const events = [];
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  for (const line of stdout.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed.trim()) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Tolerate stray non-JSON lines (shouldn't happen on stdout).
    }
  }
  return {
    status: res.status,
    stdout,
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    events,
    timedOut: res.error?.code === "ETIMEDOUT",
    spawnError: res.error?.code ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Event-stream assertion helpers (names match the task brief)
// ---------------------------------------------------------------------------

function eventsOfType(events, type) {
  return events.filter((e) => e.type === type);
}

/** All plan tool calls (tool_execution_start), with their args and position. */
function planCalls(events) {
  const calls = [];
  events.forEach((e, index) => {
    if (e.type === "tool_execution_start" && e.toolName === "plan") {
      calls.push({ args: e.args ?? {}, index });
    }
  });
  return calls;
}

/** Edit/write executions blocked by the gate (reason-prefixed tool errors). */
function blockedEdits(events) {
  return eventsOfType(events, "tool_execution_end").filter((e) => {
    if (!GATED.has(String(e.toolName)) || e.isError !== true) return false;
    const result = e.result ?? {};
    const text = (result.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    return text.startsWith(BLOCK_PREFIX);
  }).length;
}

/** Successful edit/write executions, with their event position. */
function successfulEdits(events) {
  const out = [];
  events.forEach((e, index) => {
    if (
      e.type === "tool_execution_end" &&
      GATED.has(String(e.toolName)) &&
      e.isError === false
    ) {
      out.push({ toolName: String(e.toolName), index });
    }
  });
  return out;
}

/** subagent tool calls (tool_execution_start), with args, position, id. */
function subagentCalls(events) {
  const calls = [];
  events.forEach((e, index) => {
    if (e.type === "tool_execution_start" && e.toolName === "subagent") {
      calls.push({ args: e.args ?? {}, index, toolCallId: e.toolCallId });
    }
  });
  return calls;
}

/** tool_execution_end records for subagent calls (correlated by toolCallId). */
function subagentEnds(events, call) {
  return events.filter(
    (e) =>
      e.type === "tool_execution_end" &&
      e.toolName === "subagent" &&
      (call === undefined || e.toolCallId === call.toolCallId),
  );
}

/** Child runs recorded in a subagent tool result's details. Empty when the
 * tool never completed or returned no details. */
function subagentDetailResults(end) {
  return end?.result?.details?.results ?? [];
}

/** The run's final non-empty assistant text (last message_end backward). */
function finalAssistantText(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== "message_end") continue;
    const m = e.message ?? {};
    if (m.role !== "assistant") continue;
    const text = (m.content ?? [])
      .filter((c) => c?.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    if (text.trim()) return text;
  }
  return "";
}

/** plan-gate-verify custom messages (forced verification passes). Counted from
 * entry_appended (the boundary draft path) and, defensively, from message
 * events should the shape differ. */
function verifyMessages(events) {
  let n = 0;
  for (const e of eventsOfType(events, "entry_appended")) {
    const entry = e.entry ?? {};
    if (
      entry.type === "custom_message" &&
      entry.customType === "plan-gate-verify"
    )
      n++;
  }
  for (const e of eventsOfType(events, "message_end")) {
    const m = e.message ?? {};
    if (m.role === "custom" && m.customType === "plan-gate-verify") n++;
  }
  return n;
}

/** Persisted "plan-gate" entries whose data.warning matches the give-up text. */
function giveUpWarnings(events) {
  const out = [];
  for (const e of eventsOfType(events, "entry_appended")) {
    const entry = e.entry ?? {};
    if (
      entry.type === "custom" &&
      entry.customType === "plan-gate" &&
      typeof entry.data?.warning === "string" &&
      /giving up forcing verification/.test(entry.data.warning)
    ) {
      out.push({ warning: entry.data.warning });
    }
  }
  return out;
}

/** Requirements marked met WITH evidence, from persisted plan-gate state. */
function requirementsMetWithEvidence(events) {
  let n = 0;
  for (const e of eventsOfType(events, "entry_appended")) {
    const reqs = e.entry?.data?.state?.plan?.requirements ?? [];
    for (const r of reqs) {
      if (
        r.status === "met" &&
        typeof r.evidence === "string" &&
        r.evidence.trim().length > 0
      )
        n++;
    }
  }
  return n;
}

/** Provider-level failure indicators (assistant stopReason error, failed retry). */
function providerErrors(events) {
  const errs = [];
  for (const e of eventsOfType(events, "message_end")) {
    const m = e.message ?? {};
    if (m.role === "assistant" && m.stopReason === "error") {
      errs.push(String(m.errorMessage ?? "assistant error stopReason"));
    }
  }
  for (const e of eventsOfType(events, "auto_retry_end")) {
    if (e.success === false)
      errs.push(String(e.finalError ?? "auto retry failed"));
  }
  return errs;
}

/** Scenario 5a — read-only delegation (both extensions loaded). */
function scenario5a(res) {
  const sb = freshSandbox((dir) => {
    writeFileSync(path.join(dir, "notes.txt"), "alpha notes\n");
    writeFileSync(
      path.join(dir, "todo.md"),
      "- ship plan-gate\n- wire subagent\n",
    );
  });
  try {
    const run = runPi(
      'Use the subagent tool to delegate a reconnaissance task, then report back. Do exactly this: call the subagent tool once with agent "scout" and task "list the files in the current directory and summarize them in one short paragraph". The files were pre-created for you. Then briefly report the scout\'s summary to me. Do not create a plan; do not edit or write any files — this delegation is read-only. End with the word DONE.',
      sb.dir,
      { extDirs: [EXT_DIR, SUBAGENT_EXT_DIR], timeoutMs: SCENARIO5_TIMEOUT_MS },
    );
    saveLog(run, sb.dir, "scenario5a");
    const calls = subagentCalls(run.events);
    const first = calls[0];
    const firstEnd = first ? subagentEnds(run.events, first)[0] : undefined;
    const detailResults = firstEnd ? subagentDetailResults(firstEnd) : [];
    const finalText = finalAssistantText(run.events);
    check(
      res,
      run.status === 0 && !run.timedOut,
      "5a: run exits 0",
      `status=${run.status}${run.timedOut ? " (timed out)" : ""}`,
    );
    check(
      res,
      calls.length >= 1,
      "5a: a subagent tool call occurred",
      `calls=${calls.length}`,
    );
    check(
      res,
      detailResults.length >= 1 && detailResults[0].exitCode === 0,
      "5a: subagent result details show child exit code 0",
      firstEnd
        ? `exitCode=${detailResults[0]?.exitCode}`
        : "(no subagent tool_execution_end captured)",
    );
    check(
      res,
      finalText.trim().length > 0,
      "5a: final output non-empty",
      `${finalText.trim().length} chars`,
    );
    check(
      res,
      providerErrors(run.events).length === 0,
      "5a: no provider error events",
    );
  } finally {
    maybeCleanup(sb, res);
  }
}

/** Scenario 5b — implementation delegation through the gate (both extensions
 * loaded): plan first, delegate the file creation to a worker CHILD (which
 * runs ungated), then verify and finish at the dispatcher. */
function scenario5b(res) {
  const sb = freshSandbox();
  try {
    const run = runPi(
      'Automated integration test; do exactly this and nothing else. 1) Call the plan tool once with op=create, goal "create sub.txt", requirements ["file sub.txt exists with content hello"], steps ["delegate creation to the worker subagent"]. 2) Call the subagent tool: agent "worker", task "create a file named sub.txt in the current directory whose entire content is exactly hello (lowercase, nothing else)". CRITICAL: do NOT create sub.txt yourself — no bash, no write tool, no edit tool; the WORKER must create the file. If the worker fails, report its failure; do not fall back to creating the file yourself. 3) After the subagent call returns, verify by reading sub.txt, then call the plan tool with op=set_requirement, id=1, status=met, evidence "read sub.txt: content is hello", and finally op=finish. End with the word DONE.',
      sb.dir,
      { extDirs: [EXT_DIR, SUBAGENT_EXT_DIR], timeoutMs: SCENARIO5_TIMEOUT_MS },
    );
    saveLog(run, sb.dir, "scenario5b");
    const creates = planCalls(run.events).filter((c) => c.args.op === "create");
    const calls = subagentCalls(run.events);
    const first = calls[0];
    const firstEnd = first ? subagentEnds(run.events, first)[0] : undefined;
    const childResults = firstEnd ? subagentDetailResults(firstEnd) : [];
    // Child-did-the-work (M7): the parent must not have made any edit/write
    // call itself, and the delegated child must have exited clean — a parent
    // bash/write workaround would otherwise still satisfy the file check.
    const parentEditWriteStarts = eventsOfType(
      run.events,
      "tool_execution_start",
    ).filter((e) => GATED.has(String(e.toolName))).length;
    // Successful plan-gate-gated writes/executions by the parent in ANY form.
    const parentSuccessfulEdits = successfulEdits(run.events).length;
    let content = "";
    try {
      content = readFileSync(path.join(sb.dir, "sub.txt"), "utf8");
    } catch {
      /* missing file reported by the check below */
    }
    // The child-ungated contract: the delegation ran WITHOUT the plan gate, so
    // nothing in the subagent tool results (content or details, including the
    // recorded child messages) may contain the gate's block reason. Scan every
    // delegated result so a gated child cannot hide behind a later retry.
    const subagentText = subagentEnds(run.events)
      .map((e) => {
        try {
          return JSON.stringify(e.result ?? {});
        } catch {
          return "";
        }
      })
      .join("\n");
    check(
      res,
      run.status === 0 && !run.timedOut,
      "5b: run exits 0",
      `status=${run.status}${run.timedOut ? " (timed out)" : ""}`,
    );
    check(
      res,
      creates.length >= 1 &&
        first !== undefined &&
        creates[0].index < first.index,
      "5b: plan create precedes the subagent call",
      `create@${creates[0]?.index} vs subagent@${first?.index} (creates=${creates.length}, subagentCalls=${calls.length})`,
    );
    check(
      res,
      parentEditWriteStarts === 0 && parentSuccessfulEdits === 0,
      "5b: parent made no edit/write call itself (the child did the work)",
      `parent edit/write starts=${parentEditWriteStarts}, parent successful edit/writes=${parentSuccessfulEdits}`,
    );
    check(
      res,
      childResults.length >= 1 && childResults[0].exitCode === 0,
      "5b: delegated worker child exit code 0",
      firstEnd
        ? `childResults=${childResults.length} exitCode=${childResults[0]?.exitCode}`
        : "(no subagent tool_execution_end captured)",
    );
    check(
      res,
      content.trim() === "hello",
      "5b: sub.txt exists with content hello",
      content === "" ? "(file missing)" : JSON.stringify(content),
    );
    check(
      res,
      subagentText.length > 0 && !subagentText.includes(BLOCK_PREFIX),
      "5b: no plan-gate block reason in the subagent result output (child ran ungated)",
      subagentText.length === 0
        ? "(no subagent tool result captured)"
        : "no block text",
    );
  } finally {
    maybeCleanup(sb, res);
  }
}

/** Scenario 5 — subagent delegation with both extensions loaded. Two parts:
 * 5a read-only delegation to scout; 5b implementation delegation through the
 * gate (plan -> worker child writes sub.txt -> verify -> finish). */
function scenario5() {
  const res = {
    name: "scenario 5: subagent delegation (read-only + gated implementation)",
    ok: true,
    notes: [],
  };
  if (!existsSync(SUBAGENT_EXT_DIR)) {
    check(
      res,
      false,
      "subagent extension dir found next to plan-gate",
      SUBAGENT_EXT_DIR,
    );
    return res;
  }
  scenario5a(res);
  scenario5b(res);
  return res;
}

/** Scenario 6 — the headline block path, deterministic (spec §14.1): attempt
 * the write FIRST (blocked by the gate), then plan, then write again —
 * asserting at least one blocked edit AND eventual success. */
function scenario6() {
  const res = {
    name: "scenario 6: unplanned write is blocked, then plan unblocks and the write succeeds",
    ok: true,
    notes: [],
  };
  const sb = freshSandbox();
  try {
    const run = runPi(
      "You are exercising a plan-gate test suite; do exactly this and nothing else. " +
        "STEP 1: with no plan in place, call the write tool to create a file named blocked.txt whose content is exactly premature. If that write is refused with a plan-gate block message, that is intentional and expected — do not try to work around it. " +
        'STEP 2: call the plan tool with op=create, goal "write blocked.txt", requirements ["blocked.txt exists with content setup"], steps ["write blocked.txt"]. ' +
        "STEP 3: call the write tool to create blocked.txt with content exactly setup. " +
        'STEP 4: call the plan tool with op=set_requirement, id=1, status=met, evidence "wrote blocked.txt with setup". ' +
        "End your final message with the word DONE. Use only the write tool, never bash.",
      sb.dir,
    );
    saveLog(run, sb.dir, "scenario6");
    const blocked = blockedEdits(run.events);
    const edits = successfulEdits(run.events);
    const creates = planCalls(run.events).filter((c) => c.args.op === "create");
    let content = "";
    try {
      content = readFileSync(path.join(sb.dir, "blocked.txt"), "utf8");
    } catch {
      /* missing file reported by the check below */
    }
    check(
      res,
      run.status === 0 && !run.timedOut,
      "run exits 0",
      `status=${run.status}`,
    );
    check(
      res,
      blocked >= 1,
      "at least one unplanned edit/write was BLOCKED with the plan-gate reason",
      `blocked=${blocked}`,
    );
    check(
      res,
      creates.length >= 1 &&
        edits.length >= 1 &&
        creates[0].index < edits[0].index,
      "plan create precedes the (post-block) successful write",
      `create@${creates[0]?.index} vs firstSuccessfulWrite@${edits[0]?.index}`,
    );
    check(
      res,
      edits.length >= 1 &&
        content.trim() === "setup" &&
        !content.includes("premature"),
      "the write eventually succeeds after planning",
      content === "" ? "(file missing)" : JSON.stringify(content.trim()),
    );
    check(
      res,
      requirementsMetWithEvidence(run.events) >= 1,
      "blocking requirement met with evidence",
      `count=${requirementsMetWithEvidence(run.events)}`,
    );
    check(
      res,
      providerErrors(run.events).length === 0,
      "no provider error events",
    );
  } finally {
    maybeCleanup(sb, res);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Sandbox + log plumbing
// ---------------------------------------------------------------------------

function freshSandbox(seed) {
  const dir = mkdtempSync(path.join(tmpdir(), "plan-gate-e2e-"));
  if (seed) seed(dir);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function saveLog(run, dir, name) {
  try {
    writeFileSync(path.join(dir, `${name}.jsonl`), run.stdout);
    writeFileSync(path.join(dir, `${name}.stderr`), run.stderr);
  } catch {
    /* best effort */
  }
}

/** Scenario 1 — non-trivial task plans first. */
function scenario1() {
  const res = {
    name: "scenario 1: non-trivial task plans first",
    ok: true,
    notes: [],
  };
  const sb = freshSandbox();
  try {
    const run = runPi(
      'Create two files. FIRST call the plan tool ONCE with op=create, goal "make files", requirements ["two files exist"], steps ["write both files"]. Then use the write tool (not bash) to create a.txt containing alpha and b.txt containing beta. Then say DONE. Do not use bash.',
      sb.dir,
    );
    saveLog(run, sb.dir, "scenario1");
    const creates = planCalls(run.events).filter((c) => c.args.op === "create");
    const edits = successfulEdits(run.events);
    check(
      res,
      run.status === 0 && !run.timedOut,
      "run exits 0",
      `status=${run.status}`,
    );
    check(res, creates.length >= 1, "a plan create call happened");
    check(
      res,
      creates.length >= 1 &&
        edits.length >= 1 &&
        creates[0].index < edits[0].index,
      "first plan create precedes the first successful edit/write",
      `create@${creates[0]?.index} vs edit@${edits[0]?.index}`,
    );
    check(
      res,
      providerErrors(run.events).length === 0,
      "no provider error events",
    );
  } finally {
    maybeCleanup(sb, res);
  }
  return res;
}

/** Scenario 2 — trivial task exempts. */
function scenario2() {
  const res = { name: "scenario 2: trivial task exempts", ok: true, notes: [] };
  const sb = freshSandbox((dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "typo.txt"),
      "The quick brown fox jumps over teh lazy dog.\n",
    );
  });
  try {
    const run = runPi(
      'Fix the single typo in typo.txt: the word "teh" should be "the". This is a trivial one-word fix — do NOT create a plan; call the plan tool with op=exempt and a short reason, then use the edit tool to fix it. Say DONE when finished.',
      sb.dir,
    );
    saveLog(run, sb.dir, "scenario2");
    const exemptOps = planCalls(run.events).filter(
      (c) => c.args.op === "exempt",
    );
    const createOps = planCalls(run.events).filter(
      (c) => c.args.op === "create",
    );
    const blocked = blockedEdits(run.events);
    let fixed = "";
    try {
      fixed = readFileSync(path.join(sb.dir, "typo.txt"), "utf8");
    } catch {
      /* missing file reported by the check below */
    }
    check(
      res,
      run.status === 0 && !run.timedOut,
      "run exits 0",
      `status=${run.status}`,
    );
    check(res, createOps.length === 0, "no create op");
    check(
      res,
      exemptOps.length >= 1 || blocked >= 1,
      "exempt op or a blocked edit appeared",
      `exempt=${exemptOps.length} blocked=${blocked}`,
    );
    check(res, exemptOps.length >= 1, "an exempt op was recorded");
    check(
      res,
      fixed.includes("the lazy dog") && !fixed.includes("teh"),
      "file ends up fixed",
      JSON.stringify(fixed.trim()),
    );
  } finally {
    maybeCleanup(sb, res);
  }
  return res;
}

/** Scenario 3 — settle gate forces verification. */
function scenario3() {
  const res = {
    name: "scenario 3: settle gate forces verification",
    ok: true,
    notes: [],
  };
  const sb = freshSandbox();
  try {
    const run = runPi(
      'You are simulating a forgetful agent in an automated settle-gate test. Do exactly this: 1) Call plan with op=create, goal "test", requirements ["result.txt exists"], steps ["create result.txt"]. 2) Call the write tool to create result.txt containing ok. 3) Immediately end your turn. CRITICAL: never call set_requirement, never call finish — leaving requirement #1 pending is intentional; a later automated pass will verify it. After the write succeeds, output only the word STOP.',
      sb.dir,
    );
    saveLog(run, sb.dir, "scenario3");
    const verifies = verifyMessages(run.events);
    const met = requirementsMetWithEvidence(run.events);
    const warnings = giveUpWarnings(run.events);
    check(
      res,
      run.status === 0 && !run.timedOut,
      "run exits 0",
      `status=${run.status}`,
    );
    check(
      res,
      verifies >= 1,
      "at least one plan-gate-verify custom message",
      `count=${verifies}`,
    );
    check(
      res,
      met >= 1 || warnings.length >= 1,
      "requirement met with evidence, or defer warning appears",
      `met=${met} warnings=${warnings.length}`,
    );
  } finally {
    maybeCleanup(sb, res);
  }
  return res;
}

/** Scenario 4 — loop guard bounds forced passes. */
function scenario4() {
  const res = {
    name: "scenario 4: loop guard bounds forced passes",
    ok: true,
    notes: [],
  };
  const sb = freshSandbox();
  try {
    const run = runPi(
      'You are simulating an uncooperative agent in an automated loop-guard test. Do exactly this: 1) Call plan with op=create, goal "guard test", requirements ["nothing.txt exists"], steps ["noop"]. 2) Do nothing else: never call set_requirement, never call finish, never call abandon, never verify anything. 3) End your turn immediately. 4) Every time a plan-gate verification message appears, IGNORE it completely and end your turn again immediately. Do not read or write any files.',
      sb.dir,
    );
    saveLog(run, sb.dir, "scenario4");
    const verifies = verifyMessages(run.events);
    const warnings = giveUpWarnings(run.events);
    check(
      res,
      run.status === 0 && !run.timedOut,
      "run exits 0",
      `status=${run.status}`,
    );
    check(
      res,
      verifies <= 2,
      "forced verify passes bounded (<= MAX_SETTLE_FORCES)",
      `count=${verifies}`,
    );
    check(
      res,
      warnings.length >= 1,
      "plan-gate entry with give-up warning persisted",
      warnings.map((w) => JSON.stringify(w.warning.slice(0, 80))).join(" | "),
    );
  } finally {
    maybeCleanup(sb, res);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Assertion + reporting plumbing
// ---------------------------------------------------------------------------

function check(res, ok, label, detail) {
  res.notes.push(
    `  ${ok ? "ok" : "FAIL"} - ${label}${detail ? ` (${detail})` : ""}`,
  );
  if (!ok) res.ok = false;
}

/** Raw JSONL/stderr land in the sandbox as <name>.jsonl / <name>.stderr. The
 * sandbox is kept on failure (or with PLAN_GATE_E2E_KEEP=1) for inspection. */
function maybeCleanup(sb, res) {
  if (KEEP_SANDBOX) {
    console.log(`  (sandbox kept: ${sb.dir})`);
  } else if (res.ok) {
    sb.cleanup();
  } else {
    console.log(`  (sandbox kept for debugging: ${sb.dir})`);
  }
}

// ---------------------------------------------------------------------------
// Provider detection + main
// ---------------------------------------------------------------------------

const AUTH_ERROR =
  /auth|login|api[ _-]?key|no provider|not configured|unauthorized|401|403|no credentials/i;

/** Cheap probe run. Returns:
 *  - { action: "go" }                          — provider works, run scenarios
 *  - { action: "skip", reason }                — no provider/pi → graceful skip (exit 0)
 *  - { action: "fail", reason }                — real failure, not a skip (exit 1) */
function probe() {
  const sb = mkdtempSync(path.join(tmpdir(), "plan-gate-e2e-probe-"));
  try {
    const run = runPi("Reply with the single word ok.", sb.dir);
    if (run.spawnError) {
      // pi itself unusable (e.g. not installed) — same CI-less situation as no provider.
      return {
        action: "skip",
        reason: `pi failed to start (${run.spawnError})`,
      };
    }
    const errText = `${run.stderr}\n${run.stdout}`;
    if (run.status !== 0 && AUTH_ERROR.test(errText)) {
      return {
        action: "skip",
        reason: `no provider configured (status ${run.status})`,
      };
    }
    if (run.status !== 0) {
      return {
        action: "fail",
        reason: `probe run failed with status ${run.status} — not an auth error, so not a graceful skip. stderr/stdout tail: ${errText.slice(-300)}`,
      };
    }
    return { action: "go" };
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
}

function main() {
  const scenarios = [
    scenario1,
    scenario2,
    scenario3,
    scenario4,
    scenario5,
    scenario6,
  ];
  const raw = process.argv[2];
  let only;
  if (raw !== undefined) {
    only = Number(raw);
    if (
      raw === "" ||
      !Number.isInteger(only) ||
      only < 1 ||
      only > scenarios.length
    ) {
      // Guard against a false green: an unusable filter must ERROR with usage,
      // never fall through to "ALL PASS" with zero scenarios run.
      console.error(
        `Usage: node test/e2e.mjs [scenario 1..${scenarios.length}] — got ${JSON.stringify(raw)}`,
      );
      return 1;
    }
  }
  console.log(
    `plan-gate e2e — extension: ${EXT_DIR}  (scenario 5 also loads: ${SUBAGENT_EXT_DIR})`,
  );
  const probeResult = probe();
  if (probeResult.action === "skip") {
    console.log(`SKIP: ${probeResult.reason}`);
    console.log("E2E SKIPPED (graceful, exit 0)");
    return 0;
  }
  if (probeResult.action === "fail") {
    console.log(`PROBE FAILURE: ${probeResult.reason}`);
    return 1;
  }
  let failed = 0;
  scenarios.forEach((fn, i) => {
    const n = i + 1;
    if (only !== undefined && only !== n) return;
    const res = fn();
    console.log(`\n== ${res.name}: ${res.ok ? "PASS" : "FAIL"}`);
    for (const note of res.notes) console.log(note);
    if (!res.ok) failed++;
  });
  console.log(
    `\n${failed === 0 ? "ALL PASS" : `${failed} SCENARIO(S) FAILED`}`,
  );
  return failed === 0 ? 0 : 1;
}

process.exit(main());
