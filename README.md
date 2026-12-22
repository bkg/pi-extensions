# Two pi extensions: subagent, web-search

This tree holds two pi extension packages. They are independent of each other.

| Directory                    | What it is                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`subagent/`](subagent/)     | task delegation: spawns isolated `pi` child processes for `scout`/`planner`/`worker`/`reviewer` agents (bundled at lowest precedence), dispatching in single, parallel, or chain mode. |
| [`web-search/`](web-search/) | keyless web tools: `web_search` (Exa free search, Bing RSS fallback) and `web_fetch` (Jina Reader markdown), with model-facing results wrapped as untrusted data.                      |

## Install

Load `subagent` for a single session:

```bash
pi --extension /work/subagent
```

Or install it permanently by symlinking into your agent extensions dir:

```bash
ln -s /work/subagent ~/.pi/agent/extensions/subagent
```

Load `web-search` with `--extension /work/web-search`, or follow
[its README](web-search/README.md) for permanent install, permissions, and
rollback.

## Notes

- **Bundled agents.** `subagent` ships `scout`, `planner`, `worker`, and
  `reviewer` at the lowest precedence; a user (`~/.pi/agent/agents`) or
  project (`.pi/agents`) agent of the same name overrides its bundled
  counterpart.
- **Parallel mode is exploration/review only.** Children share the host
  working tree; nothing serializes two concurrent writers, so sequence write
  work in single or chain steps.
- **Children are regular pi processes.** They load your globally installed
  extensions (they do not inherit `--extension` flags given to the
  dispatcher) and are not sandboxed beyond what those extensions enforce;
  review the dispatch prompt, not just the tool call.
- **`subagent/prompts/` ships unregistered.** Those workflow templates are
  reference material for composing scout→planner→worker chains; pi does not
  load them as prompt templates.

## Tests

Each extension is a self-contained package with its own suite:

```bash
cd subagent && pnpm test              # unit suite (agent discovery, bundling, precedence)
cd subagent && pnpm run typecheck

cd web-search && pnpm install         # once
cd web-search && pnpm test            # unit suite (fixtures, no network)
cd web-search && pnpm run typecheck
cd web-search && LIVE=1 pnpm test     # opt-in live tests (network)

# repo-wide checks from the root
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm check             # all of the checks above
```
