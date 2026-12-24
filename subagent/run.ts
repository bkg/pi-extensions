import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentToolResult,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
  emptyUsage,
  isFailedStatus,
  JsonLineBuffer,
  parseChildLine,
  RunRegistry,
  type ChildStatus,
  type RunActivity,
  type UsageStats,
} from "./activity.ts";
import { truncateUtf8Bytes } from "./format.ts";

const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;
const PERMISSION_PARENT_SESSION_ENV = "PI_SUBAGENT_PARENT_SESSION";

/**
 * Environment for a child process. Names this session as the permission
 * forwarding target for pi-permission-system unless a parent session is
 * already named (a nested subagent keeps targeting the root session).
 */
export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  parentSessionId: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (!env[PERMISSION_PARENT_SESSION_ENV]?.trim() && parentSessionId?.trim()) {
    env[PERMISSION_PARENT_SESSION_ENV] = parentSessionId;
  }
  return env;
}

/**
 * Prepend the active-agent tag pi-permission-system reads to resolve per-agent
 * permission frontmatter and label forwarded prompts.
 */
export function buildAgentSystemPrompt(
  agentName: string,
  systemPrompt: string,
): string {
  return `<active_agent name="${agentName}"></active_agent>\n\n${systemPrompt}`;
}

export interface SingleResult {
  agent: string;
  agentSource: "user" | "project" | "bundled" | "unknown";
  task: string;
  status: ChildStatus;
  exitCode: number | null;
  messages: Message[];
  stderr: string;
  usage: UsageStats;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  terminationSignal?: NodeJS.Signals;
  step?: number;
}

export interface SubagentDetails {
  mode: "single" | "parallel" | "chain";
  results: SingleResult[];
  isError: boolean;
}

export function getFinalOutput(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type === "text") return part.text;
      }
    }
  }
  return "";
}

function getFailureEvidence(result: SingleResult): string {
  const evidence: string[] = [];
  const seen = new Set<string>();
  const add = (label: string, value: string | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    evidence.push(`${label}: ${text}`);
  };

  add("Error", result.errorMessage);
  add("Signal", result.terminationSignal);
  add("stderr", result.stderr);
  add("Assistant output", getFinalOutput(result.messages));
  return evidence.join("\n\n") || "(no output)";
}

export function getFailureSummary(result: SingleResult): string {
  return (
    result.errorMessage?.trim() ||
    (result.terminationSignal
      ? `Terminated by signal ${result.terminationSignal}`
      : "") ||
    result.stderr.trim() ||
    getFinalOutput(result.messages) ||
    "(no output)"
  );
}

export function getResultOutput(result: SingleResult): string {
  return isFailedStatus(result.status)
    ? getFailureEvidence(result)
    : getFinalOutput(result.messages) || "(no output)";
}

export function truncateParallelOutput(output: string): string {
  const result = truncateUtf8Bytes(output, PER_TASK_OUTPUT_CAP);
  if (!result.truncated) return output;
  return `${result.text}\n\n[Output truncated: ${result.omittedBytes} bytes omitted. Full output preserved in tool details.]`;
}

export function truncateModelOutput(output: string): string {
  const initial = truncateHead(output);
  if (!initial.truncated) return output;

  const body = truncateHead(output, {
    maxLines: DEFAULT_MAX_LINES - 2,
    maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
  });
  const omittedBytes = initial.totalBytes - body.outputBytes;
  const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
  return body.content ? `${body.content}\n\n${notice}` : notice;
}

export type DisplayItem =
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; args: Record<string, unknown> };

export function getDisplayItems(messages: Message[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type === "text") items.push({ type: "text", text: part.text });
        else if (part.type === "toolCall")
          items.push({
            type: "toolCall",
            name: part.name,
            args: part.arguments,
          });
      }
    }
  }
  return items;
}

async function writePromptToTempFile(
  agentName: string,
  prompt: string,
): Promise<{ dir: string; filePath: string }> {
  const tmpDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-subagent-"),
  );
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
  await withFileMutationQueue(filePath, async () => {
    await fs.promises.writeFile(filePath, prompt, {
      encoding: "utf-8",
      mode: 0o600,
    });
  });
  return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  // Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
  // POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") ||
      /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args };
  }

  return { command: "pi", args };
}

