# web-search — decision record

Implementation record for the plan
`docs/superpowers/plans/2026-10-26-web-search-min.md`, branch
`feat/web-search-min`, head `56372a0` (base `96b9b9e`); the review fixes
below were applied after that head.

The design spec
`docs/superpowers/specs/2026-10-26-web-search-min-design.md` is the binding
authority and was **not edited** (R8). This file records the controller rulings
made while implementing the plan, the spec-level risks and ambiguities those
rulings exposed, and the non-blocking follow-ups from the final review.

User-facing behavior and limitations are documented in `README.md`; this file
is the maintainer-facing audit trail.

## Rulings

These were made with the spec as the binding authority and the plan as its
argument. Each lists what it costs if the ruling is wrong.

1. **R1 — Create `test/fixtures/` before capturing the Exa fixture.** The plan
   named the file but never created its directory. Cost if wrong: one extra
   `mkdir`, no behavior change.
2. **R2 — Bing description parsing is raw extraction → `stripTags` →
   `decodeXmlEntities`.** `extractXmlTag` gained an optional `decode` parameter
   (default `true`) so Bing can see raw inner text. The plan's stated order
   would decode `&lt;y&gt;` to `<y>` and then delete it as a tag, contradicting
   Task 6's pinned `x &lt;y&gt;` → `x <y>`. Cost if wrong: one optional
   parameter on a helper and a different internal call order.
3. **R3 — Task 8's truncation test uses `maxChars: 1000`, not the plan's
   `30`.** The spec and Global Constraints clamp `max_chars` to 1,000–50,000,
   so a 30-character request cannot be honored. The test keeps the same
   code-point-boundary assertions with a longer body. Cost if wrong: the test's
   literal number differs from the plan; the behavior proves the same boundary.
4. **R4 — `request()` uses one deadline across the initial request and all
   redirect hops.** The spec says timeouts are per provider attempt; a per-hop
   timer could let a 4-hop chain take 4× the documented limit. Cost if wrong:
   redirect chains are bounded more tightly than a per-hop reading.
5. **R5 — The search header reports the number of entries actually included;
   the marker reports the remainder.** The plan's `formatSearchBody` signature
   has no pre-cap total, so the header cannot truthfully report it. Cost if
   wrong: a truncated header's count differs from the provider's raw total.
6. **R6 — `web_fetch` maps unmapped transport reasons to
   `Web fetch failed: <reason> from Jina Reader`.** This covers `network error`,
   `invalid redirect`, and `too many redirects`; `timeout` and
   `response too large` keep their pinned messages. The plan's "otherwise"
   would collapse distinct transport failures into `invalid response`,
   contradicting the spec's name-the-constraint/provider rule. Cost if wrong:
   wording of an untested transport-error path.
7. **R7 — Task 9 asserts the 500/1,000-character limits; Task 11 verifies the
   pinned 481/494/975.** The plan says to re-measure if wording changes and keep
   the same limits; asserting exact serialization would turn a TypeBox version
   difference into a false failure. Cost if wrong: an exact-number regression is
   caught at Task 11 instead of Task 9.
8. **R8 — Acceptance evidence lives in `README.md` and the task report; the
   spec is not edited.** Direct user instruction: "Do not edit the spec." Cost
   if wrong: the tracked spec checklist stays unticked while evidence lives
   elsewhere.
9. **R9 (revised) — `max_chars` and `data.chars` are code-point counts,
   matching `truncateCodePoints`.** For ASCII/BMP this equals JavaScript
   `.length`. The plan's astral truncation test only makes sense under
   code-point counting. Cost if wrong: astral-character counts differ from
   UTF-16 length.
10. **R10 — Permission entries are documented, not written to live config.**
    The README recommends `web_search: allow` and `web_fetch: ask`; it does not
    edit `~/.pi/agent/extensions/pi-permission-system/config.json`. Cost if
    wrong: the user must apply the documented entries manually.
11. **R11 — Keep `^1.4.0` and add a scoped pnpm release-age exclusion.**
    `web-search/pnpm-workspace.yaml` contains
    `minimumReleaseAgeExclude: ["@earendil-works/*"]` plus `allowBuilds: false`
    for three transitive dev dependencies. `pnpm install` otherwise refuses
    1.4.0 because it is inside the machine's 7-day `minimumReleaseAge`; the user
    explicitly approved the narrow pi-1.4 override. Cost if wrong: the
    exclusion also applies to future `@earendil-works/*` versions resolved
    inside this package workspace; it is scoped to that vendor and directory.
