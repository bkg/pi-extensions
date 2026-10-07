/**
 * plan-gate extension — pi-facing wiring.
 *
 * Registers the `plan` tool, gates edit/write behind an active plan (or
 * exemption), injects the plan-first guideline and live plan status into the
 * model's context, expires exemptions on the next user message, and rebuilds
 * state from the session on session start / tree switches.
 *
 * All decision logic lives in the pure modules (state.ts, gates.ts, rebuild.ts,
 * inject.ts, tools.ts); every handler here is thin and wrapped in try/catch so
 * a fault notifies the user and fails OPEN (handlers returning undefined never
 * block anything — a throwing tool_call handler would otherwise block the tool
 * and brick editing).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { shouldBlockEdit } from "./gates.ts";
import {
  STATUS_CUSTOM_TYPE,
  buildGuidelineMessage,
  buildStatusMessage,
  stripPlanGateMessages,
} from "./inject.ts";
import { rebuildFromEntries, type RebuildEntry } from "./rebuild.ts";
import { clearExemption, initialGateState, setEnabled, type GateState } from "./state.ts";
import { PLAN_TOOL_DESCRIPTION, PlanParams, executePlanOp, type PlanParamsType } from "./tools.ts";
import { statusText } from "./widget.ts";

/** `details` payload attached to every plan tool result (also read by rebuild.ts). */
interface PlanDetails {
  op: PlanParamsType["op"];
  state: GateState;
}

export default function planGate(pi: ExtensionAPI): void {
  // Kill switch: PLAN_GATE_DISABLED (set for subagent children) disables gating.
  // Re-applied after every rebuild (below): on a branch without plan-gate entries
  // rebuildFromEntries() falls back to initialGateState(), which would silently
  // resurrect gating in a child that must stay ungated.
  const KILL_SWITCH = !!process.env.PLAN_GATE_DISABLED;

  function applyKillSwitch(s: GateState): GateState {
    return KILL_SWITCH ? setEnabled(s, false) : s;
  }

  let state: GateState = applyKillSwitch(initialGateState());

  function persist(): void {
    pi.appendEntry("plan-gate", { state });
  }

  function updateUi(ctx: ExtensionContext): void {
    if (ctx.mode === "tui") ctx.ui.setStatus("plan-gate", statusText(state));
  }

  /** Fail-open error path: notify (when UI exists) and return undefined. */
  function fail(err: unknown, ctx: ExtensionContext): undefined {
    if (ctx.hasUI) ctx.ui.notify(String(err), "error");
    return undefined;
  }

  // -- 1. The plan tool ------------------------------------------------------

  pi.registerTool({
    name: "plan",
    label: "Plan",
    description: PLAN_TOOL_DESCRIPTION,
    parameters: PlanParams,
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      // StringEnum's TypeBox static type widens `status` to string; the runtime
      // schema still validates it, so narrow at this boundary only.
      const { next, summary } = executePlanOp(state, params as PlanParamsType);
      state = next;
      persist();
      return { content: [{ type: "text", text: summary }], details: { op: params.op, state } };
    },
    renderCall(args, theme, _context) {
      return new Text(theme.fg("toolTitle", theme.bold("plan ")) + theme.fg("muted", args.op), 0, 0);
    },
    renderResult(result, { expanded }, theme, _context) {
      const details = result.details as PlanDetails | undefined;
      const plan = details?.state.plan ?? null;
      if (!plan) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "", 0, 0);
      }
      const lines: string[] = [
        theme.fg("accent", plan.goal) + theme.fg("dim", ` (${plan.status})`),
      ];
      for (const step of plan.steps) {
        const mark =
          step.status === "done" || step.status === "skipped"
            ? theme.fg("success", "☑")
            : theme.fg("muted", "☐");
        lines.push(`${mark} ${theme.fg("muted", `#${step.id}`)} ${step.text}`);
      }
      for (const req of plan.requirements) {
        if (req.status === "met") {
          lines.push(
            `${theme.fg("success", "✓")} ${theme.fg("muted", `#${req.id}`)} ${req.text}` +
              (req.evidence ? ` ${theme.fg("dim", `— ${req.evidence}`)}` : ""),
          );
        } else if (req.status === "failed") {
          lines.push(
            `${theme.fg("error", "✗")} ${theme.fg("muted", `#${req.id}`)} ${req.text}` +
              (req.evidence ? ` ${theme.fg("dim", `— ${req.evidence}`)}` : ""),
          );
        } else {
          lines.push(`${theme.fg("dim", "○")} ${theme.fg("muted", `#${req.id}`)} ${req.text}`);
        }
      }
      const display = expanded ? lines : lines.slice(0, 5);
      let body = display.join("\n");
      if (!expanded && lines.length > display.length) {
        body += `\n${theme.fg("dim", `... ${lines.length - display.length} more`)}`;
      }
      return new Text(body, 0, 0);
    },
  });

  // -- 2. Edit gate: block edit/write without an active plan or exemption ----

  pi.on("tool_call", async (event, ctx) => {
    try {
      const d = shouldBlockEdit(state, event.toolName, !!event.parentToolCallId);
      if (d.block) return { block: true, reason: d.reason };
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 3. Guideline injection when no plan is active -------------------------

  pi.on("before_agent_start", async (_event, ctx) => {
    try {
      if (state.enabled && state.plan?.status !== "active" && !state.exempt) {
        return { message: buildGuidelineMessage() };
      }
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 4. Context: strip stale plan-gate messages, append live status --------

  pi.on("context", async (event, ctx) => {
    try {
      const msgs = stripPlanGateMessages(
        event.messages as ((typeof event.messages)[number] & { customType?: string })[],
      );
      const status = buildStatusMessage(state);
      if (!status) return { messages: msgs };
      const statusAsAgentMessage = {
        role: "user",
        content: status.content,
        customType: STATUS_CUSTOM_TYPE,
        display: false,
        timestamp: Date.now(),
      } as unknown as (typeof event.messages)[number];
      return { messages: [...msgs, statusAsAgentMessage] };
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 5. Exemption expiry: clear on the next non-plan-gate user message -----

  pi.on("message_start", async (event, ctx) => {
    try {
      const m = event.message as { role?: string; customType?: string };
      if (m.role !== "user") return;
      if (typeof m.customType === "string" && m.customType.startsWith("plan-gate")) return;
      if (state.exempt) {
        state = clearExemption(state);
        persist();
      }
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 6. Restore state from the session on start and tree switches ----------

  pi.on("session_start", async (_event, ctx) => {
    try {
      state = applyKillSwitch(
        rebuildFromEntries(ctx.sessionManager.getBranch() as unknown as RebuildEntry[]),
      );
      updateUi(ctx);
    } catch (err) {
      return fail(err, ctx);
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    try {
      state = applyKillSwitch(
        rebuildFromEntries(ctx.sessionManager.getBranch() as unknown as RebuildEntry[]),
      );
      updateUi(ctx);
    } catch (err) {
      return fail(err, ctx);
    }
  });
}
