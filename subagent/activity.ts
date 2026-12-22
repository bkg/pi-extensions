import type { Message } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export const TICK_MS = 250;
export const QUIET_WARN_MS = 20_000;
export const MAX_RETAINED_RUNS = 20;
export const STDERR_TAIL_MAX_LINES = 5;
export const STDERR_LINE_MAX_CHARS = 1024;

export type ChildStatus =
  "pending" | "running" | "completed" | "failed" | "aborted";

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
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
  return status === "completed" || status === "failed" || status === "aborted";
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isValidAssistantMessage(message: Record<string, unknown>): boolean {
  return Array.isArray(message.content) && isRecord(message.usage);
}

function isValidMessage(message: unknown, role: unknown): message is Message {
  if (!isRecord(message)) return false;
  if (role !== "user" && role !== "assistant" && role !== "toolResult")
    return false;
  if (message.role !== role) return false;
  if (role === "assistant") return isValidAssistantMessage(message);
  if (role === "user")
    return (
      typeof message.content === "string" || Array.isArray(message.content)
    );
  return Array.isArray(message.content);
}

interface RawAssistantEvent {
  type: string;
  contentIndex: number;
  delta: string;
  content: string;
  id: string;
  toolName: string;
  toolCall: { id: string; name: string; arguments: Record<string, unknown> };
}

interface RawEvent {
  type: string;
  message: Message;
  assistantMessageEvent: RawAssistantEvent;
  toolCallId: string;
  toolName: string;
  args?: unknown;
}

function isValidEvent(event: JsonAgentSessionEvent): boolean {
  if (!isRecord(event) || typeof event.type !== "string") return false;
  const raw = event as unknown as RawEvent;
  switch (raw.type) {
    case "message_start":
      return isRecord(raw.message);
    case "message_update": {
      const aev = raw.assistantMessageEvent;
      if (!isRecord(aev)) return false;
      const aevType = aev.type;
      if (typeof aevType !== "string") return false;
      switch (aevType) {
        case "start":
        case "done":
        case "error":
          return true;
        case "text_start":
        case "thinking_start":
          return typeof aev.contentIndex === "number";
        case "text_delta":
        case "thinking_delta":
        case "toolcall_delta":
          return (
            typeof aev.contentIndex === "number" &&
            typeof aev.delta === "string"
          );
        case "text_end":
        case "thinking_end":
          return (
            typeof aev.contentIndex === "number" &&
            typeof aev.content === "string"
          );
        case "toolcall_start":
          return (
            typeof aev.contentIndex === "number" &&
            typeof aev.id === "string" &&
            typeof aev.toolName === "string"
          );
        case "toolcall_end":
          return (
            typeof aev.contentIndex === "number" &&
            isRecord(aev.toolCall) &&
            typeof aev.toolCall.id === "string" &&
            typeof aev.toolCall.name === "string" &&
            isRecord(aev.toolCall.arguments)
          );
        default:
          return false;
      }
    }
    case "message_end": {
      const message = raw.message;
      if (!isRecord(message)) return false;
      return isValidMessage(message, message.role);
    }
    case "tool_execution_start":
    case "tool_execution_update":
      return (
        typeof raw.toolCallId === "string" && typeof raw.toolName === "string"
      );
    case "tool_execution_end":
      return typeof raw.toolCallId === "string";
    case "agent_start":
    case "agent_end":
    case "agent_settled":
    case "turn_start":
    case "turn_end":
    case "auto_retry_start":
    case "auto_retry_end":
      return true;
    default:
      return false;
  }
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
  usage: UsageStats = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  };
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
    if (!isValidEvent(event)) return;
    this.lastEventAt = now;
    this.eventCount++;

    const raw = event as unknown as RawEvent;
    switch (raw.type) {
      case "message_update": {
        const aev = raw.assistantMessageEvent;
        const index = aev.contentIndex as number;
        switch (aev.type) {
          case "text_start":
            this.draft.set(index, { kind: "text", text: "" });
            break;
          case "thinking_start":
            this.draft.set(index, { kind: "thinking", text: "" });
            break;
          case "text_delta": {
            const current = this.draft.get(index);
            const base = current?.kind === "text" ? current.text : "";
            this.draft.set(index, { kind: "text", text: base + aev.delta });
            break;
          }
          case "thinking_delta": {
            const current = this.draft.get(index);
            const base = current?.kind === "thinking" ? current.text : "";
            this.draft.set(index, { kind: "thinking", text: base + aev.delta });
            break;
          }
          case "text_end":
            this.draft.set(index, { kind: "text", text: aev.content });
            break;
          case "thinking_end":
            this.draft.set(index, { kind: "thinking", text: aev.content });
            break;
          case "toolcall_start":
            this.toolDrafts.set(index, {
              contentIndex: index,
              toolCallId: aev.id,
              toolName: aev.toolName,
              argsText: "",
              startedAt: now,
            });
            break;
          case "toolcall_delta": {
            const existing = this.toolDrafts.get(index);
            if (existing) existing.argsText += aev.delta;
            break;
          }
          case "toolcall_end": {
            const existing = this.toolDrafts.get(index);
            const toolCall = aev.toolCall;
            this.toolDrafts.set(index, {
              contentIndex: index,
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              argsText: existing?.argsText ?? "",
              args: toolCall.arguments,
              startedAt: existing?.startedAt ?? now,
            });
            break;
          }
          default:
            break;
        }
        break;
      }
      case "tool_execution_start": {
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
      case "tool_execution_update":
        break;
      case "tool_execution_end": {
        const toolCallId = raw.toolCallId as string;
        this.activeTools.delete(toolCallId);
        if (this.currentTool?.toolCallId === toolCallId) {
          const remaining = Array.from(this.activeTools.values());
          this.currentTool = remaining.at(-1);
        }
        break;
      }
      case "message_end": {
        const message = raw.message as Message;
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
      default:
        break;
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

  private isLive(run: RunActivity): boolean {
    return run.status === "pending" || run.status === "running";
  }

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
        if (!this.isLive(run)) {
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
    return this.list().filter((run) => this.isLive(run));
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
    if (!activity || !this.isLive(activity)) return;
    activity.abort(now);
    this.invalidators.delete(id);
    this.trimRetention();
    this.notify();
    this.stopTickerIfIdle();
  }

  attachInvalidator(id: string, fn: () => void): void {
    const run = this.runs.get(id);
    if (!run || !this.isLive(run)) return;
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
