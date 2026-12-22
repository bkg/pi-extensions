import type { Message } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export const TICK_MS = 250;
export const QUIET_WARN_MS = 20_000;
export const MAX_RETAINED_RUNS = 20;
export const STDERR_TAIL_MAX_LINES = 5;
export const STDERR_LINE_MAX_CHARS = 1024;

export type ChildStatus =
  "pending" | "running" | "completed" | "failed" | "aborted";

export type RunMode = "single" | "parallel" | "chain";

export function isLiveStatus(status: ChildStatus): boolean {
  return status === "pending" || status === "running";
}

export function isFailedStatus(status: ChildStatus): boolean {
  return status === "failed" || status === "aborted";
}

export function runId(
  toolCallId: string,
  mode: RunMode,
  slot = 0,
): string {
  return mode === "single"
    ? `${toolCallId}:single`
    : `${toolCallId}:${mode}:${slot}`;
}

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

export function emptyUsage(): UsageStats {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  };
}

export interface NewRun {
  id: string;
  toolCallId: string;
  agent: string;
  task: string;
  step?: number;
  status?: "pending" | "running";
}

export interface CurrentTool {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  startedAt: number;
}

export interface ToolCallDraft {
  contentIndex: number;
  toolCallId?: string;
  toolName: string;
  argsText: string;
  args?: Record<string, unknown>;
  startedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFinalStatus(status: ChildStatus): boolean {
  return status === "completed" || isFailedStatus(status);
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isAllowedMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false;
  if (
    value.role !== "user" &&
    value.role !== "assistant" &&
    value.role !== "toolResult"
  ) {
    return false;
  }
  if (
    !Array.isArray(value.content) &&
    !(value.role === "user" && typeof value.content === "string")
  ) {
    return false;
  }
  return value.role !== "assistant" || isRecord(value.usage);
}

export function parseChildLine(line: string): JsonAgentSessionEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed) || typeof parsed.type !== "string") return null;
    return parsed as JsonAgentSessionEvent;
  } catch {
    return null;
  }
}

export class JsonLineBuffer {
  private buffer = "";

  push(chunk: string): string[] {
    const lines = (this.buffer + chunk).split("\n");
    this.buffer = lines.pop() ?? "";
    return lines.filter((line) => line.trim().length > 0);
  }

  flush(): string | null {
    const line = this.buffer.trim();
    this.buffer = "";
    return line.length > 0 ? line : null;
  }
}

export class RunActivity {
  id: string;
  toolCallId: string;
  agent: string;
  task: string;
  step?: number;
  status: ChildStatus;
  startedAt: number;
  lastEventAt: number;
  finishedAt?: number;
  eventCount = 0;
  currentTool?: CurrentTool;
  activeTools = new Map<string, CurrentTool>();
  draft = new Map<number, { kind: "text" | "thinking"; text: string }>();
  toolDrafts = new Map<number, ToolCallDraft>();
  messages: Message[] = [];
  usage: UsageStats = emptyUsage();
  stderrTail: string[] = [];
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  controller = new AbortController();
  private stderrCarry = "";

  constructor(fields: NewRun, now = Date.now()) {
    this.id = fields.id;
    this.toolCallId = fields.toolCallId;
    this.agent = fields.agent;
    this.task = fields.task;
    this.step = fields.step;
    this.status = fields.status ?? "running";
    this.startedAt = now;
    this.lastEventAt = now;
  }

  start(now = Date.now()): void {
    if (this.status !== "pending") return;
    this.status = "running";
    this.startedAt = now;
    this.lastEventAt = now;
  }

