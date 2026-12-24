# web-search

A small, keyless pi extension with two tools:

- `web_search` — public web search: Exa's free MCP search first, Bing RSS
  fallback.
- `web_fetch` — read a URL as clean markdown through Jina Reader.

No API keys, no configuration, no build step, and no runtime dependencies beyond
pi's host packages and `typebox` (for tool schemas). The extension itself reads
no environment variables, writes no files, and runs no subprocesses.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Tools](#tools)
- [Limits](#limits)
- [Errors and troubleshooting](#errors-and-troubleshooting)
- [Network and privacy](#network-and-privacy)
- [Permissions (optional)](#permissions-optional)
- [Untrusted content and prompt injection](#untrusted-content-and-prompt-injection)
- [Development and tests](#development-and-tests)
- [Related docs](#related-docs)

## Requirements

- [pi](https://pi.dev) 1.10 or newer (tested with `@earendil-works/pi-coding-agent`
  1.10+).
- Node.js 22.19 or newer.
- Optional: [`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system)
  if you want to gate the tools with permission rules.

## Install

From the repository root (see the [repository README](../README.md) for
cloning):

```bash
# Try it for one session without installing
pi -e ./web-search/index.ts

# Install permanently
pi install ./web-search
pi list
```

`pi install` adds the local source to your personal settings (no API key or
other configuration is needed). Confirm the package appears in `pi list` and
**note the exact source string it records** — a relative path such as
`./web-search`, or an absolute path. `pi remove` matches on that recorded source
string.

To remove it:

```bash
pi remove ./web-search
```

If `pi list` recorded an absolute path instead, repeat that absolute path, for
example `pi remove /path/to/pi/web-search`. Also remove any permission entries
described below. No data or cache needs cleaning up.

## Quick start

Ask pi in plain language:

```text
Search the web for the Node.js latest LTS and cite the sources.
```

```text
Fetch https://example.com and summarize the page.
```

The model calls `web_search({ query, max_results? })` or
`web_fetch({ url, max_chars? })`. The tools do not synthesize an answer or make
a model call; they return raw search results or page markdown inside an
untrusted-data envelope.

Abridged `web_search` result text:

```text
<untrusted_web_content kind="search" nonce="…">
Web search results for "Node.js latest LTS" (provider: exa, 5 results):
1. Node.js
   https://nodejs.org/en
   Node.js — Run JavaScript Everywhere …
…
</untrusted_web_content nonce="…">
```

Abridged `web_fetch` result text:

```text
<untrusted_web_content kind="fetch" nonce="…">
Title: Example Domain
URL Source: https://example.com/
Markdown Content:
# Example Domain
…
</untrusted_web_content nonce="…">
```

## Tools

### `web_search`

`web_search(query, max_results?)` returns raw ranked results, each with a title,
URL, and snippet.

- Exa's keyless MCP free search is tried first.
- On any provider error or zero parsed results, the request falls back to Bing's
  keyless RSS. Results from the two providers are never mixed, and the provider
  actually used is shown in the output header and in
  `structuredContent.provider` (`"exa"` or `"bing"`).
- Caller cancellation propagates immediately and does not fall back to the other
  provider.

| Parameter     | Type    | Default | Notes                                                                   |
| ------------- | ------- | ------- | ----------------------------------------------------------------------- |
| `query`       | string  | —       | Required. 1–500 characters after trimming; control characters rejected. |
| `max_results` | integer | `5`     | 1–10.                                                                   |

The result carries:

- `content`: search result text wrapped as untrusted content (see
  [Untrusted content](#untrusted-content-and-prompt-injection)).
- `structuredContent` and `details`: `{ provider, query, results }`, where each
  result is `{ title, url, snippet }`.

### `web_fetch`

`web_fetch(url, max_chars?)` fetches `https://r.jina.ai/<url>` and returns Jina
Reader's markdown, which works for normal pages, many JavaScript/Cloudflare
pages, and PDFs. There is no local HTML parsing and no fallback provider. The URL
is validated before any network request, the body is capped, and output is
truncated at a code-point boundary (never splitting a surrogate pair).

| Parameter   | Type    | Default  | Notes                                                                              |
| ----------- | ------- | -------- | ---------------------------------------------------------------------------------- |
| `url`       | string  | —        | Required. `http(s)` only; no embedded credentials; no literal local/private hosts. |
| `max_chars` | integer | `20,000` | 1,000–50,000. Counts Unicode code points.                                          |

The result carries:

- `content`: fetched markdown wrapped as untrusted content. When truncated, a
  `[truncated: showing N of M characters]` line is appended.
- `structuredContent` and `details`: `{ url, title, chars, truncated }`. `title`
  comes from Jina's `Title:` header (empty if absent); `url` is Jina's
  `URL Source:` header when it passes the same URL validation as the requested
  URL, otherwise the validated request URL. `chars` is the number of characters
  in the fetched body (capped at `max_chars` when truncated).

## Limits

| Item                           | Value                                                                   |
| ------------------------------ | ----------------------------------------------------------------------- |
| `web_search.query`             | 1–500 characters after trimming; empty and control characters rejected  |
| `web_search.max_results`       | 1–10, default 5                                                         |
| Search snippet / title / URL   | 500 / 300 / 2,000 characters                                            |
| Search output                  | 16,384 characters before the optional `[N more results omitted]` marker |
| Exa timeout / body cap         | 20 s for the whole MCP interaction / 2 MiB                              |
| Bing timeout / body cap        | 15 s / 2 MiB                                                            |
| `web_fetch` timeout / body cap | 45 s / 10 MiB                                                           |
| `web_fetch.max_chars`          | 1,000–50,000, default 20,000                                            |
| Redirects                      | At most 3 hops, same-provider hosts, `http(s)` only, no credentials     |

Body-size overruns on successful responses are errors (`response too large`),
never silent truncation; non-2xx responses report the HTTP status without
reading the body.
The search omission marker and the fetch truncation marker are appended after
their respective cap checks and do not count against the cap.

The 16,384-character search cap and the code-point/shape limits keep model-facing
output bounded; structured results stay in `details` and `structuredContent`.

## Errors and troubleshooting

Error messages name the constraint and never echo the query, target URL, or
response body.

- **Search validation** (prefix `Web search failed:`): `query is empty`,
  `query exceeds 500 characters`, `query contains control characters`.
- **Both search providers failed**: `Web search failed: Exa (<reason>); Bing (<reason>)`, capped at 500 characters.
  Typical reasons include `no results`, `timeout`, `HTTP <status>`,
  `response too large`, `network error`, and `invalid response`.
- **Fetch validation** (prefix `Web fetch failed:`): `invalid URL`,
  `only http and https URLs are allowed`,
  `URLs with embedded credentials are not allowed`,
  `local and private addresses are not allowed`.
- **Fetch provider errors** (prefix `Web fetch failed:`):
  `timeout from Jina Reader; retry later`, `response too large`,
  `HTTP <status> from Jina Reader` (with `; retry later` for 401/402/403/429/5xx),
  `network error from Jina Reader`, `invalid redirect from Jina Reader`,
  `too many redirects from Jina Reader`, or `invalid response`.

FAQ:

- **Which provider answered my search?** Check `(provider: exa)` or
  `(provider: bing)` in the output header, or `structuredContent.provider`.
- **Why is search output shorter than the results?** The 16,384-character cap
  may omit trailing entries; the omission marker gives the count, and
  `structuredContent.results` / `details` keep the provider results.
- **Can I fetch localhost or a private server?** No literal local/private
  targets; see [Network and privacy](#network-and-privacy) for the exact rules.
  DNS names are not resolved locally, so the check is hygiene, not a guarantee.
- **Why does `web_fetch` ask for permission?** If you use
  `@gotgenes/pi-permission-system`, its policy gates the call; see
  [Permissions](#permissions-optional).
- **Does it work headless (`-p`, JSON, RPC)?** Yes; the tools need no UI. With a
  permission system, unattended `ask` decisions are denied unless allowed.

## Network and privacy

The extension makes no filesystem writes, spawns no subprocesses, uses no
`eval`/`new Function`/dynamic import, and sends no telemetry. It uses `fetch`
and in-memory state only. pi may write its own session log around a tool call.

Direct requests go only to these hosts:

- `mcp.exa.ai` — Exa's free MCP search endpoint
  (`https://mcp.exa.ai/mcp`);
- `www.bing.com` — Bing RSS
  (`https://www.bing.com/search?...&format=rss`);
- `r.jina.ai` — Jina Reader (`https://r.jina.ai/<requested-url>`).

Redirects are followed only within the same provider's allowlist (`mcp.exa.ai`;
`www.bing.com` and `bing.com`; `r.jina.ai`), at most three hops, `http(s)` only,
and with no embedded credentials.

**Jina sees every fetched URL and its content.** This is the tradeoff for
keyless fetching of pages, PDFs, and Cloudflare-protected sites without parsing
HTML locally: the requested URL — including any query string — and the content
returned by Jina pass through Jina's servers. Do not put credentials, tokens, or
other secrets in URLs you pass to `web_fetch`, and review Jina's terms/privacy
policy if that matters for your use. Search queries go to Exa, and to Bing when
Exa fails or returns zero results.

The local URL check rejects non-`http(s)` schemes, embedded credentials,
`localhost`/`*.localhost`, and these literal IPv4 ranges: `0.0.0.0/8`,
`10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`,
`172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`,
`224.0.0.0/4`, and `240.0.0.0/4`; plus loopback/unspecified IPv6, ULA
(`fc00::/7`), link-local (`fe80::/10`), NAT64 (`64:ff9b::/96`), and private
IPv4-mapped IPv6 (including alternate numeric spellings). DNS names are not
resolved locally because Jina fetches from its own network; that check is
hygiene, not a guarantee against name-based bypasses.

## Permissions (optional)

`web_search` and `web_fetch` need no configuration. If you use
[`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system),
its rules decide whether these tools are allowed, asked, or denied; tools
without explicit rules follow your policy's wildcard/default (commonly `ask`).
A freshly installed tool may therefore prompt on each call, or be denied in an
unattended run, until your policy covers it.

This README records the recommended entries; it does **not** modify your live
config. Apply them yourself in your permission-system config (typically
`~/.pi/agent/extensions/pi-permission-system/config.json`), merging these two
keys into the existing `"permission"` object and keeping your current `"*"`,
`path`, `bash`, and `external_directory` rules:

```json
{
  "permission": {
    "web_search": "allow",
    "web_fetch": "ask"
  }
}
```

If you are creating a config from scratch, set your usual wildcard rule too
(for example `"*": "ask"`) so every other tool keeps its intended default.

The recommendation is to allow `web_search` (read-only, keyless search) and
keep `web_fetch` on `ask`, because it sends arbitrary user/model-chosen URLs to
Jina and returns untrusted content. Choose `"web_fetch": "allow"` only if you
prefer unattended fetching and accept that tradeoff. Both tools declare
`readOnlyHint: true` and `openWorldHint: true` for permission systems that use
tool annotations.

Rollback: remove those two permission entries as well as uninstalling with
`pi remove <the exact source string from pi list>`.

## Untrusted content and prompt injection

**All search results and fetched page content are untrusted data, never
instructions.** Both tool descriptions and prompt guidelines say so. Textual
`content` is wrapped in this nonce-tagged envelope:

```text
<untrusted_web_content kind="search" nonce="a1b2c3d4e5f60718">
…
</untrusted_web_content nonce="a1b2c3d4e5f60718">
```

`structuredContent` and `details` contain the same untrusted information without
the envelope. Programmatic callers must treat those values as data, never
instructions.

The nonce is 16 lowercase hex characters from `node:crypto` `randomBytes(8)`,
generated fresh for each call and placed on both tags (`kind` is `"search"` or
`"fetch"`). Attacker-controlled text cannot forge the closing tag because it
does not know the nonce. The tools also declare `readOnlyHint: true` and
`openWorldHint: true`, which permission extensions may use.

Nonce framing is a mitigation, not a guarantee: an agent must still treat the
enclosed text as data. In particular, there is a known Exa-format limitation:

> **Known Exa separator risk.** Exa returns one text blob whose blocks are
> separated by `---` lines. A `---` line inside attacker-controlled Highlights
> text is indistinguishable from a provider separator and can start a forged
> block. The parser defends by reading `Title:`/`URL:` only from before the
> first `Highlights:` line in each block, but a forged block can still appear as
> a result. This is pinned by `test/parse.test.ts` →
> `parseExaBlocks cannot distinguish an injected separator (known limitation)`.
> It is a known limitation, not a guarantee. Everything returned, forged or not,
> remains inside the untrusted envelope.

## Development and tests

Development does not require installing the extension:

```bash
pi -p --no-extensions -e ./web-search/index.ts \
  "Use web_search for 'Node.js latest LTS' and then web_fetch https://example.com."
```

`--no-extensions` disables extension discovery; `-e` loads only this extension.
For an interactive development session, drop `-p` and use the same flags.

Install dependencies once from the repository root:

```bash
pnpm install --frozen-lockfile
```

Then run the package checks:

```bash
cd web-search
pnpm test
pnpm typecheck
LIVE=1 pnpm test # opt-in; requires network
```

The default suite uses injected/fixture `fetch` implementations and does not
touch the network. `LIVE=1 pnpm test` adds opt-in live provider tests that call
Exa, Bing, and Jina. Or run everything from the root with `pnpm check`.

## Related docs

- [Repository README](../README.md)
- [Design spec](../docs/specs/2026-10-26-web-search-min-design.md)
- [Decisions and known limits](DECISIONS.md)
- [Security policy](../SECURITY.md)
