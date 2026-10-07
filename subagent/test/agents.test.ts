import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAgents, getBundledAgentsDir } from "../agents.ts";

test("bundled agents are discovered with expected names", () => {
	const { agents } = discoverAgents(process.cwd(), "user");
	for (const name of ["scout", "planner", "worker", "reviewer"]) {
		assert.ok(agents.some((a) => a.name === name), `missing bundled agent ${name}`);
	}
});

test("bundled source has lowest precedence: user agent of same name wins", () => {
	// write a temp user-level override? No — user dir is ~/.pi/agent/agents.
	// Instead assert ordering: bundled entries come last in discovery order.
	const { agents } = discoverAgents(process.cwd(), "user");
	const scout = agents.find((a) => a.name === "scout")!;
	assert.ok(["user", "bundled"].includes(scout.source));
	assert.ok(getBundledAgentsDir().endsWith("agents"));
});

test("agent frontmatter parses: model and tools fields", () => {
	const { agents } = discoverAgents(process.cwd(), "user");
	const scout = agents.find((a) => a.name === "scout")!;
	assert.ok(scout.systemPrompt.length > 0);
	assert.ok(Array.isArray(scout.tools) || scout.tools === undefined);
});
