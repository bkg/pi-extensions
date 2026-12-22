import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type KeybindingsManager,
  Markdown,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { RunActivity, RunRegistry } from "./activity.ts";
import {
  formatActivity,
  formatDuration,
  formatToolCall,
  formatUsageStats,
} from "./format.ts";

export type TranscriptBlock =
  | { kind: "task"; text: string }
  | { kind: "text"; text: string; streaming: boolean }
  | { kind: "thinking"; text: string }
  | {
      kind: "toolCall";
      toolCallId?: string;
      toolName: string;
      args: Record<string, unknown>;
      live?: boolean;
      elapsedMs?: number;
    }
  | {
      kind: "toolResult";
      toolCallId: string;
      toolName: string;
      text: string;
      isError: boolean;
    }
  | { kind: "notice"; text: string; level?: "warning" | "error" };

const MAX_TRANSCRIPT_BLOCKS = 500;
const MAX_BLOCK_BYTES = 8192;
const TOOL_RESULT_MAX_LINES = 8;
const TOOL_RESULT_MAX_BYTES = 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLive(run: RunActivity): boolean {
  return run.status === "pending" || run.status === "running";
}

export function filterRuns(
  runs: RunActivity[],
  filter?: string,
): RunActivity[] {
  const query = filter?.trim().toLowerCase();
  const matched = query
    ? runs.filter(
        (run) =>
          run.agent.toLowerCase().includes(query) ||
          run.id.toLowerCase().includes(query),
      )
    : [...runs];
  return matched.sort((a, b) => {
    const aLive = isLive(a);
    const bLive = isLive(b);
    if (aLive !== bLive) return aLive ? -1 : 1;
    if (aLive) return b.startedAt - a.startedAt;
    return (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
  });
}

function truncateUtf8(text: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const target = maxBytes - Buffer.byteLength(suffix, "utf8");
  if (target <= 0) return suffix.slice(0, maxBytes);
  let output = "";
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > target) break;
    output += char;
    bytes += charBytes;
  }
  return output + suffix;
}

function previewToolResult(content: unknown): string {
  const labels: string[] = [];
  const textLines: string[] = [];
  if (typeof content === "string") {
    textLines.push(...content.split("\n"));
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (
        isRecord(item) &&
        item.type === "text" &&
        typeof item.text === "string"
      ) {
        textLines.push(...item.text.split("\n"));
      } else if (isRecord(item) && item.type === "image") {
        labels.push("[image]");
      } else {
        labels.push("[content]");
      }
    }
  } else if (isRecord(content) && typeof content.text === "string") {
    textLines.push(...content.text.split("\n"));
  }

  let lines = labels.length > 0 ? [labels.join(" "), ...textLines] : textLines;
  const omitted = lines.length > TOOL_RESULT_MAX_LINES;
  lines = lines.slice(0, TOOL_RESULT_MAX_LINES);
  if (omitted && lines.length === TOOL_RESULT_MAX_LINES) {
    lines[lines.length - 1] = `${lines[lines.length - 1]} …`;
  }
  return truncateUtf8(lines.join("\n"), TOOL_RESULT_MAX_BYTES, " …");
}

