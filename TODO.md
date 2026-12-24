# Open follow-ups

Repository-wide follow-ups. Package-specific work is also tracked in
[`web-search/TODO.md`](web-search/TODO.md).

- `subagent`: support optional `model` overrides in the tool schema for single
  calls and individual parallel/chain items. Define precedence with agent
  frontmatter, pass the selection through to child startup, and add tests and
  README examples. Currently only agent frontmatter can select a different
  model.
- `web-search/README.md`: move nonce-generation and Exa parser test-reference
  details to `web-search/DECISIONS.md`; keep user-facing risks and handling
  guidance in the README.
- `README.md`: replace the wide directory table with two short sections to
  improve readability on narrow displays.
