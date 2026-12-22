/**
 * plan-gate extension — pi-facing wiring.
 *
 * Registers the `plan` tool, gates edit/write behind an active plan (or
 * exemption), injects the plan-first guideline and live plan status into the
 * model's context, forces verification passes at settle time while plan
 * requirements are unresolved, expires exemptions on the next user message,
 * provides the /plan-gate command (status / on|off), and rebuilds state from
 * the session on session start / tree switches.
 *
 * All decision logic lives in the pure modules (state.ts, gates.ts, rebuild.ts,
 * inject.ts, tools.ts); every handler here is thin and wrapped in try/catch so
 * a fault notifies the user and fails OPEN (handlers returning undefined never
 * block anything — a throwing tool_call handler would otherwise block the tool
 * and brick editing).
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { shouldBlockEdit, settleDecision } from "./gates.ts";
import {
  STATUS_CUSTOM_TYPE,
  buildGuidelineMessage,
  buildStatusMessage,
  prunePlanGateMessages,
} from "./inject.ts";
import {
  rebuildFromEntries,
  isValidGateState,
  type RebuildEntry,
} from "./rebuild.ts";
import {
  clearExemption,
  completePlan,
  initialGateState,
  noteSettleForced,
  setEnabled,
  type GateState,
} from "./state.ts";
import {
  PLAN_TOOL_DESCRIPTION,
  PlanParams,
  executePlanOp,
  type PlanParamsType,
} from "./tools.ts";
import { planSummaryText, statusText } from "./widget.ts";

/** `details` payload attached to every plan tool result (also read by rebuild.ts). */
interface PlanDetails {
  op: PlanParamsType["op"];
  state: GateState;
}

/** First line of a (possibly multi-line) warning, for the compact entry renderer. */
function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