export function buildTranscriptBlocks(
  run: RunActivity,
  showThinking: boolean,
  now = Date.now(),
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [{ kind: "task", text: run.task }];

  for (const message of run.messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text") {
          blocks.push({ kind: "text", text: part.text, streaming: false });
        } else if (part.type === "thinking") {
          if (showThinking)
            blocks.push({ kind: "thinking", text: part.thinking });
        } else if (part.type === "toolCall") {
          blocks.push({
            kind: "toolCall",
            toolCallId: part.id,
            toolName: part.name,
            args: part.arguments as Record<string, unknown>,
          });
        }
      }
    } else if (message.role === "toolResult") {
      blocks.push({
        kind: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        text: previewToolResult(message.content),
        isError: message.isError,
      });
    }
  }

  for (const [, draft] of Array.from(run.draft.entries()).sort(
    (a, b) => a[0] - b[0],
  )) {
    if (draft.kind === "text") {
      blocks.push({
        kind: "text",
        text: draft.text,
        streaming: run.status === "running",
      });
    } else if (showThinking) {
      blocks.push({ kind: "thinking", text: draft.text });
    }
  }

  for (const [, draft] of Array.from(run.toolDrafts.entries()).sort(
    (a, b) => a[0] - b[0],
  )) {
    blocks.push({
      kind: "toolCall",
      toolCallId: draft.toolCallId,
      toolName: draft.toolName,
      args: draft.args ?? {},
      live: true,
      elapsedMs: now - draft.startedAt,
    });
  }

  if (run.currentTool) {
    const existing = blocks.find(
      (block): block is Extract<TranscriptBlock, { kind: "toolCall" }> =>
        block.kind === "toolCall" &&
        block.toolCallId === run.currentTool?.toolCallId,
    );
    if (existing) {
      existing.live = true;
      existing.elapsedMs = now - run.currentTool.startedAt;
    } else {
      blocks.push({
        kind: "toolCall",
        toolCallId: run.currentTool.toolCallId,
        toolName: run.currentTool.toolName,
        args: run.currentTool.args,
        live: true,
        elapsedMs: now - run.currentTool.startedAt,
      });
    }
  }

  const failed = run.status === "failed" || run.status === "aborted";
  if (failed && run.errorMessage) {
    blocks.push({
      kind: "notice",
      text: `Error: ${run.errorMessage}`,
      level: "error",
    });
  }
  if (run.stderrTail.length > 0) {
    blocks.push({
      kind: "notice",
      text: `stderr: ${run.stderrTail.join("\n")}`,
      level: failed ? "error" : "warning",
    });
  }
  return blocks;
}

export function capTranscriptBlocks(
  blocks: TranscriptBlock[],
): TranscriptBlock[] {
  const kept =
    blocks.length > MAX_TRANSCRIPT_BLOCKS
      ? [
          { kind: "notice" as const, text: "⚠ earlier output omitted" },
          ...blocks.slice(-MAX_TRANSCRIPT_BLOCKS),
        ]
      : blocks;

  return kept.map((block) => {
    if (
      block.kind === "task" ||
      block.kind === "text" ||
      block.kind === "thinking" ||
      block.kind === "toolResult" ||
      block.kind === "notice"
    ) {
      const text = truncateUtf8(block.text, MAX_BLOCK_BYTES, "\n… (truncated)");
      if (text !== block.text) return { ...block, text };
    }
    return block;
  });
}

const DRAWER_FRAME_LINES = 5;
const ABORT_ARM_MS = 2000;

export function sliceViewport<T>(
  lines: T[],
  scrollTop: number,
  height: number,
): { lines: T[]; scrollTop: number } {
  const maxScroll = Math.max(0, lines.length - height);
  const clamped = Math.max(0, Math.min(scrollTop, maxScroll));
  return { lines: lines.slice(clamped, clamped + height), scrollTop: clamped };
}

export interface AgentDrawerOptions {
  runs: RunRegistry;
  theme: Theme;
  keybindings: KeybindingsManager;
  requestRender: () => void;
  done: () => void;
  maxHeight: () => number;
  filter?: string;
  initialRunId?: string;
}

export class AgentDrawer implements Component {
  private options: AgentDrawerOptions;
  private mode: "list" | "transcript";
  private selectedIndex = 0;
  private scrollTop = 0;
  private follow = true;
  private showThinking = false;
  private openedFromList = false;
  private abortArm:
    { runId: string; timer: ReturnType<typeof setTimeout> } | undefined;
  private openRunId?: string;
  private unsubscribe: () => void;
  private closed = false;

  constructor(options: AgentDrawerOptions) {
    this.options = options;
    const matching = filterRuns(options.runs.list(), options.filter);
    if (options.initialRunId) {
      this.mode = "transcript";
      this.openRunId = options.initialRunId;
    } else if (matching.length === 1) {
      this.mode = "transcript";
      this.openRunId = matching[0].id;
    } else {
      this.mode = "list";
    }
    this.unsubscribe = options.runs.addListener(() =>
      this.options.requestRender(),
    );
  }

  invalidate(): void {}

