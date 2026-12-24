# Changelog

Notable user-visible changes to the extensions in this repository. Both
packages are local and not published to npm, so entries are grouped under
"Unreleased" until a release process exists.

## Unreleased

### subagent

- **Breaking:** the drawer command is now `/subagents` (renamed from
  `/agents`); no alias is provided. The `ctrl+shift+a` shortcut is unchanged.
- Added the live subagent view: `/subagents [filter]`, `ctrl+shift+a`, live
  tool-row activity (elapsed time, current action, quiet warning after 20 s),
  and the run inspector drawer with transcript follow, thinking toggle, and
  abort.
- Added optional `@gotgenes/pi-permission-system` integration: child `ask`
  decisions forward to the dispatching UI (`PI_SUBAGENT_PARENT_SESSION`), and
  per-agent `permission:` frontmatter is supported.
- Docs: expanded the README with modes and parameters, custom agent authoring,
  agent scopes and trust, live-view keys, limits, failure behavior,
  troubleshooting, and output truncation details.

### web-search

- Docs: restructured the README with quick start examples, tool parameter and
  result tables, an errors/troubleshooting section, user-facing limits, optional
  permission guidance, and expanded privacy details.
- Added `web_search` (Exa free MCP search first, Bing RSS fallback) and
  `web_fetch` (Jina Reader markdown), with nonce-tagged untrusted-content
  envelopes, local/private URL validation, body caps, timeouts, redirect
  allowlists, and bounded output.
- Added opt-in live provider tests (`LIVE=1`).
