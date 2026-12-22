import * as os from "node:os";
import {
  formatReadLineRange,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { RunActivity, UsageStats } from "./activity.ts";

export interface Utf8Truncation {
  text: string;
  omittedBytes: number;
  truncated: boolean;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): Utf8Truncation {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { text, omittedBytes: 0, truncated: false };
  }

  let kept = "";
  let keptBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (keptBytes + charBytes > maxBytes) break;
    kept += char;
    keptBytes += charBytes;
  }
  return { text: kept, omittedBytes: totalBytes - keptBytes, truncated: true };
}

export function truncateUtf8(
  text: string,
  maxBytes: number,
  suffix: string,
): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maxBytes) return suffix.slice(0, maxBytes);
  return truncateUtf8Bytes(text, maxBytes - suffixBytes).text + suffix;
}

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

export function formatUsageStats(usage: UsageStats, model?: string): string {
  const parts: string[] = [];
  if (usage.turns)
    parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens && usage.contextTokens > 0) {
    parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  }
  if (model) parts.push(model);
  return parts.join(" ");
}

export function formatToolCall(
  toolName: string,
  args: Record<string, unknown>,
  themeFg: (color: ThemeColor, text: string) => string,
): string {
  const shortenPath = (p: string) => {
    const home = os.homedir();
    return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
  };

  switch (toolName) {
    case "bash": {
      const command = (args.command as string) || "...";
      const preview =
        command.length > 60 ? `${command.slice(0, 60)}...` : command;
      return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
    }
    case "read": {
      const rawPath = (args.file_path || args.path || "...") as string;
      const filePath = shortenPath(rawPath);
      const lineRange = formatReadLineRange(args.offset, args.limit);
      let text = themeFg("accent", filePath);
      if (lineRange) {
        text += themeFg("warning", lineRange);
      }
      return themeFg("muted", "read ") + text;
    }
    case "write": {
      const rawPath = (args.file_path || args.path || "...") as string;
      const filePath = shortenPath(rawPath);
      const content = (args.content || "") as string;
      const lines = content.split("\n").length;
      let text = themeFg("muted", "write ") + themeFg("accent", filePath);
      if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
      return text;
    }
    case "edit": {
      const rawPath = (args.file_path || args.path || "...") as string;
      return (
        themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath))
      );
    }
    case "ls": {
      const rawPath = (args.path || ".") as string;
      return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
    }
    case "find": {
      const pattern = (args.pattern || "*") as string;
      const rawPath = (args.path || ".") as string;
      return (
        themeFg("muted", "find ") +
        themeFg("accent", pattern) +
        themeFg("dim", ` in ${shortenPath(rawPath)}`)
      );
    }
    case "grep": {
      const pattern = (args.pattern || "") as string;
      const rawPath = (args.path || ".") as string;
      return (
        themeFg("muted", "grep ") +
        themeFg("accent", `/${pattern}/`) +
        themeFg("dim", ` in ${shortenPath(rawPath)}`)
      );
    }
    default: {
      const argsStr = JSON.stringify(args);
      const preview =
        argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
      return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
    }
  }
}

export function formatDuration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  return `${Math.floor(ms / 60_000)}m ${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}s`;
}

export function formatActivity(
  run: RunActivity,
  now: number,
  themeFg: (color: ThemeColor, text: string) => string,
): string {
  if (run.status === "pending") return "queued";
  if (run.status !== "running") return formatDuration(run.elapsedMs(now));

  const elapsed = formatDuration(run.elapsedMs(now));
  let state: string;
  if (run.eventCount === 0) {
    state = "starting";
  } else if (run.currentTool) {
    const tool = run.currentTool;
    state = `${formatToolCall(tool.toolName, tool.args, themeFg)} · ${formatDuration(now - tool.startedAt)}`;
  } else if (run.toolDrafts.size > 0) {
    const latest = Array.from(run.toolDrafts.values()).sort(
      (a, b) => b.contentIndex - a.contentIndex,
    )[0];
    state = `calling ${latest.toolName}…`;
  } else if (
    Array.from(run.draft.values()).some((draft) => draft.kind === "text")
  ) {
    state = "writing…";
  } else if (
    Array.from(run.draft.values()).some((draft) => draft.kind === "thinking")
  ) {
    state = "thinking…";
  } else {
    state = "waiting for model…";
  }

  let text = `${elapsed} · ${state}`;
  if (run.isQuiet(now)) {
    text += themeFg(
      "warning",
      ` · quiet ${formatDuration(now - run.lastEventAt)}`,
    );
  }
  return text;
}