  private clearAbortArm(): void {
    if (!this.abortArm) return;
    clearTimeout(this.abortArm.timer);
    this.abortArm = undefined;
  }

  private bodyHeight(): number {
    return Math.max(
      1,
      Math.max(5, this.options.maxHeight()) - DRAWER_FRAME_LINES,
    );
  }

  private armAbort(run: RunActivity | undefined): void {
    if (!run || !isLive(run)) return;
    if (this.abortArm?.runId === run.id) {
      this.clearAbortArm();
      this.options.runs.abort(run.id);
      this.options.requestRender();
      return;
    }
    this.clearAbortArm();
    const timer = setTimeout(() => {
      this.abortArm = undefined;
      this.options.requestRender();
    }, ABORT_ARM_MS);
    this.abortArm = { runId: run.id, timer };
    this.options.requestRender();
  }

  private openTranscript(runId: string, openedFromList: boolean): void {
    this.clearAbortArm();
    this.mode = "transcript";
    this.openRunId = runId;
    this.openedFromList = openedFromList;
    this.scrollTop = 0;
    this.follow = true;
    this.options.requestRender();
  }

  private frameContent(text: string, width: number): string {
    const inner = Math.max(0, width - 4);
    if (width < 4) return truncateToWidth(`│${text}│`, width, "…");
    return `│ ${truncateToWidth(text, inner, "…", true)} │`;
  }

  private frameBorder(
    kind: "top" | "middle" | "bottom",
    width: number,
  ): string {
    if (width <= 1) {
      return truncateToWidth(
        kind === "top" ? "┌" : kind === "middle" ? "├" : "└",
        width,
        "…",
      );
    }
    const left = kind === "top" ? "┌" : kind === "middle" ? "├" : "└";
    const right = kind === "top" ? "┐" : kind === "middle" ? "┤" : "┘";
    if (kind === "top") {
      const prefix = `${left}─ agents `;
      const fill = Math.max(0, width - prefix.length - 1);
      return truncateToWidth(
        `${prefix}${"─".repeat(fill)}${right}`,
        width,
        "…",
      );
    }
    return truncateToWidth(
      `${left}${"─".repeat(Math.max(0, width - 2))}${right}`,
      width,
      "…",
    );
  }