12. **R12 — `parseExaBlocks` returns at most 10 items.** The spec says "Return
    at most 10"; the plan's parser interface omitted the cap. `exaSearch` also
    slices to `numResults`. Cost if wrong: a direct caller sees at most 10
    blocks instead of all of them; the search path is unaffected.
13. **R13 — `stripTags` removes tags but keeps inner text.**
    `stripTags("a<b>bold</b>c")` is `"aboldc"`, not the plan's `"abc"`. The
    plan's expectation deletes element text and contradicts the spec's "strip
    HTML tags" wording and Task 6's pinned `A <b>bold</b> &amp; fine` →
    `A bold & fine`. Cost if wrong: Task 6 snippets would lose all anchor text.
14. **R14 — Accept the Exa text-format residual risk and disclose it.** A
    `---` line inside attacker-controlled `Highlights:` is indistinguishable
    from a provider block separator and can start a forged block. Live
    inspection showed Exa returns one `content[]` text item and no
    `structuredContent`, so there is no structured payload to parse instead.
    The behavior is pinned by test F5, commented in `parse.ts`, and disclosed in
    `README.md` as a known limitation, not a guarantee. Cost if wrong: a page
    can inject a fake result via `---` plus `Title:`/`URL:`/`Highlights:`; the
    spec's fake-Title/URL guarantee holds only when no separator is injected.
    **This is a spec-level limitation.**
15. **R15 — Extend `RequestResult` with `headers: Headers`.** Task 5 must read
    `Mcp-Session-Id` from the `initialize` response header; the original Task 3
    interface exposed only status/url/body/contentType. Cost if wrong: one
    extra result field; existing callers are unaffected.
16. **R16 — Search output keeps header + entries at or below 16,384
    characters, then appends `[N more results omitted]`.** The marker does not
    count against the cap, so the returned string may exceed 16,384 by the
    marker's length. The Task 7 test asserts the pre-marker body is within the
    cap and the returned text ends with the marker. Cost if wrong: the total
    formatted string is slightly over 16,384 when the marker is present.
17. **R17 — `data.results` carries the full provider result list passed to
    formatting**, even when the text cap omits trailing entries. The text
    carries the marker. Cost if wrong: structured content can contain trailing
    entries the model-facing text omitted.
18. **R18 — The measurement helper emits on `session_start`.** pi 1.4.0 throws
    "Extension runtime not initialized" if `getAllTools()` is called from an
    extension factory; the helper is loaded only with `-e`, and the requested
    command still prints the 481/494/975 report to stderr. Production
    `index.ts` does not register this handler. Cost if wrong: the helper runs
    one startup event later than the plan's literal wording; no production
    behavior changes.

## Review fixes (2026-10-27)

Applied after the whole-branch review. No production behavior changed: the URL
checker keeps the same accepted and rejected ranges and now uses Node's built-in
`BlockList`.

- Live Exa test asserts `data.provider === "exa"` (finding 1).
- Live PDF test uses the W3C dummy PDF instead of `arxiv.org`, which Jina
  temporarily blocked with an abuse error (finding 2).
- The decision record and plan are now tracked in git (finding 3).
- Root README lists `web-search/` and its test commands (finding 4).
- README lists the exact IPv4 ranges instead of "reserved IPv4 ranges";
  TEST-NET ranges remain accepted, matching the spec's enumerated list
  (finding 5).
- `url-safety.ts` uses `node:net` `BlockList` for IPv4/IPv6 range checks; the
  accepted and rejected behavior is unchanged, with two mapped-address cases
  added to pin it (finding 6).

## Spec-level risks and ambiguities

These are the places where the spec was silent, internally inconsistent, or
deliberately narrower than a broad reading. The implementation follows the
spec as written unless a ruling above says otherwise.

- **Exa `---` separator injection (R14).** Structural in the provider's single
  text blob; cannot be fixed without changing the provider or format. The same
  splitting also truncates a benign Markdown horizontal rule in a highlight;
  the README frames it primarily as attacker text. Pinned by F5.
- **IPv6 range list is narrower than "all local/private addresses."** The spec
  enumerates `::`, `::1`, `fc00::/7`, `fe80::/10`, `64:ff9b::/96`, and private
  `::ffff:0:0/96`; it omits IPv6 multicast `ff00::/8`, site-local `fec0::/10`,
  6to4 `2002::/16` (which can embed a private IPv4), and IPv4-compatible
  `::/96` (e.g. `::127.0.0.1`). `url-safety.ts` follows the enumerated list
  exactly. The spec also says to strip one trailing dot, so `localhost..` and
  `127.0.0.1..` are accepted. Jina, not the extension, makes the request; the
  spec explicitly excludes DNS resolution. If the intent is "all
  local/private literals," amend the spec and tests first.
