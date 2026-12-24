import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";

interface Capture {
  args: string[];
  parentSession: string | null;
  appendPrompt: string | null;
}

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  details: unknown;
};

type ToolExecute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: undefined,
  onUpdate: undefined,
  ctx: unknown,
) => Promise<ToolResult>;

interface StubPiContext {
  invoke(
    params: Record<string, unknown>,
    options?: {
      model?: { provider: string; id: string };
      thinkingLevel?: string;
    },
  ): Promise<ToolResult>;
  captures(): Capture[];
}

function getRegisteredTool(): ToolExecute {
  const tools: Array<{ name: string; execute: ToolExecute }> = [];
  const pi = {
    on: () => {},
    registerTool: (tool: { name: string; execute: ToolExecute }) => {
      tools.push(tool);
    },
    registerCommand: () => {},
    registerShortcut: () => {},
  } as unknown as ExtensionAPI;
  extension(pi);
  const tool = tools.find((candidate) => candidate.name === "subagent");
  assert.ok(tool, "subagent tool was not registered");
  return tool.execute;
}

async function withStubPi(
  agents: Record<string, string>,
  run: (env: StubPiContext) => Promise<void>,
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-tool-"));
  const agentsDir = path.join(root, ".pi", "agents");
  const binDir = path.join(root, "bin");
  const capturePath = path.join(root, "capture.jsonl");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(capturePath, "");

  for (const [name, markdown] of Object.entries(agents)) {
    fs.writeFileSync(path.join(agentsDir, `${name}.md`), markdown);
  }
  fs.writeFileSync(
    path.join(binDir, "pi"),
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      'const at = args.indexOf("--append-system-prompt");',
      "const file = at === -1 ? undefined : args[at + 1];",
      `fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
      "  args,",
      "  parentSession: process.env.PI_SUBAGENT_PARENT_SESSION ?? null,",
      '  appendPrompt: file ? fs.readFileSync(file, "utf-8") : null,',
      '}) + "\\n");',
    ].join("\n"),
    { mode: 0o755 },
  );

  const originalArgv1 = process.argv[1];
  const originalPath = process.env.PATH;
  // getPiInvocation falls back to "pi" on PATH when argv[1] is not a real file.
  process.argv[1] = path.join(root, "missing-entry");
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

  const execute = getRegisteredTool();
  try {
    await run({
      invoke(params, options = {}) {
        return execute(
          "tc",
          { agentScope: "project", ...params },
          undefined,
          undefined,
          {
            cwd: root,
            model: options.model,
            thinkingLevel: options.thinkingLevel,
            sessionManager: { getSessionId: () => "parent-session-1" },
            hasUI: false,
            isProjectTrusted: () => false,
          },
        );
      },
      captures() {
        return fs
          .readFileSync(capturePath, "utf-8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Capture);
      },
    });
  } finally {
    process.argv[1] = originalArgv1;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function optionValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function captureForTask(captures: Capture[], taskArg: string): Capture {
  const matches = captures.filter((capture) => capture.args.includes(taskArg));
  assert.equal(matches.length, 1, `expected one child for "${taskArg}"`);
  return matches[0];
}

const PLAIN_AGENT =
  "---\nname: plain\ndescription: plain agent\n---\n\nBody.\n";
const PINNED_AGENT =
  "---\nname: pinned\ndescription: pinned agent\nmodel: front/model\n---\n\nBody.\n";

test("single mode applies model override precedence and thinking rules", async () => {
  await withStubPi(
    { plain: PLAIN_AGENT, pinned: PINNED_AGENT },
    async ({ invoke, captures }) => {
      const parent = {
        model: { provider: "parent", id: "model" },
        thinkingLevel: "high",
      };

      await invoke({ agent: "plain", task: "inherit" }, parent);
      let args = captureForTask(captures(), "Task: inherit").args;
      assert.equal(optionValue(args, "--model"), "parent/model");
      assert.equal(optionValue(args, "--thinking"), "high");

      await invoke({ agent: "pinned", task: "frontmatter" }, parent);
      args = captureForTask(captures(), "Task: frontmatter").args;
      assert.equal(optionValue(args, "--model"), "front/model");
      assert.equal(optionValue(args, "--thinking"), undefined);

      await invoke(
        { agent: "pinned", task: "override", model: "call/model:medium" },
        parent,
      );
      args = captureForTask(captures(), "Task: override").args;
      assert.equal(optionValue(args, "--model"), "call/model:medium");
      assert.equal(optionValue(args, "--thinking"), undefined);

      await invoke(
        { agent: "pinned", task: "blank-pinned", model: "   " },
        parent,
      );
      args = captureForTask(captures(), "Task: blank-pinned").args;
      assert.equal(optionValue(args, "--model"), "front/model");
      assert.equal(optionValue(args, "--thinking"), undefined);

      await invoke(
        { agent: "plain", task: "blank-plain", model: "   " },
        parent,
      );
      args = captureForTask(captures(), "Task: blank-plain").args;
      assert.equal(optionValue(args, "--model"), "parent/model");
      assert.equal(optionValue(args, "--thinking"), "high");
    },
  );
});

test("parallel tasks pass individual model overrides", async () => {
  await withStubPi({ plain: PLAIN_AGENT }, async ({ invoke, captures }) => {
    await invoke(
      {
        tasks: [
          { agent: "plain", task: "A", model: "task/a" },
          { agent: "plain", task: "B" },
        ],
      },
      {
        model: { provider: "parent", id: "model" },
        thinkingLevel: "high",
      },
    );

    const all = captures();
    const a = captureForTask(all, "Task: A");
    assert.equal(optionValue(a.args, "--model"), "task/a");
    assert.equal(optionValue(a.args, "--thinking"), undefined);

    const b = captureForTask(all, "Task: B");
    assert.equal(optionValue(b.args, "--model"), "parent/model");
    assert.equal(optionValue(b.args, "--thinking"), "high");
  });
});

test("chain steps pass individual model overrides", async () => {
  await withStubPi({ plain: PLAIN_AGENT }, async ({ invoke, captures }) => {
    await invoke(
      {
        chain: [
          { agent: "plain", task: "first", model: "step/one" },
          { agent: "plain", task: "second" },
        ],
      },
      {
        model: { provider: "parent", id: "model" },
        thinkingLevel: "high",
      },
    );

    const all = captures();
    const first = captureForTask(all, "Task: first");
    assert.equal(optionValue(first.args, "--model"), "step/one");
    assert.equal(optionValue(first.args, "--thinking"), undefined);

    const second = captureForTask(all, "Task: second");
    assert.equal(optionValue(second.args, "--model"), "parent/model");
    assert.equal(optionValue(second.args, "--thinking"), "high");
  });
});