  ingest(event: JsonAgentSessionEvent, now = Date.now()): void {
    if (!isRecord(event) || typeof event.type !== "string") return;

    switch (event.type) {
      case "message_start":
        if (!isRecord((event as { message?: unknown }).message)) return;
        break;
      case "message_update": {
        const aev = (event as { assistantMessageEvent?: unknown })
          .assistantMessageEvent;
        if (!isRecord(aev) || typeof aev.type !== "string") return;
        if (!this.applyAssistantEvent(aev, now)) return;
        break;
      }
      case "message_end": {
        const message = (event as { message?: unknown }).message;
        if (!isAllowedMessage(message)) return;
        if (message.role === "assistant") {
          this.draft.clear();
          this.toolDrafts.clear();
          this.messages.push(message);
          const usage = message.usage;
          this.usage.turns++;
          this.usage.input += finiteNumber(usage.input);
          this.usage.output += finiteNumber(usage.output);
          this.usage.cacheRead += finiteNumber(usage.cacheRead);
          this.usage.cacheWrite += finiteNumber(usage.cacheWrite);
          this.usage.cost += finiteNumber(usage.cost?.total ?? 0);
          this.usage.contextTokens = finiteNumber(usage.totalTokens);
          if (typeof message.model === "string") this.model = message.model;
          if (typeof message.stopReason === "string")
            this.stopReason = message.stopReason;
          if (message.errorMessage) this.errorMessage = message.errorMessage;
        } else {
          this.messages.push(message);
        }
        break;
      }
      case "tool_execution_start": {
        const raw = event as unknown as Record<string, unknown>;
        if (
          typeof raw.toolCallId !== "string" ||
          typeof raw.toolName !== "string"
        )
          return;
        const tool: CurrentTool = {
          toolCallId: raw.toolCallId,
          toolName: raw.toolName,
          args: isRecord(raw.args) ? raw.args : {},
          startedAt: now,
        };
        this.activeTools.delete(tool.toolCallId);
        this.activeTools.set(tool.toolCallId, tool);
        this.currentTool = tool;
        break;
      }
      case "tool_execution_update": {
        const raw = event as unknown as Record<string, unknown>;
        if (
          typeof raw.toolCallId !== "string" ||
          typeof raw.toolName !== "string"
        )
          return;
        break;
      }
      case "tool_execution_end": {
        const raw = event as unknown as Record<string, unknown>;
        if (typeof raw.toolCallId !== "string") return;
        const toolCallId = raw.toolCallId;
        this.activeTools.delete(toolCallId);
        if (this.currentTool?.toolCallId === toolCallId) {
          const remaining = Array.from(this.activeTools.values());
          this.currentTool = remaining.at(-1);
        }
        break;
      }
      default:
        break;
    }

    this.lastEventAt = now;
    this.eventCount++;
  }

  private applyAssistantEvent(
    aev: Record<string, unknown>,
    now: number,
  ): boolean {
    const index = aev.contentIndex;
    const delta = aev.delta;
    const content = aev.content;
    switch (aev.type) {
      case "start":
      case "done":
      case "error":
        return true;
      case "text_start":
      case "thinking_start":
        if (typeof index !== "number") return false;
        this.draft.set(index, {
          kind: aev.type === "text_start" ? "text" : "thinking",
          text: "",
        });
        return true;
      case "text_delta":
      case "thinking_delta": {
        if (typeof index !== "number" || typeof delta !== "string")
          return false;
        const kind: "text" | "thinking" =
          aev.type === "text_delta" ? "text" : "thinking";
        const current = this.draft.get(index);
        const base = current?.kind === kind ? current.text : "";
        this.draft.set(index, { kind, text: base + delta });
        return true;
      }
      case "toolcall_delta": {
        if (typeof index !== "number" || typeof delta !== "string")
          return false;
        const existing = this.toolDrafts.get(index);
        if (existing) existing.argsText += delta;
        return true;
      }
      case "text_end":
      case "thinking_end":
        if (typeof index !== "number" || typeof content !== "string")
          return false;
        this.draft.set(index, {
          kind: aev.type === "text_end" ? "text" : "thinking",
          text: content,
        });
        return true;
      case "toolcall_start":
        if (
          typeof index !== "number" ||
          typeof aev.id !== "string" ||
          typeof aev.toolName !== "string"
        )
          return false;
        this.toolDrafts.set(index, {
          contentIndex: index,
          toolCallId: aev.id,
          toolName: aev.toolName,
          argsText: "",
          startedAt: now,
        });
        return true;
      case "toolcall_end": {
        const toolCall = aev.toolCall;
        if (
          typeof index !== "number" ||
          !isRecord(toolCall) ||
          typeof toolCall.id !== "string" ||
          typeof toolCall.name !== "string" ||
          !isRecord(toolCall.arguments)
        )
          return false;
        const existing = this.toolDrafts.get(index);
        this.toolDrafts.set(index, {
          contentIndex: index,
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          argsText: existing?.argsText ?? "",
          args: toolCall.arguments,
          startedAt: existing?.startedAt ?? now,
        });
        return true;
      }
      default:
        return true;
    }
  }

