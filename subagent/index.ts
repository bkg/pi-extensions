import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
  abortPendingOnSignal,
  emptyUsage,
  isFailedStatus,
  runId,
  RunRegistry,
} from "./activity.ts";
import { registerAgentDrawer } from "./drawer.ts";
import { SubagentParams } from "./params.ts";
import { createRenderers } from "./render.ts";
import {
  getFinalOutput,
  getResultOutput,
  resolveAgent,
  runSingleAgent,
  truncateModelOutput,
  truncateParallelOutput,
  type DispatchDefaults,
  type OnUpdateCallback,
  type ResolvedAgent,
  type SingleResult,
  type SubagentDetails,
} from "./run.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;

async function mapWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: TOut[] = new Array(items.length);
  let nextIndex = 0;
  const workers = new Array(limit).fill(null).map(async () => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

export default function (pi: ExtensionAPI) {
  const runs = new RunRegistry();
  pi.on("session_shutdown", () => runs.dispose());
  registerAgentDrawer(pi, runs);

  // Tool execute results cannot set runtime error state directly, so patch it through the result hook.
  pi.on("tool_result", (event) => {
    if (event.toolName !== "subagent") return;
    const details = event.details as SubagentDetails | undefined;
    if (details?.isError) return { isError: true };
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: [
      "Delegate tasks to specialized subagents with isolated context.",
      "Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
      "Bundled agents are always available: scout (fast recon), planner (implementation planning, read-only), worker (autonomous implementation and file changes), reviewer (read-only review).",
      `Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
      `To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
    ].join(" "),
    parameters: SubagentParams,

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      // StringEnum returns a pi-schema type that TypeBox's Optional cannot unwrap;
      // the runtime schema still validates it, so narrow at this boundary only.
      const agentScope = (params.agentScope ?? "user") as AgentScope;
      const dispatchDefaults: DispatchDefaults = {
        model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        thinkingLevel: ctx.thinkingLevel,
        parentSessionId: ctx.sessionManager.getSessionId(),
      };
      const defaultsFor = (model: string | undefined): DispatchDefaults => ({
        ...dispatchDefaults,
        modelOverride: model,
      });
      const discovery = discoverAgents(ctx.cwd, agentScope);
      const agents = discovery.agents;
      const confirmProjectAgents = params.confirmProjectAgents ?? true;

      const hasChain = (params.chain?.length ?? 0) > 0;
      const hasTasks = (params.tasks?.length ?? 0) > 0;
      const hasSingle = Boolean(params.agent && params.task);
      const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

      const makeDetails =
        (mode: "single" | "parallel" | "chain", forceError = false) =>
        (results: SingleResult[]): SubagentDetails => ({
          mode,
          results,
          isError: forceError || results.some((r) => isFailedStatus(r.status)),
        });

      if (modeCount !== 1) {
        const available =
          agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
        return {
          content: [
            {
              type: "text",
              text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
            },
          ],
          details: makeDetails("single", true)([]),
        };
      }

      const resolvedChain = (params.chain ?? []).map((step) =>
        resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd),
      );
      const resolvedTasks = (params.tasks ?? []).map((task) =>
        resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd),
      );
      const resolvedSingle = params.agent
        ? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd)
        : undefined;

      if (
        (agentScope === "project" || agentScope === "both") &&
        confirmProjectAgents &&
        ctx.hasUI
      ) {
        let selectedAgents: ResolvedAgent[] = [];
        if (hasChain) selectedAgents = resolvedChain;
        else if (hasTasks) selectedAgents = resolvedTasks;
        else if (resolvedSingle) selectedAgents = [resolvedSingle];
        const projectAgentsByPath = new Map<string, AgentConfig>();
        for (const resolved of selectedAgents) {
          if (resolved.agent?.source === "project") {
            projectAgentsByPath.set(resolved.agent.filePath, resolved.agent);
          }
        }

        const trustedProjectAgentsDir =
          ctx.isProjectTrusted() && discovery.projectAgentsDir
            ? fs.realpathSync(discovery.projectAgentsDir)
            : undefined;
        const projectAgentsRequested = Array.from(
          projectAgentsByPath.values(),
        ).filter(
          (agent) =>
            !trustedProjectAgentsDir ||
            fs.realpathSync(path.dirname(agent.filePath)) !==
              trustedProjectAgentsDir,
        );
        if (projectAgentsRequested.length > 0) {
          const sources = projectAgentsRequested
            .map((agent) => `- ${agent.name}: ${agent.filePath}`)
            .join("\n");
          const ok = await ctx.ui.confirm(
            "Run project-local agents?",
            `Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
          );
          if (!ok) {
            return {
              content: [
                {
                  type: "text",
                  text: "Canceled: project-local agents not approved.",
                },
              ],
              details: makeDetails(
                hasChain ? "chain" : hasTasks ? "parallel" : "single",
              )([]),
            };
          }
        }
      }

      if (params.chain && params.chain.length > 0) {
        const results: SingleResult[] = [];
        let previousOutput = "";

        for (let i = 0; i < params.chain.length; i++) {
          const step = params.chain[i];
          const taskWithContext = step.task.replace(
            /\{previous\}/g,
            previousOutput,
          );

          const chainUpdate: OnUpdateCallback | undefined = onUpdate
            ? (partial) => {
                const currentResult = partial.details?.results[0];
                if (currentResult) {
                  const allResults = [...results, currentResult];
                  onUpdate({
                    content: partial.content,
                    details: makeDetails("chain")(allResults),
                  });
                }
              }
            : undefined;

          const activity = runs.create({
            id: runId(toolCallId, "chain", i + 1),
            toolCallId,
            agent: step.agent,
            task: step.task,
            step: i + 1,
            status: "pending",
          });
          const result = await runSingleAgent(
            runs,
            defaultsFor(step.model),
            resolvedChain[i],
            activity,
            taskWithContext,
            signal,
            chainUpdate,
            makeDetails("chain"),
          );
          results.push(result);

          const isError = isFailedStatus(result.status);
          if (isError) {
            const errorMsg = getResultOutput(result);
            return {
              content: [
                {
                  type: "text",
                  text: truncateModelOutput(
                    `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`,
                  ),
                },
              ],
              details: makeDetails("chain")(results),
            };
          }
          previousOutput = getFinalOutput(result.messages);
        }
        return {
          content: [
            {
              type: "text",
              text: truncateModelOutput(
                getFinalOutput(results[results.length - 1].messages) ||
                  "(no output)",
              ),
            },
          ],
          details: makeDetails("chain")(results),
        };
      }

      if (params.tasks && params.tasks.length > 0) {
        if (params.tasks.length > MAX_PARALLEL_TASKS)
          return {
            content: [
              {
                type: "text",
                text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
              },
            ],
            details: makeDetails("parallel", true)([]),
          };

        // Track all results for streaming updates
        const allResults: SingleResult[] = new Array(params.tasks.length);

        for (let i = 0; i < params.tasks.length; i++) {
          allResults[i] = {
            agent: params.tasks[i].agent,
            agentSource: "unknown",
            task: params.tasks[i].task,
            status: "pending",
            exitCode: null,
            messages: [],
            stderr: "",
            usage: emptyUsage(),
          };
        }

        const emitParallelUpdate = () => {
          if (onUpdate) {
            const running = allResults.filter(
              (result) => result.status === "running",
            ).length;
            const pending = allResults.filter(
              (result) => result.status === "pending",
            ).length;
            const done = allResults.length - running - pending;
            onUpdate({
              content: [
                {
                  type: "text",
                  text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
                },
              ],
              details: makeDetails("parallel")([...allResults]),
            });
          }
        };

        const parallelRuns = params.tasks.map((t, i) =>
          runs.create({
            id: runId(toolCallId, "parallel", i),
            toolCallId,
            agent: t.agent,
            task: t.task,
            status: "pending",
          }),
        );
        const stopAbortWatch = abortPendingOnSignal(runs, parallelRuns, signal);
        let results: SingleResult[];
        try {
          results = await mapWithConcurrencyLimit(
            params.tasks,
            MAX_CONCURRENCY,
            async (t, index) => {
              const result = await runSingleAgent(
                runs,
                defaultsFor(t.model),
                resolvedTasks[index],
                parallelRuns[index],
                t.task,
                signal,
                (partial) => {
                  if (partial.details?.results[0]) {
                    allResults[index] = partial.details.results[0];
                    emitParallelUpdate();
                  }
                },
                makeDetails("parallel"),
              );
              allResults[index] = result;
              emitParallelUpdate();
              return result;
            },
          );
        } finally {
          stopAbortWatch();
        }

        const successCount = results.filter(
          (r) => !isFailedStatus(r.status),
        ).length;
        const summaries = results.map((r) => {
          const output = truncateParallelOutput(getResultOutput(r));
          const status =
            isFailedStatus(r.status) && r.stopReason && r.stopReason !== "end"
              ? `${r.status} (${r.stopReason})`
              : r.status;
          return `### [${r.agent}] ${status}\n\n${output}`;
        });
        return {
          content: [
            {
              type: "text",
              text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
            },
          ],
          details: makeDetails("parallel")(results),
        };
      }

      if (params.agent && params.task && resolvedSingle) {
        const activity = runs.create({
          id: runId(toolCallId, "single"),
          toolCallId,
          agent: params.agent,
          task: params.task,
          status: "pending",
        });
        const result = await runSingleAgent(
          runs,
          defaultsFor(params.model),
          resolvedSingle,
          activity,
          params.task,
          signal,
          onUpdate,
          makeDetails("single"),
        );
        const isError = isFailedStatus(result.status);
        if (isError) {
          const errorMsg = getResultOutput(result);
          return {
            content: [
              {
                type: "text",
                text: truncateModelOutput(
                  `Agent ${result.stopReason || result.status}: ${errorMsg}`,
                ),
              },
            ],
            details: makeDetails("single")([result]),
          };
        }
        return {
          content: [
            {
              type: "text",
              text: truncateModelOutput(
                getFinalOutput(result.messages) || "(no output)",
              ),
            },
          ],
          details: makeDetails("single")([result]),
        };
      }

      const available =
        agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
      return {
        content: [
          {
            type: "text",
            text: `Invalid parameters. Available agents: ${available}`,
          },
        ],
        details: makeDetails("single", true)([]),
      };
    },
    ...createRenderers(runs),
  });
}
