# Two pi extensions: subagent, web-search

This tree holds two independent pi extension packages.

| Directory                    | What it is                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`subagent/`](subagent/)     | task delegation: spawns isolated `pi` child processes for `scout`/`planner`/`worker`/`reviewer` agents (bundled at lowest precedence), dispatching in single, parallel, or chain mode. |
| [`web-search/`](web-search/) | keyless web tools: `web_search` (Exa free search, Bing RSS fallback) and `web_fetch` (Jina Reader markdown), with model-facing results wrapped as untrusted data.                      |

## Install

From the repository root:

- `subagent`: `pi --extension ./subagent` for one session, or `pi install
./subagent`; see [`subagent/README.md`](subagent/README.md).
- `web-search`: `pi install ./web-search`; see
  [`web-search/README.md`](web-search/README.md) for permissions, rollback, and
  session-only development flags.

## Checks

Run the repository checks from the root:

```bash
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm check             # all of the checks above
```

Package-specific commands are in each package README.
