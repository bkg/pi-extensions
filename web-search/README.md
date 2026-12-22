# web-search

A small, keyless pi extension with two tools:

- `web_search` — public web search (Exa MCP free, Bing RSS fallback).
- `web_fetch` — read a URL as clean markdown through Jina Reader.

No API keys, no environment variables, no bundled runtime dependencies beyond
pi's host packages, and no build step. Its direct requests go only to the three
provider hosts listed below; it writes no files and runs no subprocesses.

## What the tools do

### `web_search`

`web_search(query, max_results?)` returns raw ranked results — each with a
title, URL, and snippet. It does **not** synthesize an answer and does not make
a model call. Exa's keyless MCP free search is tried first; on any failure or
zero parsed results the request falls back to Bing's keyless RSS. Results from
the two providers are never mixed, and the provider actually used is shown in
the output header and in `structuredContent.provider` (`"exa"` or `"bing"`).

```text
<untrusted_web_content kind="search" nonce="…">
Web search results for "Node.js latest LTS" (provider: exa, 5 results):
1. Node.js
   https://nodejs.org/en
   Node.js — Run JavaScript Everywhere …
…
</untrusted_web_content nonce="…">
```

The tool result also carries `structuredContent: { provider, query, results }`
and `details` with the same data.

### `web_fetch`

`web_fetch(url, max_chars?)` fetches `https://r.jina.ai/<url>` and returns
Jina Reader's markdown, which works for normal pages, many JavaScript/Cloudflare
pages, and PDFs. There is no local HTML parsing and no fallback provider. The
URL is validated before any network request, the body is capped, and output is
truncated at a code-point boundary (never splitting a surrogate pair).

The tool result also carries `structuredContent: { url, title, chars,
truncated }` and `details` with the same data.

## Limits

| Item                                 | Value                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `web_search.query`                   | 1–500 characters after trimming; empty and control characters rejected  |
| `web_search.max_results`             | 1–10, default 5                                                         |
| Search snippet / title / URL         | 500 / 300 / 2,000 characters                                            |
| Search output                        | 16,384 characters before the optional `[N more results omitted]` marker |
| Exa timeout / body cap               | 20 s for the whole MCP interaction / 2 MiB                              |
| Bing timeout / body cap              | 15 s / 2 MiB                                                            |
| `web_fetch` timeout / body cap       | 45 s / 10 MiB                                                           |
| `web_fetch.max_chars`                | 1,000–50,000, default 20,000                                            |
| Redirects                            | at most 3 hops, same-provider hosts, `http(s)` only, no credentials     |
| Tool declarations                    | ≤ 500 characters each, ≤ 1,000 combined                                 |
| `promptSnippet` + `promptGuidelines` | < 300 characters combined                                               |

Body-size overruns are errors (`response too large`), never silent truncation.
The search omission marker and the fetch `[truncated: …]` marker are appended
after their respective cap checks and do not count against the cap.

## Network and privacy

Keyless means no account, API key, token, cookie, or environment variable is
read. Direct requests go only to:

- `mcp.exa.ai` — Exa's free MCP search endpoint (`https://mcp.exa.ai/mcp`);
- `www.bing.com` — Bing RSS (`https://www.bing.com/search?...&format=rss`);
- `r.jina.ai` — Jina Reader (`https://r.jina.ai/<requested-url>`).

Redirects are followed only within the same provider's allowlist (`mcp.exa.ai`;
`www.bing.com` and `bing.com`; `r.jina.ai`), at most three hops.

**Jina sees every fetched URL and its content.** This is the tradeoff for
keyless fetching of pages, PDFs, and Cloudflare-protected sites without parsing
HTML locally: the requested URL — including any query string — and the content
returned by Jina pass through Jina's servers. Do not put credentials, tokens, or
other secrets in URLs you pass to `web_fetch`, and review Jina's terms/privacy
policy if that matters for your use. Search queries similarly go to Exa, and to
Bing only when Exa fails.

The local URL check rejects non-`http(s)` schemes, embedded credentials,
`localhost`/`*.localhost`, and these literal IPv4 ranges: `0.0.0.0/8`,
`10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`,
`172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`,
`224.0.0.0/4`, and `240.0.0.0/4`; plus loopback/unspecified/ULA/link-local
IPv6 and private IPv4-mapped IPv6 (including alternate numeric spellings).
DNS names are not resolved locally because Jina fetches from its own network;
that check is hygiene, not a guarantee against name-based bypasses.

