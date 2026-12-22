# web-search — decisions and known limits

User-facing behavior and limits live in `README.md`; the design reference is
`docs/superpowers/specs/2026-10-26-web-search-min-design.md`. This file records
only the choices that constrain future changes.

## Decisions

- One deadline covers the whole provider attempt, including redirect hops, so
  a redirect chain cannot multiply the documented timeout.
- Bing description text is stripped of tags before XML entities are decoded:
  decoding first would turn `&lt;y&gt;` into `<y>` and then delete it as a tag.
- `web_search` keeps header plus entries within 16,384 characters before
  appending `[N more results omitted]`; the marker may take the result past the
  cap.
- `structuredContent.results` keeps every provider result (up to
  `max_results`) even when the text cap omits trailing entries.
- `max_chars` and `data.chars` count Unicode code points. Non-finite direct-call
  limits fall back to defaults before clamping.
- Fetch URL validation covers literal local/private hosts and the IPv4/IPv6
  ranges listed in `README.md`; DNS is not resolved locally because Jina makes
  the request.

## Known limits

- Exa returns one text blob, so a `---` line inside attacker-controlled
  highlights is indistinguishable from a block separator and can start a forged
  block. Title/URL are read only before `Highlights:` in each block; all results
  stay inside the untrusted envelope.
- The three keyless endpoints are unofficial/free and may rate-limit, change
  format, or disappear; fixtures and opt-in live tests make drift visible.
- `validateQuery` counts UTF-16 code units while field caps count code points,
  so an emoji-heavy query reaches the 500-unit limit early.
- Jina's `URL Source:` header is copied to `data.url` without revalidation.

Open follow-ups are tracked in `TODO.md`.
