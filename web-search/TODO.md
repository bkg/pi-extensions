# web-search — open follow-ups

- `fetch.ts parseHeader` splits the whole body before finding
  `Markdown Content:`; scan lines incrementally.
- `http.ts readBody` checks `signal.aborted` only after a read error; check per
  chunk and cancel the reader.
- `http.ts discardBody` is fire-and-forget on redirects; await/catch
  cancellation.
- `search.ts validateQuery` uses UTF-16 `.length`; align with code-point
  counting.
- `bing.ts` title/link extraction can see tags inside a description; scope it
  before `<description>`.
- `fetch.ts` should validate Jina's `URL Source:` before exposing it in
  `structuredContent`.
- `fetch.ts transportMessage` default maps unknown `RequestError` reasons to
  `invalid response`; name the reason or constrain the union.
- A 4xx/5xx body over the cap reports `response too large` before the status.
- `exa.ts` initialize validation checks id/error but not that `result` is an
  object.
- Tests: assert the captured Exa fixture's exact item count; add a 402 fetch
  test and a direct 500-character combined-search-error test.
