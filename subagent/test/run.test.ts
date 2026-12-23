import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAgentSystemPrompt, buildChildEnv } from "../run.ts";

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
