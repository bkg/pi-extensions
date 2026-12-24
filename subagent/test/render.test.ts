import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { emptyUsage, RunRegistry } from "../activity.ts";
import { createRenderers } from "../render.ts";
import type { SingleResult, SubagentDetails } from "../run.ts";

type RenderResult = NonNullable<
  ToolDefinition<never, SubagentDetails>["renderResult"]
>;

function result(agent: string, model: string, step?: number): SingleResult {
  const usage = {
    ...emptyUsage(),
    turns: 1,
    input: 100,
    output: 10,
    cost: 0.01,
  };
  const messageUsage = {
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 110,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.01,
    },
  };
  return {
    agent,
    agentSource: "project",
    task: `task ${agent}`,
    status: "completed",
    exitCode: 0,
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: `done ${agent}` }],
        api: "openai-completions",
        provider: "prov",
        model,
        usage: messageUsage,
        stopReason: "stop",
        timestamp: 1,
      },
    ],
    stderr: "",
    usage,
    model,
    step,
  };
}

function renderText(details: SubagentDetails): string {
  const runs = new RunRegistry();
  try {
    const renderResult = createRenderers(runs).renderResult;
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;
    const options = {
      expanded: false,
    } as unknown as Parameters<RenderResult>[1];
    const context = {
      toolCallId: "tc",
      invalidate: () => {},
    } as unknown as Parameters<RenderResult>[3];
    return renderResult({ content: [], details }, options, theme, context)
      .render(100)
      .join("\n");
  } finally {
    runs.dispose();
  }
}

test("collapsed parallel results show every task's model", () => {
  const output = renderText({
    mode: "parallel",
    isError: false,
    results: [
      result("worker", "prov/model-a"),
      result("reviewer", "prov/model-b"),
      result("scout", "prov/model-c"),
    ],
  });

  assert.match(output, /─── worker ✓ · prov\/model-a/);
  assert.match(output, /─── reviewer ✓ · prov\/model-b/);
  assert.match(output, /─── scout ✓ · prov\/model-c/);
});

test("collapsed chain results show every step's model", () => {
  const output = renderText({
    mode: "chain",
    isError: false,
    results: [
      result("scout", "prov/model-a", 1),
      result("planner", "prov/model-b", 2),
      result("worker", "prov/model-c", 3),
    ],
  });

  assert.match(output, /─── Step 1: scout ✓ · prov\/model-a/);
  assert.match(output, /─── Step 2: planner ✓ · prov\/model-b/);
  assert.match(output, /─── Step 3: worker ✓ · prov\/model-c/);
});