The extension itself makes no filesystem writes, spawns no subprocesses, uses no
`eval`/`new Function`/dynamic import, and sends no telemetry. It uses `fetch`
and in-memory state only. pi may of course write its own session log around a
tool call; that is pi, not this extension.

## Untrusted content and prompt injection

**All search results and fetched page content are untrusted data, never
instructions.** Both tool descriptions and prompt guidelines say so, and every
result is wrapped in a nonce-tagged envelope:

```text
<untrusted_web_content kind="search" nonce="a1b2c3d4e5f60718">
…
</untrusted_web_content nonce="a1b2c3d4e5f60718">
```

The nonce is 16 lowercase hex characters from `node:crypto` `randomBytes`,
generated fresh for each call and placed on both tags. Attacker-controlled text
cannot forge the closing tag because it does not know the nonce. The tools also
declare `readOnlyHint: true` and `openWorldHint: true`, which permission
extensions may use.

Nonce framing is a mitigation, not a guarantee: an agent must still treat the
enclosed text as data. In particular, there is a known Exa-format limitation:

> **Known Exa separator risk (F5).** Exa returns one text blob whose blocks are
> separated by `---` lines. A `---` line inside attacker-controlled Highlights
> text is indistinguishable from a provider separator and can start a forged
> block. The parser defends by reading `Title:`/`URL:` only from before the
> first `Highlights:` line in each block, but a forged block can still appear as
> a result. This is pinned by `test/parse.test.ts` → `parseExaBlocks cannot
distinguish an injected separator (known F5 limitation)`. It is a known
> limitation, not a guarantee. Everything returned, forged or not, remains
> inside the untrusted envelope.

## Install

From the repository root:

```bash
cd /home/brian/projects/pi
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
example `pi remove /home/brian/projects/pi/web-search`. Also remove the
permission entries described below. No data or cache needs cleaning up.

Development does not require installing:

```bash
cd /home/brian/projects/pi
pi -p --no-extensions -e ./web-search/index.ts \
  "Use web_search for 'Node.js latest LTS' and then web_fetch https://example.com."
```

`--no-extensions` disables extension discovery; `-e` loads only this extension.
For an interactive development session, drop `-p` and use the same flags.

## Permissions

The permission system in this environment defaults every unknown tool to
`ask`. A freshly installed `web_search` or `web_fetch` will therefore prompt on
each call (or be denied in an unattended run) until the permission config gets
explicit entries.

This README records the recommended entries; it does **not** modify your live
config. Apply them yourself in
`~/.pi/agent/extensions/pi-permission-system/config.json`, merging these two
keys into the existing `"permission"` object (keep your current `"*"`, `path`,
and `bash` rules):

```json
{
  "permission": {
    "web_search": "allow",
    "web_fetch": "ask"
  }
}
```

If you are creating the config from scratch, add `"*": "ask"` inside the same
object so every other tool still defaults to asking.

The recommendation is to allow `web_search` (read-only, keyless search) and
keep `web_fetch` on `ask`, because it sends arbitrary user/model-chosen URLs to
Jina and returns untrusted content. Choose `"web_fetch": "allow"` only if you
prefer unattended fetching and accept that tradeoff. If your permission system
supports tool annotations, both tools declare `readOnlyHint: true` and
`openWorldHint: true`.

Rollback: remove those two permission entries as well as uninstalling the
package with `pi remove <the exact source string from pi list>`.

## Tests

```bash
cd web-search
pnpm install     # once
pnpm test
pnpm typecheck
LIVE=1 pnpm test # opt-in; requires network
```

The default suite uses injected/fixture `fetch` implementations and does not
touch the network: 97 tests, 93 pass, 4 live tests skipped. `LIVE=1` runs all
97, including real Exa, forced-Exa-failure Bing, `example.com`, a Cloudflare
page, and a PDF; it passed 97/97 on 2026-10-27. `pnpm typecheck` runs
`tsc --noEmit` and exits 0.

The declaration measurement helper is not a test; load it with `-e` and read
stderr:

```bash
cd /home/brian/projects/pi
pi -p --no-extensions -e ./web-search/index.ts -e ./web-search/test/measure.ts "hi" \
  2>&1 >/dev/null | tail -40