  private renderList(
    bodyHeight: number,
    now: number,
  ): { header: string; body: string[]; footer: string } {
    const theme = this.options.theme;
    const rows = filterRuns(this.options.runs.list(), this.options.filter);
    this.selectedIndex =
      rows.length === 0
        ? 0
        : Math.max(0, Math.min(this.selectedIndex, rows.length - 1));

    const start =
      rows.length === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              this.selectedIndex - Math.floor(bodyHeight / 2),
              Math.max(0, rows.length - bodyHeight),
            ),
          );
    const visibleRows = rows.slice(start, start + bodyHeight);
    const body =
      rows.length === 0
        ? ["No runs"]
        : visibleRows.map((run, offset) => {
            const selected = start + offset === this.selectedIndex;
            const live = isLive(run);
            const failed = run.status === "failed" || run.status === "aborted";
            const icon = live
              ? theme.fg("warning", "⏳")
              : failed
                ? theme.fg("error", "✗")
                : theme.fg("success", "✓");
            const activity = formatActivity(run, now, theme.fg.bind(theme));
            const taskPreview = run.task.replace(/\s+/g, " ").slice(0, 50);
            const failure = failed
              ? ` ${theme.fg("error", run.errorMessage?.trim() || run.status)}`
              : "";
            const line = `${icon} ${run.agent} ${activity}${failure}  ${taskPreview}`;
            return selected ? theme.fg("accent", `› ${line}`) : `  ${line}`;
          });

    const footer = this.abortArm
      ? "press k again to abort · ↑↓ move · enter open · k abort · esc close"
      : "↑↓ move · enter open · k abort · esc close";
    return {
      header: `agents · ${rows.length} run${rows.length === 1 ? "" : "s"}`,
      body,
      footer,
    };
  }

  private renderBlockLines(
    block: TranscriptBlock,
    innerWidth: number,
    theme: Theme,
  ): string[] {
    const fg = theme.fg.bind(theme);
    switch (block.kind) {
      case "task":
        return [
          ...new Text(
            theme.fg("muted", "Task: ") + theme.fg("dim", block.text),
            0,
            0,
          ).render(innerWidth),
        ];
      case "text": {
        if (block.streaming) {
          return [...new Text(block.text + "▍", 0, 0).render(innerWidth)];
        }
        return [
          ...new Markdown(block.text, 0, 0, getMarkdownTheme()).render(
            innerWidth,
          ),
        ];
      }
      case "thinking":
        return [
          ...new Text(theme.fg("dim", `✎ ${block.text}`), 0, 0).render(
            innerWidth,
          ),
        ];
      case "toolCall": {
        let text =
          theme.fg("muted", "→ ") +
          formatToolCall(block.toolName, block.args, fg);
        if (block.live && block.elapsedMs !== undefined) {
          text += theme.fg(
            "warning",
            ` · ${formatDuration(Math.max(0, block.elapsedMs))}`,
          );
        }
        return [...new Text(text, 0, 0).render(innerWidth)];
      }
      case "toolResult": {
        const color = block.isError ? "error" : "muted";
        const text = block.text
          .split("\n")
          .map((line, index) => (index === 0 ? `  ↳ ${line}` : `    ${line}`))
          .join("\n");
        return [...new Text(theme.fg(color, text), 0, 0).render(innerWidth)];
      }
      case "notice":
        return [
          ...new Text(
            theme.fg(block.level === "error" ? "error" : "warning", block.text),
            0,
            0,
          ).render(innerWidth),
        ];
    }
  }

  private renderTranscript(
    run: RunActivity,
    innerWidth: number,
    bodyHeight: number,
    now: number,
  ): { header: string; body: string[]; footer: string } {
    const theme = this.options.theme;
    const fg = theme.fg.bind(theme);
    const allBlocks = buildTranscriptBlocks(run, this.showThinking, now);
    const toolCount = allBlocks.filter(
      (block) => block.kind === "toolCall",
    ).length;
    const blocks = capTranscriptBlocks(allBlocks);
    const bodyLines = blocks.flatMap((block) =>
      this.renderBlockLines(block, innerWidth, theme),
    );
    const scrollTop = this.follow
      ? Math.max(0, bodyLines.length - bodyHeight)
      : this.scrollTop;
    const viewport = sliceViewport(bodyLines, scrollTop, bodyHeight);
    this.scrollTop = viewport.scrollTop;

    const headerParts = [run.agent, run.status, formatActivity(run, now, fg)];
    if (toolCount > 0)
      headerParts.push(`${toolCount} tool${toolCount === 1 ? "" : "s"}`);
    const stats = formatUsageStats(run.usage);
    if (stats) headerParts.push(stats);
    if (run.model) headerParts.push(run.model);

    const footer = this.abortArm
      ? "press k again to abort · ↑↓ scroll · f follow · t thinking · k abort · esc close"
      : "↑↓ scroll · f follow · t thinking · k abort · esc close";
    return { header: headerParts.join(" · "), body: viewport.lines, footer };
  }

  render(width: number): string[] {
    const maxHeight = Math.max(5, this.options.maxHeight());
    const bodyHeight = Math.max(1, maxHeight - DRAWER_FRAME_LINES);
    const innerWidth = Math.max(1, width - 4);
    const now = Date.now();
    const run = this.openRunId
      ? this.options.runs.get(this.openRunId)
      : undefined;
    const content =
      this.mode === "transcript" && run
        ? this.renderTranscript(run, innerWidth, bodyHeight, now)
        : this.renderList(bodyHeight, now);
    const lines = [
      this.frameBorder("top", width),
      this.frameContent(content.header, width),
      this.frameBorder("middle", width),
      ...content.body.map((line) => this.frameContent(line, width)),
      this.frameContent(content.footer, width),
      this.frameBorder("bottom", width),
    ];
    return lines.slice(0, maxHeight);
  }

  handleInput(data: string): void {
    const kb = this.options.keybindings;
    if (this.mode === "list") {
      const rows = filterRuns(this.options.runs.list(), this.options.filter);
      const maxIndex = Math.max(0, rows.length - 1);
      this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, maxIndex));
      if (kb.matches(data, "tui.select.up")) {
        this.selectedIndex = Math.max(0, this.selectedIndex - 1);
        this.options.requestRender();
      } else if (kb.matches(data, "tui.select.down")) {
        this.selectedIndex = Math.min(maxIndex, this.selectedIndex + 1);
        this.options.requestRender();
      } else if (kb.matches(data, "tui.select.pageUp")) {
        this.selectedIndex = Math.max(
          0,
          this.selectedIndex - this.bodyHeight(),
        );
        this.options.requestRender();
      } else if (kb.matches(data, "tui.select.pageDown")) {
        this.selectedIndex = Math.min(
          maxIndex,
          this.selectedIndex + this.bodyHeight(),
        );
        this.options.requestRender();
      } else if (kb.matches(data, "tui.select.confirm")) {
        const selected = rows[this.selectedIndex];
        if (selected) this.openTranscript(selected.id, true);
      } else if (kb.matches(data, "tui.select.cancel")) {
        this.close();
      } else if (data === "k") {
        this.armAbort(rows[this.selectedIndex]);
      }
      return;
    }

    const run = this.openRunId
      ? this.options.runs.get(this.openRunId)
      : undefined;
    if (!run) {
      this.mode = "list";
      this.options.requestRender();
      return;
    }
    const bodyHeight = this.bodyHeight();
    if (kb.matches(data, "tui.select.up")) {
      this.follow = false;
      this.scrollTop = Math.max(0, this.scrollTop - 1);
      this.options.requestRender();
    } else if (kb.matches(data, "tui.select.down")) {
      if (!this.follow) {
        this.scrollTop += 1;
        this.options.requestRender();
      }
    } else if (kb.matches(data, "tui.select.pageUp")) {
      this.follow = false;
      this.scrollTop = Math.max(0, this.scrollTop - bodyHeight);
      this.options.requestRender();
    } else if (kb.matches(data, "tui.select.pageDown")) {
      if (!this.follow) {
        this.scrollTop += bodyHeight;
        this.options.requestRender();
      }
    } else if (kb.matches(data, "tui.select.cancel")) {
      if (this.abortArm) {
        this.clearAbortArm();
        this.options.requestRender();
      } else if (this.openedFromList) {
        this.mode = "list";
        this.openedFromList = false;
        this.scrollTop = 0;
        this.follow = true;
        this.options.requestRender();
      } else {
        this.close();
      }
    } else if (data === "f") {
      this.follow = true;
      this.options.requestRender();
    } else if (data === "t") {
      this.showThinking = !this.showThinking;
      this.options.requestRender();
    } else if (data === "k") {
      this.armAbort(run);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearAbortArm();
    this.unsubscribe();
    this.options.done();
  }

  dispose(): void {
    this.closed = true;
    this.clearAbortArm();
    this.unsubscribe();
  }
}

export function registerAgentDrawer(pi: ExtensionAPI, runs: RunRegistry): void {
  const open = async (ctx: ExtensionContext, filter?: string) => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("subagents: TUI only", "info");
      return;
    }
    const matching = filterRuns(runs.list(), filter);
    if (matching.length === 0) {
      ctx.ui.notify("subagents: no runs", "info");
      return;
    }
    // Overlay mount chosen per plan; interactive pre-flight spike deferred to manual verification.
    await ctx.ui.custom<void>(
      (tui, theme, keybindings, done) =>
        new AgentDrawer({
          runs,
          theme,
          keybindings,
          done: () => done(undefined),
          filter,
          initialRunId: matching.length === 1 ? matching[0].id : undefined,
          requestRender: () => tui.requestRender(),
          maxHeight: () => Math.floor(tui.terminal.rows * 0.85),
        }),
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" },
      },
    );
  };
  pi.registerCommand("agents", {
    description: "Inspect running and recent subagent sessions",
    handler: (args, ctx) => open(ctx, args.trim() || undefined),
  });
  pi.registerShortcut("ctrl+shift+a", {
    description: "Inspect subagent runs",
    handler: (ctx) => open(ctx),
  });
}
