import assert from "node:assert/strict";
import { test } from "node:test";
import { SubagentParams } from "../params.ts";

type Schema = {
  properties: Record<
    string,
    {
      type?: string;
      items?: {
        properties?: Record<string, { type?: string }>;
      };
    }
  >;
};

test("SubagentParams exposes optional model overrides for all modes", () => {
  const schema = SubagentParams as unknown as Schema;

  assert.equal(schema.properties.model?.type, "string");
  assert.equal(
    schema.properties.tasks?.items?.properties?.model?.type,
    "string",
  );
  assert.equal(
    schema.properties.chain?.items?.properties?.model?.type,
    "string",
  );
});