```

## Acceptance evidence

Each item from the design spec's acceptance checklist, with the evidence
recorded for this implementation (2026-10-26; review re-run 2026-10-27). The
spec itself is unchanged.

| Checklist item                                                                         | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both tools work keyless with no environment variables.                                 | `pi -p --no-extensions -e ./web-search/index.ts "Use web_search … and then web_fetch …"` exited 0 with no API key or env var; JSON-mode output contained `tool_execution_start`/`tool_execution_end` for both `web_search` and `web_fetch`. Live tests `web_search returns real results` and `web_fetch handles a normal page` passed.                                                                                                                         |
| Search returns raw ranked titles/URLs/snippets, not a synthesized answer.              | Unit test `formatSearchBody formats entries and reports zero results`; live test `web_search returns real results` returned provider `exa` with 5 ordered title/URL/snippet entries. The production search path only calls providers and formats their items; it makes no model call.                                                                                                                                                                          |
| Exa → Bing fallback works when Exa is forced to fail.                                  | Unit test `runSearch falls back to Bing when Exa fails and when Exa returns zero`; live test `forced Exa failure returns Bing results` passed using the `fetchImpl` injection seam (no production fallback flag).                                                                                                                                                                                                                                              |
| Fetch handles a normal page, a Cloudflare page, and a PDF via Jina.                    | Live tests `web_fetch handles a normal page` (`https://example.com`) and `web_fetch handles a Cloudflare page and a PDF` (`https://www.cloudflare.com/` and `https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf`) both passed.                                                                                                                                                                                                            |
| Declarations < 500 chars each and < 1,000 combined; snippets + guidelines < 300 chars. | `test/measure.ts` read from `pi.getAllTools()`: `web_search` 481, `web_fetch` 494, combined 975. Unit tests `tool declarations fit the character budget` and `snippets and guidelines fit the 300 character budget` pass; the latter measures 229 (230 if all four strings are joined with spaces). The helper measures `promptGuidelines` as 97 + 87 = 184 because `ToolInfo` does not expose `promptSnippet`.                                                |
| `structuredContent` matches `outputSchema` for both tools.                             | Unit test `structuredContent matches the declared outputSchema` walks both returned objects against their declared schemas, including the fetch and search arrays/fields.                                                                                                                                                                                                                                                                                      |
| No writes, no subprocess, no eval, no dynamic import, no telemetry.                    | A `--no-session` smoke run left the repo root unchanged and added no extension-created file under `~/.pi/agent` (only pi's own session/serving bookkeeping moved). A static search of the production modules (`web-search/*.ts`, excluding the stderr-only measurement helper) found no `child_process`, `eval(`, `new Function`, dynamic `import(`, stdout logging, filesystem write APIs, or telemetry. The extension uses only `fetch` and in-memory state. |
| URL validation, redirect policy, body caps, and error hygiene have passing unit tests. | `validateFetchUrl rejects bad schemes, credentials, and local or private targets`; `request rejects off-allowlist and over-limit redirects`; `request aborts a body over maxBytes`; `bingSearch propagates the 2 MiB body cap`; `no fetch error message leaks a URL or response body`; `no search error message leaks a query or response body`. All passed.                                                                                                   |
| 2 MiB pathological input completes quickly (no regex DoS).                             | `parsers stay linear on 2 MiB of '<'` passed in 28.7 ms in the final acceptance run, covering the tag stripper, `extractXmlTag`, and the Exa block parser.                                                                                                                                                                                                                                                                                                     |
| `pnpm test` and `pnpm typecheck` pass.                                                 | `pnpm test`: 97 tests, 93 pass, 0 fail, 4 skipped (the opt-in live tests). `pnpm typecheck`: `tsc --noEmit` exited 0 with no diagnostics. `LIVE=1 pnpm test`: 97/97 pass.                                                                                                                                                                                                                                                                                      |
| Permission expectations documented (see Install and rollback).                         | The **Permissions** section above documents the unknown-tool `ask` default, the exact recommended JSON entries (`web_search: allow`, `web_fetch: ask`), that the user applies them, and the rollback step.                                                                                                                                                                                                                                                     |
