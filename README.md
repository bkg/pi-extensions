# Two pi extensions: subagent, web-search

Two independent extensions for [pi](https://pi.dev), the coding-agent CLI
(`@earendil-works/pi-coding-agent`).

| Directory                    | What it is                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`subagent/`](subagent/)     | task delegation: spawns isolated `pi` child processes for `scout`/`planner`/`worker`/`reviewer` agents (bundled at lowest precedence), dispatching in single, parallel, or chain mode. |
| [`web-search/`](web-search/) | keyless web tools: `web_search` (Exa free search, Bing RSS fallback) and `web_fetch` (Jina Reader markdown), with model-facing results wrapped as untrusted data.                      |

## Requirements

- [pi](https://pi.dev) (tested with `@earendil-works/pi-coding-agent` 1.10+)
- Node.js >= 22.19.0 (the minimum pi requires)
- pnpm 12.29.0

## Install

Both extensions are local packages; they are not published to npm.

```bash
git clone https://github.com/bkg/pi-extensions.git
cd pi-extensions
pnpm bootstrap       # installs root and both packages with frozen lockfiles
pi install ./subagent
pi install ./web-search
```

`pi install` records the local path; see each package README for removal
instructions and permission configuration. For a one-session trial without
installing, run `pi --extension ./subagent` or
`pi -e ./web-search/index.ts`.

- [`subagent/README.md`](subagent/README.md): modes, bundled agents, agent
  scopes, permission forwarding, and the shared-working-tree limitation.
- [`web-search/README.md`](web-search/README.md): tool behavior, limits,
  network/privacy details, untrusted-content handling, and permissions.

### Usage

- **subagent:** ask pi to “use the subagent tool to delegate … to the worker”.
- **web-search:** ask pi to search the web or fetch a URL; the tools are
  `web_search` and `web_fetch`.

## Checks

From the repository root, after `pnpm bootstrap`:

```bash
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm check             # all of the checks above
```

Opt-in live network tests for `web-search`:

```bash
LIVE=1 pnpm --dir web-search test
```

CI runs `pnpm bootstrap` and `pnpm check` on Node 22.19.0
(`.github/workflows/ci.yml`). Package-specific commands are in each package
README.

## Security and limitations

- `web_fetch` sends the requested URL (including query strings) and page
  content through Jina Reader; `web_search` queries go to Exa, and to Bing when
  Exa fails. No API keys are needed or read.
- All returned web content is untrusted data and is wrapped in a nonce-tagged
  envelope. That is a mitigation, not a guarantee against prompt injection;
  see the known limits in [`web-search/README.md`](web-search/README.md).
- `subagent` runs child `pi` processes on your host working tree with your
  normal permissions and globally installed extensions. It is not a sandbox;
  never run writers (e.g. `worker`) in parallel with each other or with your
  own edits.
- Report security issues privately as described in [`SECURITY.md`](SECURITY.md),
  not in public issues.

## Docs

- Design specs: [`docs/superpowers/specs/`](docs/superpowers/specs/)
- `web-search` decisions and known limits:
  [`web-search/DECISIONS.md`](web-search/DECISIONS.md)
- `web-search` open follow-ups: [`web-search/TODO.md`](web-search/TODO.md)

## License

MIT — see [`LICENSE`](LICENSE). `subagent/` is adapted from pi's MIT-licensed
`extensions/subagent` example; see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