- **"Control characters" is undefined.** `validateQuery` rejects C0
  (`U+0000`–`U+001F`) and DEL (`U+007F`), but not C1 (`U+0080`–`U+009F`). No
  transport or injection impact; clarify if desired.
- **"16 KB" vs 16,384 characters.** The plan pins 16,384 characters and the
  marker-exclusion interpretation (R16). The spec's "16 KB" is not a byte
  count in the implementation.
- **Code-point vs UTF-16 counts.** `max_chars`/`data.chars` use code points
  (R9), but `validateQuery` still uses JavaScript `.length`; a 300-emoji query
  is 600 UTF-16 units and is rejected as over 500. No crash or injection; a
  real but minor UX limit.
- **`data.results` vs truncated text.** Structured content keeps the full
  provider list (R17) while the text can omit trailing entries with a marker.
  Callers should not assume the two are identical when truncation occurs.
- **Jina `URL Source:` is not validated.** `data.url` copies the header value
  when present, even if it is not an http(s) URL; a malformed/malicious Jina
  response can place arbitrary text in `structuredContent.url`. Data only.
- **Bing title/link scoping.** `readDecodedTag` scans the whole `<item>`, so a
  `<title>`/`<link>` inside a raw/CDATA `<description>` can satisfy a missing
  real field. The output is still untrusted and framed; the feed is untrusted.
- **Status vs body cap precedence.** `request()` reads the body before returning
  a non-2xx status, so a 4xx/5xx response whose body exceeds 10 MiB surfaces
  `response too large` rather than `HTTP <status>`. Jina error bodies are small,
  so this is improbable; a Task 3 follow-up could check status first.
- **TEST-NET IPv4 ranges are accepted.** The code follows the spec's
  enumerated range list, so `192.0.2.0/24`, `198.51.100.0/24`, and
  `203.0.113.0/24` are not rejected. The README now lists the exact ranges
  instead of saying "reserved IPv4 ranges" (review fix).
- **The three keyless rails are unofficial/free.** They can rate-limit, change
  format, or disappear. Fixtures make format drift visible and the live suite
  is opt-in; the README does not currently emphasize this in one explicit
  sentence (a final-review minor).

## Deferred non-blocking follow-ups (final review)

The final whole-branch review returned **Ready to merge: Yes**, with no
Critical/Important findings and no deferred minors promoted. These remain
follow-ups:

- `fetch.ts parseHeader` splits the entire up-to-10 MiB body before finding
  `Markdown Content:`; scan incrementally instead.
- `http.ts readBody` checks `signal.aborted` only after a read error; check per
  chunk and cancel the reader.
- `http.ts discardBody` is fire-and-forget on redirects; await/catch the body
  cancellation.
- `search.ts validateQuery` uses UTF-16 `.length`; consider code points.
- `bing.ts` title/link extraction can see tags inside a description; scope it to
  the pre-description region.
- `fetch.ts` should validate Jina's `URL Source:` before exposing it in
  `structuredContent`.
- `fetch.ts transportMessage` default maps unknown `RequestError` reasons to
  `invalid response`; name the reason or constrain the union.
- A 4xx/5xx body over the cap reports `response too large` before the status.
- `exa.ts` initialize validation checks id/error but not that `result` is an
  object.
- Assert the captured fixture's exact item count; add a 402 fetch test and a
  direct 500-character combined-search-error test.
- README permission merge should mention keeping `external_directory`; Bing
  wording should say "fails or returns no results."
- `test/measure.ts` labels 300 as a per-tool guideline limit; the budget is
  combined snippets+guidelines, and `ToolInfo` does not expose snippets.

## Verification at the recorded head

- `cd web-search && pnpm test`: 93 pass, 4 skipped, 0 fail.
- `cd web-search && pnpm typecheck`: clean.
- `cd web-search && LIVE=1 pnpm test`: 97/97 pass.
- pi smoke test: both tools called; no extension-created config/cache/temp.
- Measurement: `web_search` 481, `web_fetch` 494, combined 975;
  snippets+guidelines 229/230.
- Spec file unchanged.

## Review verification (2026-10-27)

- `cd web-search && pnpm test`: 93 pass, 4 skipped, 0 fail.
- `cd web-search && pnpm typecheck`: clean.
- `cd web-search && LIVE=1 pnpm test`: 97/97 pass, using the W3C dummy PDF.
- Declaration lengths unchanged: `web_search` 481, `web_fetch` 494, combined
  975; snippets+guidelines 229.
