# pi-extensions

Two independent extensions for [pi](https://pi.dev), the coding-agent CLI
(`@earendil-works/pi-coding-agent`).

| Directory                    | What it is                                                                                                                                                                            | Highlights                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [`subagent/`](subagent/)     | task delegation: spawns isolated `pi` child processes for `scout`/`planner`/`worker`/`reviewer` agents (bundled at lowest precedence), dispatching in single, parallel, or chain mode | custom agents in `~/.pi/agent/agents` and `.pi/agents`; live tool rows and `/subagents` drawer; permission-system forwarding |
| [`web-search/`](web-search/) | keyless web tools: `web_search` (Exa free search, Bing RSS fallback) and `web_fetch` (Jina Reader markdown)                                                                           | raw results with provider tracking; URL safety checks and bounded output; untrusted-content envelopes                        |

## Requirements

- [pi](https://pi.dev) 1.10 or newer (tested with
  `@earendil-works/pi-coding-agent` 1.10+)
- Node.js 22.19 or newer
- pnpm 12.29.0 for repository development and checks

## Install

Both extensions are local packages; they are not published to npm.

```bash
git clone https://github.com/bkg/pi-extensions.git
cd pi-extensions
pnpm install --frozen-lockfile
pi install ./subagent
pi install ./web-search
```

`pi install` records the local source path in your personal settings. Run
`pi list`, note the exact source string, and use that same string with
`pi remove`:

```bash
pi list
pi remove ./subagent
pi remove ./web-search
```

If `pi list` records an absolute path instead, repeat that absolute path.
Remove any permission entries you added (see each package README).

For a one-session trial without installing:

```bash
pi --extension ./subagent
pi -e ./web-search/index.ts
```

## Quick start

### subagent

```text
Use scout to map how child output is parsed.
Use a chain: scout gathers context, planner writes the plan, then worker implements it.
```

Open `/subagents [filter]` or press `ctrl+shift+a` in the TUI to inspect active
and recent runs. See [`subagent/README.md`](subagent/README.md) for modes,
custom agents, scope parameters, permission forwarding, limits, and
troubleshooting.

### web-search

```text
Search the web for the Node.js latest LTS and cite the sources.
Fetch https://example.com and summarize the page.
```

The tools are `web_search` and `web_fetch`; no keys or configuration are
needed. See [`web-search/README.md`](web-search/README.md) for parameters,
limits, privacy details, and optional permissions.

## Documentation

- [`subagent/README.md`](subagent/README.md) — full subagent user guide
- [`web-search/README.md`](web-search/README.md) — full web-search user guide
- [`web-search/DECISIONS.md`](web-search/DECISIONS.md) — decisions and known
  limits
- [`web-search/TODO.md`](web-search/TODO.md) — web-search follow-ups
- [`TODO.md`](TODO.md) — repository-wide open follow-ups
- [`docs/README.md`](docs/README.md) — documentation index and design specs
- [`CHANGELOG.md`](CHANGELOG.md) — notable user-visible changes
- [`SECURITY.md`](SECURITY.md) — vulnerability reporting and security model
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) — attribution

## Checks

From the repository root, after `pnpm install --frozen-lockfile`:

```bash
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm test:scripts
pnpm docs:check
pnpm check             # all of the checks above
```

Opt-in live network tests for `web-search` (they call Exa, Bing, and Jina):

```bash
LIVE=1 pnpm --dir web-search test
```

CI runs `pnpm install --frozen-lockfile` and `pnpm check` on Node 22.19.0
(`.github/workflows/ci.yml`). Package-specific commands are in each package
README.

## Security and limitations

- `web_fetch` sends the requested URL (including query strings) and page
  content through Jina Reader; `web_search` queries go to Exa, and to Bing when
  Exa fails or returns no results. No API keys are needed or read.
- All returned web content is untrusted data and is wrapped in a nonce-tagged
  envelope. That is a mitigation, not a guarantee against prompt injection;
  see the known limits in [`web-search/README.md`](web-search/README.md).
- `subagent` runs child `pi` processes on your host working tree with your
  normal permissions and globally installed extensions. It is not a sandbox;
  never run writers (e.g. `worker`) in parallel with each other or with your
  own edits.
- Report security issues privately as described in [`SECURITY.md`](SECURITY.md),
  not in public issues.

## License

MIT — see [`LICENSE`](LICENSE). `subagent/` is adapted from pi's MIT-licensed
`examples/extensions/subagent` example; see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
