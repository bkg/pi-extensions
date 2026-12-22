import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAgents, getBundledAgentsDir } from "../agents.ts";

test("bundled agents are discovered with expected names", () => {
  const { agents } = discoverAgents(process.cwd(), "user");
  for (const name of ["scout", "planner", "worker", "reviewer"]) {
    assert.ok(
      agents.some((a) => a.name === name),
      `missing bundled agent ${name}`,
    );
  }
});

test("bundled discovery: names, dir and source tag", () => {
  // NOTE: this only checks discovery happens; it passes for any precedence.
  // The user/project > bundled precedence contract is pinned by the
  // "project agent overrides bundled agent of the same name" test below.
  const { agents } = discoverAgents(process.cwd(), "user");
  const scout = agents.find((a) => a.name === "scout")!;
  assert.ok(["user", "bundled"].includes(scout.source));
  assert.ok(getBundledAgentsDir().endsWith("agents"));
});

// Pins the precedence contract: project agents (`.pi/agents`) override bundled
// ones of the same name, i.e. "bundled" is the LOWEST precedence. Sandboxed
// entirely in a mkdtemp temp dir; never reads or writes the real user dir.
// If bundled were ever promoted to highest precedence, planner would be
// discovered with source "bundled" and this test would fail.
test("project agent overrides bundled agent of the same name", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agents-override-"));
  try {
    const projectAgentsDir = path.join(tmpRoot, ".pi", "agents");
    fs.mkdirSync(projectAgentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectAgentsDir, "planner.md"),
      [
        "---",
        "name: planner",
        "description: project-level planner that shadows the bundled one",
        "model: sonnet",
        "---",
        "",
        "Project planner override body.",
      ].join("\n"),
    );

    const { agents, projectAgentsDir: foundProjectDir } = discoverAgents(
      tmpRoot,
      "both",
    );

    assert.equal(foundProjectDir, projectAgentsDir);

    const planner = agents.find((a) => a.name === "planner");
    assert.ok(planner, "project planner not discovered");
    assert.equal(planner.source, "project");
    assert.equal(planner.model, "sonnet");
    assert.ok(planner.systemPrompt.includes("Project planner override body"));
    assert.ok(planner.filePath.startsWith(projectAgentsDir));

    // Unshadowed names still come from the bundled defaults.
    const scout = agents.find((a) => a.name === "scout");
    assert.ok(scout, "bundled scout not discovered");
    assert.equal(scout.source, "bundled");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("agent frontmatter parses: model and tools fields", () => {
  const { agents } = discoverAgents(process.cwd(), "user");
  const scout = agents.find((a) => a.name === "scout")!;
  assert.ok(scout.systemPrompt.length > 0);
  assert.ok(Array.isArray(scout.tools) || scout.tools === undefined);
});