  private appendStderrLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    if (!line) return;
    this.stderrTail.push(line.slice(0, STDERR_LINE_MAX_CHARS));
    while (this.stderrTail.length > STDERR_TAIL_MAX_LINES)
      this.stderrTail.shift();
  }

  addStderr(chunk: string): void {
    this.stderrCarry += chunk;
    const lines = this.stderrCarry.split("\n");
    this.stderrCarry = lines.pop() ?? "";
    for (const line of lines) this.appendStderrLine(line);
  }

  private flushStderrCarry(): void {
    const carry = this.stderrCarry;
    this.stderrCarry = "";
    if (carry) this.appendStderrLine(carry);
  }

  elapsedMs(now = Date.now()): number {
    if (this.status === "pending") return 0;
    const elapsed = (this.finishedAt ?? now) - this.startedAt;
    return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  }

  isQuiet(now = Date.now()): boolean {
    return this.status === "running" && now - this.lastEventAt >= QUIET_WARN_MS;
  }

  abort(now = Date.now()): void {
    this.controller.abort();
    if (!isFinalStatus(this.status)) {
      this.finish("aborted", "Subagent was aborted", now);
    }
  }

  finish(status: ChildStatus, errorMessage?: string, now = Date.now()): void {
    if (isFinalStatus(this.status)) return;
    this.flushStderrCarry();
    this.status = status;
    this.finishedAt = now;
    this.currentTool = undefined;
    this.activeTools.clear();
    if (errorMessage && !this.errorMessage) this.errorMessage = errorMessage;
  }
}

export class RunRegistry {
  private runs = new Map<string, RunActivity>();
  private invalidators = new Map<string, () => void>();
  private listeners = new Set<() => void>();
  private ticker: ReturnType<typeof setInterval> | undefined;

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private ensureTicker(): void {
    if (this.ticker) return;
    if (this.active().length === 0) return;
    this.ticker = setInterval(() => {
      if (this.active().length === 0) {
        this.stopTicker();
        return;
      }
      for (const invalidate of [...this.invalidators.values()]) invalidate();
      this.notify();
    }, TICK_MS);
  }

  private stopTicker(): void {
    if (!this.ticker) return;
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private stopTickerIfIdle(): void {
    if (this.active().length === 0) this.stopTicker();
  }

  private trimRetention(): void {
    while (this.runs.size > MAX_RETAINED_RUNS) {
      let oldestFinished: RunActivity | undefined;
      for (const run of this.runs.values()) {
        if (!isLiveStatus(run.status)) {
          oldestFinished = run;
          break;
        }
      }
      if (!oldestFinished) break;
      this.runs.delete(oldestFinished.id);
      this.invalidators.delete(oldestFinished.id);
    }
  }

  create(fields: NewRun, now?: number): RunActivity {
    const activity = new RunActivity(fields, now);
    this.runs.set(activity.id, activity);
    this.ensureTicker();
    this.notify();
    this.trimRetention();
    return activity;
  }

  get(id: string): RunActivity | undefined {
    return this.runs.get(id);
  }

  forTool(toolCallId: string): RunActivity[] {
    return this.list()
      .filter((run) => run.toolCallId === toolCallId)
      .sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  }

  list(): RunActivity[] {
    return Array.from(this.runs.values());
  }

  active(): RunActivity[] {
    return this.list().filter((run) => isLiveStatus(run.status));
  }

  finish(
    id: string,
    status: ChildStatus,
    errorMessage?: string,
    now?: number,
  ): void {
    const activity = this.runs.get(id);
    if (!activity) return;
    activity.finish(status, errorMessage, now);
    this.invalidators.delete(id);
    this.trimRetention();
    this.notify();
    this.stopTickerIfIdle();
  }

  abort(id: string, now?: number): void {
    const activity = this.runs.get(id);
    if (!activity || !isLiveStatus(activity.status)) return;
    activity.abort(now);
    this.invalidators.delete(id);
    this.trimRetention();
    this.notify();
    this.stopTickerIfIdle();
  }

  attachInvalidator(id: string, fn: () => void): void {
    const run = this.runs.get(id);
    if (!run || !isLiveStatus(run.status)) return;
    this.invalidators.set(id, fn);
  }

  addListener(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  dispose(): void {
    this.stopTicker();
    this.runs.clear();
    this.invalidators.clear();
    this.listeners.clear();
  }
}

export function abortPendingOnSignal(
  runs: RunRegistry,
  activities: RunActivity[],
  signal: AbortSignal | undefined,
): () => void {
  if (!signal) return () => {};
  const abortPending = () => {
    for (const activity of activities) {
      if (activity.status === "pending") runs.abort(activity.id);
    }
  };
  if (signal.aborted) abortPending();
  else signal.addEventListener("abort", abortPending, { once: true });
  return () => signal.removeEventListener("abort", abortPending);
}
