/**
 * Declaration measurement helper (loaded only with `-e`; not a test).
 *
 * Usage from the repo root:
 *   pi -p --no-extensions -e ./web-search/index.ts -e ./web-search/test/measure.ts "hi" \
 *     2>&1 >/dev/null | tail -40
 *
 * pi 1.4.0 binds `getAllTools()` after extension loading ("Extension runtime
 * not initialized" if called from the factory), so the report is emitted on
 * `session_start`: startup, before the model turn, and always to stderr so it
 * never pollutes `-p` stdout.
 */
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

const TARGETS = ["web_search", "web_fetch"] as const;

const LIMITS = {
  declarationPerTool: 500,
  declarationCombined: 1_000,
  promptGuidelines: 300,
} as const;

type Target = (typeof TARGETS)[number];

interface ToolMeasurement {
  declaration: number;
  declarationLimit: number;
  declarationWithinLimit: boolean;
  promptGuidelines: number;
  promptGuidelinesLimit: number;
  promptGuidelinesWithinLimit: boolean;
}

/** The unit test's exact measurement: name + description + JSON Schema. */
function declarationLength(tool: ToolInfo): number {
  return JSON.stringify({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }).length;
}

function promptGuidelinesLength(tool: ToolInfo): number {
  return (tool.promptGuidelines ?? []).join(" ").length;
}

function measure(pi: ExtensionAPI): void {
  const allTools = pi.getAllTools();
  const tools: Record<Target, ToolMeasurement | null> = {
    web_search: null,
    web_fetch: null,
  };
  let combined = 0;

  for (const name of TARGETS) {
    const tool = allTools.find((candidate) => candidate.name === name);
    if (tool === undefined) continue;

    const declaration = declarationLength(tool);
    const promptGuidelines = promptGuidelinesLength(tool);
    combined += declaration;
    tools[name] = {
      declaration,
      declarationLimit: LIMITS.declarationPerTool,
      declarationWithinLimit: declaration <= LIMITS.declarationPerTool,
      promptGuidelines,
      promptGuidelinesLimit: LIMITS.promptGuidelines,
      promptGuidelinesWithinLimit: promptGuidelines <= LIMITS.promptGuidelines,
    };
  }

  const missingTools = TARGETS.filter((name) => tools[name] === null);
  const report = {
    source: "pi.getAllTools()",
    serialization: "JSON.stringify({ name, description, parameters }).length",
    tools,
    combinedDeclarations: combined,
    combinedLimit: LIMITS.declarationCombined,
    combinedWithinLimit: combined <= LIMITS.declarationCombined,
    allToolsPresent: missingTools.length === 0,
    missingTools,
    note: "ToolInfo does not expose promptSnippet; the snippet+guideline budget is asserted in test/tools.test.ts.",
  };

  process.stderr.write(`${JSON.stringify(report, null, 2)}\n`);
}

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    measure(pi);
  });
}
