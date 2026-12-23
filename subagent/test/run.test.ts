import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { RunRegistry } from "../activity.ts";
import {
  buildAgentSystemPrompt,
  buildChildEnv,
  resolveAgent,
  runSingleAgent,
} from "../run.ts";

test("buildChildEnv names the parent session for permission forwarding", () => {
  const env = buildChildEnv({ PATH: "/bin" }, "parent-session-1");
  assert.equal(env.PI_SUBAGENT_PARENT_SESSION, "parent-session-1");
  assert.equal(env.PATH, "/bin");
});

test("buildChildEnv preserves the inherited parent session for nested subagents", () => {
  const env = buildChildEnv(
    { PI_SUBAGENT_PARENT_SESSION: "root-session" },
    "child-session",
  );
  assert.equal(env.PI_SUBAGENT_PARENT_SESSION, "root-session");
});

test("buildChildEnv replaces a blank inherited parent session marker", () => {
  const env = buildChildEnv(
    { PI_SUBAGENT_PARENT_SESSION: "   " },
    "parent-session-1",
  );
  assert.equal(env.PI_SUBAGENT_PARENT_SESSION, "parent-session-1");
});

test("buildChildEnv leaves the parent session unset when none is known", () => {
  const env = buildChildEnv({ PATH: "/bin" }, undefined);
  assert.equal(env.PI_SUBAGENT_PARENT_SESSION, undefined);
  assert.equal(env.PATH, "/bin");
});

test("buildAgentSystemPrompt prefixes the active-agent tag", () => {
  assert.equal(
    buildAgentSystemPrompt("scout", "You are a scout."),
    '<active_agent name="scout"></active_agent>\n\nYou are a scout.',
  );
});

/** Run the real spawn path against a stub `pi` and report what the child saw. */
async function spawnStubChild(
  fileName: string,
  markdown: string,
): Promise<{ parentSession: string | null; appendPrompt: string | null }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-child-"));
  const capturePath = path.join(root, "capture.json");
  const agentsDir = path.join(root, ".pi", "agents");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, fileName), markdown);
  fs.writeFileSync(
    path.join(binDir, "pi"),
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      'const at = args.indexOf("--append-system-prompt");',
      "const file = at === -1 ? undefined : args[at + 1];",
      `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
      "  parentSession: process.env.PI_SUBAGENT_PARENT_SESSION ?? null,",
      '  appendPrompt: file ? fs.readFileSync(file, "utf-8") : null,',
      "}));",
    ].join("\n"),
    { mode: 0o755 },
  );

  const originalArgv1 = process.argv[1];
  const originalPath = process.env.PATH;
  // getPiInvocation falls back to "pi" on PATH when argv[1] is not a real file.
  process.argv[1] = path.join(root, "missing-entry");
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
  try {
    const runs = new RunRegistry();
    const activity = runs.create({
      id: "tc:stub",
      toolCallId: "tc",
      agent: "reviewer",
      task: "task",
      status: "pending",
    });
    const result = await runSingleAgent(
      runs,
      { parentSessionId: "parent-session-1" },
      resolveAgent(root, "project", "reviewer"),
      activity,
      "task",
      undefined,
      undefined,
      (results) => ({ mode: "single", results, isError: false }),
    );
    assert.equal(result.status, "completed");
    return JSON.parse(fs.readFileSync(capturePath, "utf-8"));
  } finally {
    process.argv[1] = originalArgv1;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("child receives the parent session and an agent tag named after its file", async () => {
  const captured = await spawnStubChild(
    "strict.md",
    "---\nname: reviewer\ndescription: strict\n---\n\nBe strict.\n",
  );
  assert.equal(captured.parentSession, "parent-session-1");
  assert.equal(
    captured.appendPrompt,
    '<active_agent name="strict"></active_agent>\n\nBe strict.',
  );
});

test("child with a frontmatter-only agent still receives the agent tag", async () => {
  const captured = await spawnStubChild(
    "bare.md",
    "---\nname: reviewer\ndescription: bare\n---\n",
  );
  assert.equal(
    captured.appendPrompt,
    '<active_agent name="bare"></active_agent>\n\n',
  );
});
