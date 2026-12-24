import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkLinks } from "./check-docs-links.mjs";

test("checkLinks resolves relative links and ignores external, anchor, and code examples", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-doc-links-"));
  try {
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "guide.md"), "# Guide\n");
    writeFileSync(
      join(root, "docs", "multiline.md"),
      ["Inline `[ignored](", "missing-multiline.md)` text.", ""].join("\n"),
    );
    writeFileSync(
      join(root, "README.md"),
      [
        "# Root",
        "",
        "[ok](docs/guide.md)",
        "[anchor](docs/guide.md#section)",
        "[external](https://example.com)",
        "[root anchor](#root)",
        "",
        "```markdown",
        "[ignored](missing-in-fence.md)",
        "```",
        "",
        "Inline `[ignored](missing-in-inline.md)` text.",
        "",
        "[broken](docs/missing.md)",
        "",
      ].join("\n"),
    );

    const result = checkLinks(root, [
      "README.md",
      "docs/guide.md",
      "docs/multiline.md",
    ]);

    assert.equal(result.checked, 3);
    assert.deepEqual(result.broken, [
      { file: "README.md", line: 14, target: "docs/missing.md" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
