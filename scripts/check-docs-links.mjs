import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FENCE = /^\s*(`{3,}|~{3,})/;
const LINK =
  /!?\[[^\]]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

// Blank out fenced code blocks and inline code spans, including spans that wrap
// across lines, while preserving line numbers for error reporting.
export function maskCodeLines(markdown) {
  const lines = markdown.split(/\r?\n/);
  const masked = [];
  let fence = null;
  let inlineTicks = 0;

  for (const line of lines) {
    if (fence) {
      const match = line.match(FENCE);
      if (
        match &&
        match[1][0] === fence.char &&
        match[1].length >= fence.length
      ) {
        fence = null;
      }
      masked.push("");
      continue;
    }

    const fenceMatch = line.match(FENCE);
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      masked.push("");
      continue;
    }

    let out = "";
    let index = 0;
    while (index < line.length) {
      if (inlineTicks > 0) {
        const close = line.indexOf("`".repeat(inlineTicks), index);
        if (close === -1) {
          index = line.length;
        } else {
          index = close + inlineTicks;
          inlineTicks = 0;
        }
      } else {
        const ticks = /^`+/.exec(line.slice(index));
        if (ticks) {
          inlineTicks = ticks[0].length;
          index += ticks[0].length;
        } else {
          out += line[index];
          index += 1;
        }
      }
    }
    masked.push(out);
  }

  return masked;
}

export function checkLinks(root, files) {
  const broken = [];
  let checked = 0;

  for (const file of files) {
    const absolute = resolve(root, file);
    const lines = maskCodeLines(readFileSync(absolute, "utf8"));

    for (let index = 0; index < lines.length; index += 1) {
      for (const match of lines[index].matchAll(LINK)) {
        let target = match[1];
        if (target.startsWith("<") && target.endsWith(">")) {
          target = target.slice(1, -1);
        }
        if (
          target === "" ||
          target.startsWith("#") ||
          target.startsWith("/") ||
          target.startsWith("//") ||
          /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)
        ) {
          continue;
        }

        const pathPart = target.split("#")[0].split("?")[0];
        if (pathPart === "") continue;

        let decoded = pathPart;
        try {
          decoded = decodeURIComponent(pathPart);
        } catch {
          // Keep the raw path when it is not valid percent-encoding.
        }

        checked += 1;
        const targetPath = resolve(dirname(absolute), decoded);
        if (!existsSync(targetPath)) {
          broken.push({ file, line: index + 1, target });
        }
      }
    }
  }

  return { checked, broken };
}

function listMarkdownFiles(root) {
  const output = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "*.md",
    ],
    { cwd: root, encoding: "utf8" },
  );
  return output.split("\0").filter(Boolean);
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const files = listMarkdownFiles(root);
  const { checked, broken } = checkLinks(root, files);

  if (broken.length > 0) {
    for (const { file, line, target } of broken) {
      console.error(`${file}:${line}: missing relative link target: ${target}`);
    }
    console.error(
      `docs links: ${broken.length} broken of ${checked} relative link(s)`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `docs links: ${checked} relative link(s) in ${files.length} file(s), all resolve`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