export type OnUpdateCallback = (
  partial: AgentToolResult<SubagentDetails>,
) => void;

export interface DispatchDefaults {
  model?: string;
  modelOverride?: string;
  thinkingLevel?: ThinkingLevel;
  parentSessionId?: string;
}

function normalizeModel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}

export interface ResolvedAgent {
  agent?: AgentConfig;
  available: AgentConfig[];
  cwd: string;
}

export function resolveAgent(
  defaultCwd: string,
  scope: AgentScope,
  name: string,
  cwd?: string,
): ResolvedAgent {
  const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
  const discovery = discoverAgents(effectiveCwd, scope);
  return {
    agent: discovery.agents.find((candidate) => candidate.name === name),
    available: discovery.agents,
    cwd: effectiveCwd,
  };
}

function createUnstartedResult(
  agent: string,
  task: string,
  step: number | undefined,
  status: "aborted" | "failed",
  errorMessage?: string,
): SingleResult {
  return {
    agent,
    agentSource: "unknown",
    task,
    status,
    exitCode: null,
    messages: [],
    stderr: "",
    usage: emptyUsage(),
    errorMessage,
    step,
  };
}

export async function runSingleAgent(
  runs: RunRegistry,
  dispatchDefaults: DispatchDefaults,
  resolvedAgent: ResolvedAgent,
  activity: RunActivity,
  task: string,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdateCallback | undefined,
  makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
  const agentName = activity.agent;
  const step = activity.step;
  const combined = signal
    ? AbortSignal.any([signal, activity.controller.signal])
    : activity.controller.signal;
  let activityFinished = false;
  const finishActivity = (status: ChildStatus, errorMessage?: string) => {
    if (activityFinished) return;
    activityFinished = true;
    runs.finish(activity.id, status, errorMessage);
  };
  let currentResult: SingleResult | undefined;
  const snapshotResult = () => {
    if (!currentResult) return;
    currentResult.messages = [...activity.messages];
    currentResult.usage = { ...activity.usage };
    currentResult.stopReason = activity.stopReason;
    currentResult.errorMessage = activity.errorMessage;
    currentResult.model = activity.model ?? currentResult.model;
  };
  let tmpPromptDir: string | null = null;
  let tmpPromptPath: string | null = null;

  try {
    if (combined.aborted) {
      const msg = "Subagent was aborted before starting";
      const result = createUnstartedResult(
        agentName,
        task,
        step,
        "aborted",
        msg,
      );
      finishActivity("aborted", msg);
      return result;
    }

    const effectiveCwd = resolvedAgent.cwd;
    const agent = resolvedAgent.agent;
    if (!agent) {
      const available =
        resolvedAgent.available
          .map((candidate) => `"${candidate.name}"`)
          .join(", ") || "none";
      const msg = `Unknown agent: "${agentName}". Available agents: ${available}.`;
      const result = createUnstartedResult(
        agentName,
        task,
        step,
        "failed",
        msg,
      );
      finishActivity("failed", msg);
      return result;
    }

    const args: string[] = ["--mode", "json", "-p", "--no-session"];
    const explicitModel =
      normalizeModel(dispatchDefaults.modelOverride) ??
      normalizeModel(agent.model);
    const model = explicitModel ?? normalizeModel(dispatchDefaults.model);
    if (model) args.push("--model", model);
    if (!explicitModel && dispatchDefaults.thinkingLevel) {
      args.push("--thinking", dispatchDefaults.thinkingLevel);
    }
    if (agent.tools && agent.tools.length > 0)
      args.push("--tools", agent.tools.join(","));

    const result: SingleResult = {
      agent: agentName,
      agentSource: agent.source,
      task,
      status: "running",
      exitCode: null,
      messages: [],
      stderr: "",
      usage: emptyUsage(),
      model,
      step,
    };
    currentResult = result;

    const emitUpdate = () => {
      onUpdate?.({
        content: [
          {
            type: "text",
            text: getFinalOutput(result.messages) || "(running...)",
          },
        ],
        details: makeDetails([result]),
      });
    };

    activity.start();

    const tmp = await writePromptToTempFile(
      agent.name,
      buildAgentSystemPrompt(
        path.basename(agent.filePath, ".md"),
        agent.systemPrompt,
      ),
    );
    tmpPromptDir = tmp.dir;
    tmpPromptPath = tmp.filePath;
    args.push("--append-system-prompt", tmpPromptPath);

    if (combined.aborted) {
      result.status = "aborted";
      result.errorMessage = "Subagent was aborted before starting";
      finishActivity("aborted", result.errorMessage);
      snapshotResult();
      return result;
    }

    args.push(`Task: ${task}`);
    emitUpdate();
    let wasAborted = false;
    const outcome = await new Promise<ProcessOutcome>((resolve) => {
      const invocation = getPiInvocation(args);
      let settled = false;
      let exited = false;
      let closed = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const lineBuffer = new JsonLineBuffer();

      const processLine = (line: string) => {
        const event = parseChildLine(line);
        if (!event) return;
        activity.ingest(event);
        if (event.type === "message_end") {
          snapshotResult();
          emitUpdate();
        }
      };

      let proc: ReturnType<typeof spawn>;
      const finish = (processOutcome: ProcessOutcome) => {
        if (settled) return;
        settled = true;
        closed = true;
        if (killTimer) clearTimeout(killTimer);
        combined.removeEventListener("abort", abortProcess);
        resolve(processOutcome);
      };
      const abortProcess = () => {
        if (
          closed ||
          exited ||
          proc.exitCode !== null ||
          proc.signalCode !== null
        )
          return;
        if (!proc.kill("SIGTERM")) return;
        wasAborted = true;
        killTimer = setTimeout(() => {
          if (!closed && !exited) proc.kill("SIGKILL");
        }, 5000);
      };

      try {
        proc = spawn(invocation.command, invocation.args, {
          cwd: effectiveCwd,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          env: buildChildEnv(process.env, dispatchDefaults.parentSessionId),
        });
      } catch (error) {
        finish({
          code: null,
          signal: null,
          spawnError: error instanceof Error ? error : new Error(String(error)),
        });
        return;
      }

      proc.stdout?.on("data", (data) => {
        for (const line of lineBuffer.push(data.toString())) processLine(line);
      });
      proc.stderr?.on("data", (data) => {
        result.stderr += data.toString();
        activity.addStderr(data.toString());
      });
      proc.on("exit", () => {
        exited = true;
      });
      proc.on("close", (code, terminationSignal) => {
        const remaining = lineBuffer.flush();
        if (remaining) processLine(remaining);
        finish({ code, signal: terminationSignal });
      });
      proc.on("error", (error) => {
        finish({ code: null, signal: null, spawnError: error });
      });

      if (combined.aborted) abortProcess();
      else combined.addEventListener("abort", abortProcess, { once: true });
    });

    result.exitCode = outcome.code;
    result.terminationSignal = outcome.signal ?? undefined;

    if (wasAborted) {
      result.status = "aborted";
      result.errorMessage ||= "Subagent was aborted";
    } else if (outcome.spawnError) {
      result.status = "failed";
      result.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
    } else if (outcome.signal) {
      result.status = "failed";
      result.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
    } else if (outcome.code !== 0) {
      result.status = "failed";
      result.errorMessage ||= `Subagent exited with code ${outcome.code}`;
    } else if (result.stopReason === "aborted") {
      result.status = "aborted";
    } else if (result.stopReason === "error") {
      result.status = "failed";
    } else {
      result.status = "completed";
    }
    const finalStatus = result.status;
    finishActivity(finalStatus, result.errorMessage);
    snapshotResult();
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (currentResult) {
      currentResult.status = "failed";
      if (!currentResult.errorMessage) currentResult.errorMessage = message;
    }
    finishActivity("failed", message);
    if (currentResult) snapshotResult();
    throw error;
  } finally {
    if (tmpPromptPath) {
      try {
        fs.unlinkSync(tmpPromptPath);
      } catch {
        /* ignore */
      }
    }
    if (tmpPromptDir) {
      try {
        fs.rmdirSync(tmpPromptDir);
      } catch {
        /* ignore */
      }
    }
  }
}
