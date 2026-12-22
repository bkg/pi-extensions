import {
  getMarkdownTheme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { type AgentScope } from "./agents.ts";
import {
  emptyUsage,
  isFailedStatus,
  isLiveStatus,
  runId,
  type RunActivity,
  type RunRegistry,
  type UsageStats,
} from "./activity.ts";
import {
  formatActivity,
  formatToolCall,
  formatUsageStats,
} from "./format.ts";
import { SubagentParams } from "./params.ts";
import {
  type DisplayItem,
  getDisplayItems,
  getFailureSummary,
  getFinalOutput,
  type SingleResult,
  type SubagentDetails,
} from "./run.ts";

const COLLAPSED_ITEM_COUNT = 10;

type SubagentTool = ToolDefinition<typeof SubagentParams, SubagentDetails>;

export function createRenderers(runs: RunRegistry): {
  renderCall: NonNullable<SubagentTool["renderCall"]>;
  renderResult: NonNullable<SubagentTool["renderResult"]>;
} {
  const renderCall: NonNullable<SubagentTool["renderCall"]> = (
    args,
    theme,
    _context,
  ) => {
      const scope = (args.agentScope ?? "user") as AgentScope;
      if (args.chain && args.chain.length > 0) {
        let text =
          theme.fg("toolTitle", theme.bold("subagent ")) +
          theme.fg("accent", `chain (${args.chain.length} steps)`) +
          theme.fg("muted", ` [${scope}]`);
        for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
          const step = args.chain[i];
          const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
          const preview =
            cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
          text +=
            "\n  " +
            theme.fg("muted", `${i + 1}.`) +
            " " +
            theme.fg("accent", step.agent) +
            theme.fg("dim", ` ${preview}`);
        }
        if (args.chain.length > 3)
          text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
        return new Text(text, 0, 0);
      }
      if (args.tasks && args.tasks.length > 0) {
        let text =
          theme.fg("toolTitle", theme.bold("subagent ")) +
          theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
          theme.fg("muted", ` [${scope}]`);
        for (const t of args.tasks.slice(0, 3)) {
          const preview =
            t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
          text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
        }
        if (args.tasks.length > 3)
          text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
        return new Text(text, 0, 0);
      }
      const agentName = args.agent || "...";
      const preview = args.task
        ? args.task.length > 60
          ? `${args.task.slice(0, 60)}...`
          : args.task
        : "...";
      let text =
        theme.fg("toolTitle", theme.bold("subagent ")) +
        theme.fg("accent", agentName) +
        theme.fg("muted", ` [${scope}]`);
      text += `\n  ${theme.fg("dim", preview)}`;
      return new Text(text, 0, 0);
  };

  const renderResult: NonNullable<SubagentTool["renderResult"]> = (
    result,
    { expanded },
    theme,
    context,
  ) => {
      for (const run of runs.forTool(context.toolCallId)) {
        if (isLiveStatus(run.status)) {
          runs.attachInvalidator(run.id, context.invalidate);
        }
      }
      const details = result.details as SubagentDetails | undefined;
      if (!details || details.results.length === 0) {
        const text = result.content[0];
        return new Text(
          text?.type === "text" ? text.text : "(no output)",
          0,
          0,
        );
      }

      const mdTheme = getMarkdownTheme();

      const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
        const toShow = limit ? items.slice(-limit) : items;
        const skipped =
          limit && items.length > limit ? items.length - limit : 0;
        let text = "";
        if (skipped > 0)
          text += theme.fg("muted", `... ${skipped} earlier items\n`);
        for (const item of toShow) {
          if (item.type === "text") {
            const preview = expanded
              ? item.text
              : item.text.split("\n").slice(0, 3).join("\n");
            text += `${theme.fg("toolOutput", preview)}\n`;
          } else {
            text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
          }
        }
        return text.trimEnd();
      };

      const resultIcon = (child: SingleResult): string => {
        if (isLiveStatus(child.status)) {
          return theme.fg("warning", "⏳");
        }
        if (isFailedStatus(child.status)) return theme.fg("error", "✗");
        return theme.fg("success", "✓");
      };

      const suffix = (run: RunActivity | undefined) =>
        run
          ? ` · ${formatActivity(run, Date.now(), theme.fg.bind(theme))}`
          : "";

      const appendFailureLines = (container: Container, r: SingleResult) => {
        if (isFailedStatus(r.status) && r.errorMessage)
          container.addChild(
            new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0),
          );
        if (r.terminationSignal)
          container.addChild(
            new Text(
              theme.fg("error", `Signal: ${r.terminationSignal}`),
              0,
              0,
            ),
          );
        if (r.stderr.trim())
          container.addChild(
            new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0),
          );
      };

      const appendToolCalls = (
        container: Container,
        displayItems: DisplayItem[],
      ) => {
        for (const item of displayItems) {
          if (item.type === "toolCall") {
            container.addChild(
              new Text(
                theme.fg("muted", "→ ") +
                  formatToolCall(item.name, item.args, theme.fg.bind(theme)),
                0,
                0,
              ),
            );
          }
        }
      };

      const appendFinalOutput = (
        container: Container,
        finalOutput: string,
      ) => {
        if (!finalOutput) return;
        container.addChild(new Spacer(1));
        container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
      };

      const appendExpandedResult = (
        container: Container,
        r: SingleResult,
        header: string,
      ) => {
        container.addChild(new Spacer(1));
        container.addChild(new Text(header, 0, 0));
        container.addChild(
          new Text(
            theme.fg("muted", "Task: ") + theme.fg("dim", r.task),
            0,
            0,
          ),
        );
        appendFailureLines(container, r);
        appendToolCalls(container, getDisplayItems(r.messages));
        appendFinalOutput(container, getFinalOutput(r.messages));
        const usageStr = formatUsageStats(r.usage, r.model);
        if (usageStr)
          container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
      };

      const isRunLive = (run: RunActivity | undefined) =>
        run !== undefined && isLiveStatus(run.status);

      const collapsedItemBody = (
        r: SingleResult,
        run: RunActivity | undefined,
        showStatusPlaceholder = false,
      ) => {
        const displayItems = getDisplayItems(r.messages);
        if (displayItems.length > 0) {
          return `\n${renderDisplayItems(displayItems, 5)}`;
        }
        if (isRunLive(run)) return "";
        const failed = isFailedStatus(r.status);
        let summary = failed ? getFailureSummary(r) : "(no output)";
        if (showStatusPlaceholder && r.status === "pending")
          summary = "(pending...)";
        else if (showStatusPlaceholder && r.status === "running")
          summary = "(running...)";
        return `\n${theme.fg(failed ? "error" : "muted", summary)}`;
      };

      if (details.mode === "single" && details.results.length === 1) {
        const r = details.results[0];
        const isError = isFailedStatus(r.status);
        const isRunning = isLiveStatus(r.status);
        const icon = resultIcon(r);
        const run = runs.get(runId(context.toolCallId, "single"));
        const runLive = isRunLive(run);
        const displayItems = getDisplayItems(r.messages);
        const finalOutput = getFinalOutput(r.messages);

        if (expanded) {
          const container = new Container();
          let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
          if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
          else if (isError)
            header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
          header += suffix(run);
          container.addChild(new Text(header, 0, 0));
          appendFailureLines(container, r);
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
          container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
          container.addChild(new Spacer(1));
          container.addChild(
            new Text(theme.fg("muted", "─── Output ───"), 0, 0),
          );
          if (displayItems.length === 0 && !finalOutput) {
            container.addChild(
              new Text(theme.fg("muted", "(no output)"), 0, 0),
            );
          } else {
            appendToolCalls(container, displayItems);
            appendFinalOutput(container, finalOutput);
          }
          const usageStr = formatUsageStats(r.usage, r.model);
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
          }
          return container;
        }

        let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
        if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
        else if (isError)
          text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
        text += suffix(run);
        if (isError && r.errorMessage)
          text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
        else if (displayItems.length === 0) {
          if (!runLive) text += `\n${theme.fg("muted", "(no output)")}`;
        } else {
          text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
          if (displayItems.length > COLLAPSED_ITEM_COUNT)
            text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        }
        const usageStr = formatUsageStats(r.usage, r.model);
        if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
        return new Text(text, 0, 0);
      }

      const aggregateUsage = (results: SingleResult[]): UsageStats => {
        const total: UsageStats = emptyUsage();
        for (const result of results) {
          total.input += result.usage.input;
          total.output += result.usage.output;
          total.cacheRead += result.usage.cacheRead;
          total.cacheWrite += result.usage.cacheWrite;
          total.cost += result.usage.cost;
          total.turns += result.usage.turns;
        }
        return total;
      };

      if (details.mode === "chain") {
        const successCount = details.results.filter(
          (result) => result.status === "completed",
        ).length;
        const hasActive = details.results.some((result) =>
          isLiveStatus(result.status),
        );
        let icon = theme.fg("error", "✗");
        if (hasActive) icon = theme.fg("warning", "⏳");
        else if (successCount === details.results.length)
          icon = theme.fg("success", "✓");

        if (expanded) {
          const container = new Container();
          container.addChild(
            new Text(
              icon +
                " " +
                theme.fg("toolTitle", theme.bold("chain ")) +
                theme.fg(
                  "accent",
                  `${successCount}/${details.results.length} steps`,
                ),
              0,
              0,
            ),
          );

          for (const r of details.results) {
            const header =
              `${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${resultIcon(r)}${suffix(
                runs.get(runId(context.toolCallId, "chain", r.step)),
              )}`;
            appendExpandedResult(container, r, header);
          }

          const usageStr = formatUsageStats(aggregateUsage(details.results));
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(
              new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0),
            );
          }
          return container;
        }

        let text =
          icon +
          " " +
          theme.fg("toolTitle", theme.bold("chain ")) +
          theme.fg("accent", `${successCount}/${details.results.length} steps`);
        for (const r of details.results) {
          const run = runs.get(runId(context.toolCallId, "chain", r.step));
          text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${resultIcon(r)}${suffix(run)}`;
          text += collapsedItemBody(r, run);
        }
        const usageStr = formatUsageStats(aggregateUsage(details.results));
        if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
        text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        return new Text(text, 0, 0);
      }

      if (details.mode === "parallel") {
        const running = details.results.filter(
          (result) => result.status === "running",
        ).length;
        const pending = details.results.filter(
          (result) => result.status === "pending",
        ).length;
        const successCount = details.results.filter(
          (result) => result.status === "completed",
        ).length;
        const failCount = details.results.filter((result) =>
          isFailedStatus(result.status),
        ).length;
        const isRunning = running > 0 || pending > 0;
        let icon = theme.fg("success", "✓");
        if (isRunning) icon = theme.fg("warning", "⏳");
        else if (failCount > 0) icon = theme.fg("warning", "◐");
        const status = isRunning
          ? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
          : `${successCount}/${details.results.length} tasks`;

        if (expanded && !isRunning) {
          const container = new Container();
          container.addChild(
            new Text(
              `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
              0,
              0,
            ),
          );

          for (const [i, r] of details.results.entries()) {
            const header =
              `${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${resultIcon(r)}${suffix(
                runs.get(runId(context.toolCallId, "parallel", i)),
              )}`;
            appendExpandedResult(container, r, header);
          }

          const usageStr = formatUsageStats(aggregateUsage(details.results));
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(
              new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0),
            );
          }
          return container;
        }

        let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
        for (const [i, r] of details.results.entries()) {
          const run = runs.get(runId(context.toolCallId, "parallel", i));
          text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${resultIcon(r)}${suffix(run)}`;
          text += collapsedItemBody(r, run, true);
        }
        if (!isRunning) {
          const usageStr = formatUsageStats(aggregateUsage(details.results));
          if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
        }
        if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        return new Text(text, 0, 0);
      }

      const text = result.content[0];
      return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
  };

  return { renderCall, renderResult };
}