/** Compact one-line state description for the "plan-gate" entry renderer. */
function describeState(raw: unknown): string {
  if (isValidGateState(raw)) {
    if (raw.plan !== null && raw.plan.status === "active") {
      const done = raw.plan.steps.filter(
        (st) => st.status === "done" || st.status === "skipped",
      ).length;
      const met = raw.plan.requirements.filter(
        (r) => r.status === "met",
      ).length;
      return `plan active: steps ${done}/${raw.plan.steps.length} · reqs ${met}/${raw.plan.requirements.length}`;
    }
    return "no active plan";
  }
  return "unknown state";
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
    async execute(_id, params, _signal, _onUpdate, ctx) {
      // StringEnum's TypeBox static type widens `status` to string; the runtime
      // schema still validates it, so narrow at this boundary only.
      const { next, summary } = executePlanOp(state, params as PlanParamsType);
      state = next;
      persist();
      updateUi(ctx); // refresh the footer right after the plan state changes
      return {
        content: [{ type: "text", text: summary }],
        details: { op: params.op, state },
      };
    },
    renderCall(args, theme, _context) {
      return new Text(
        theme.fg("toolTitle", theme.bold("plan ")) + theme.fg("muted", args.op),
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme, _context) {
      const details = result.details as PlanDetails | undefined;
      const plan = details?.state?.plan ?? null;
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
          lines.push(
            `${theme.fg("dim", "○")} ${theme.fg("muted", `#${req.id}`)} ${req.text}`,
          );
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
      const d = shouldBlockEdit(
        state,
        event.toolName,
        !!event.parentToolCallId,
      );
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

  // -- 4. Context: prune stale copies, keep guideline+verify visible, append status

  // Pi runs transformContext (this handler) before convertToLlm, so the
  // transcript's plan-gate custom messages arrive here verbatim. prune()
  // drops only per-request artifacts (old status) and dedupes the guideline to
  // its latest copy; the settle gate's plan-gate-verify messages STAY in the
  // request — a forced pass's instructions must reach the model.
  pi.on("context", async (event, ctx) => {
    try {
      const msgs = prunePlanGateMessages(
        event.messages as ((typeof event.messages)[number] & {
          customType?: string;
        })[],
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
      if (
        typeof m.customType === "string" &&
        m.customType.startsWith("plan-gate")
      )
        return;
      if (state.exempt) {
        state = clearExemption(state);
        persist();
        updateUi(ctx); // exemption line disappears from the footer immediately
      }
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 6. Restore state from the session on start and tree switches ----------

  pi.on("session_start", async (_event, ctx) => {
    try {
      state = applyKillSwitch(
        rebuildFromEntries(
          ctx.sessionManager.getBranch() as unknown as RebuildEntry[],
        ),
      );
      updateUi(ctx);
    } catch (err) {
      return fail(err, ctx);
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    try {
      state = applyKillSwitch(
        rebuildFromEntries(
          ctx.sessionManager.getBranch() as unknown as RebuildEntry[],
        ),
      );
      updateUi(ctx);
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 7. Settle gate: force a verification pass while requirements remain --

  // pi's emitBoundary REPLACES the draft entry list with a handler result's
  // entries (runner.js: emitBoundary — `if (handlerResult?.entries !== undefined)
  // entries = handlerResult.entries`), so any draft from other extensions (or a
  // previous handler) would be dropped unless we append to event.entries
  // ourselves. Both branches below spread event.entries first.

  pi.on("agent_before_settle", async (event, ctx) => {
    try {
      // event.context.canContinue is false at a natural stop (the last context
      // message is the assistant's own), but a `force` decision re-opens
      // continuation: the framework recomputes canContinue AFTER our
      // custom_message draft commits, and then honors result.continue. So the
      // settle gate decides on the run's outcome instead: only an aborted/errored
      // run counts as "continuation unavailable".
      const canContinue = event.outcome === "completed";
      const d = settleDecision(state, canContinue);
      if (d.action === "allow") return undefined;
      if (d.action === "complete") {
        state = completePlan(state);
        persist();
        updateUi(ctx);
        return undefined;
      }
      if (d.action === "force") {
        state = noteSettleForced(state);
        persist();
        updateUi(ctx); // settle-forces counter changed; refresh the footer
        return {
          continue: true,
          entries: [
            ...event.entries,
            {
              type: "custom_message",
              customType: "plan-gate-verify",
              content: d.message,
              display: true,
            },
          ],
        };
      }
      // defer: loop guard exhausted or continuation unavailable — surface the
      // warning and record it as a non-state "plan-gate" entry.
      if (ctx.hasUI) ctx.ui.notify(d.warning, "warning");
      return {
        entries: [
          ...event.entries,
          {
            type: "custom",
            customType: "plan-gate",
            data: { warning: d.warning },
          },
        ],
      };
    } catch (err) {
      return fail(err, ctx);
    }
  });

  // -- 8. /plan-gate command: show status, or turn the gate on/off ----------

  pi.registerCommand("plan-gate", {
    description: "Show plan status, or /plan-gate on|off",
    handler: async (args, ctx) => {
      try {
        // Notify needs dialog-capable UI; fall back to a display-only message
        // that never triggers a turn (headless/RPC).
        const reply = (text: string, type: "info" | "warning"): void => {
          if (ctx.hasUI) {
            ctx.ui.notify(text, type);
          } else {
            pi.sendMessage(
              {
                customType: "plan-gate-status-reply",
                content: text,
                display: true,
              },
              { triggerTurn: false },
            );
          }
        };
        const arg = args.trim();
        if (arg === "on" || arg === "off") {
          state = setEnabled(state, arg === "on");
          persist();
          updateUi(ctx);
          reply(`plan-gate ${arg === "on" ? "enabled" : "disabled"}.`, "info");
          return;
        }
        if (arg === "") {
          reply(planSummaryText(state), "info");
          return;
        }
        reply("Usage: /plan-gate [on|off]", "warning");
      } catch (err) {
        fail(err, ctx);
      }
    },
  });

  // -- 9. Renderers for persisted entries and forced-verify messages --------

  pi.registerEntryRenderer("plan-gate", (entry, _options, theme) => {
    // Only this extension writes "plan-gate" entries ({ state } on persist,
    // { warning } on defer); entry.data is `unknown`, narrowed here.
    const data = (
      typeof entry.data === "object" && entry.data !== null
        ? entry.data
        : undefined
    ) as { warning?: unknown; state?: unknown } | undefined;
    if (typeof data?.warning === "string" && data.warning.length > 0) {
      return new Text(
        theme.fg("warning", `⚠ plan-gate: ${firstLine(data.warning)}`),
        0,
        0,
      );
    }
    if (data !== undefined && "state" in data) {
      return new Text(
        theme.fg("muted", `plan-gate: ${describeState(data.state)}`),
        0,
        0,
      );
    }
    return undefined;
  });

  pi.registerMessageRenderer(
    "plan-gate-verify",
    (message, _options, theme) =>
      new Text(theme.fg("warning", String(message.content)), 0, 0),
  );
}
