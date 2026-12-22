import { bingSearch } from "./bing.ts";
import { exaSearch } from "./exa.ts";
import { CancelledError, RequestError, type FetchImpl } from "./http.ts";
import {
  collapseWhitespace,
  truncateCodePoints,
  type SearchItem,
} from "./parse.ts";
import { wrapUntrusted } from "./untrusted.ts";

export interface SearchData {
  provider: "exa" | "bing";
  query: string;
  results: SearchItem[];
}

export interface SearchRunOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
}

export const SEARCH_MAX_OUTPUT_CHARS = 16_384;

const SEARCH_MAX_QUERY_CHARS = 500;
const SEARCH_DEFAULT_MAX_RESULTS = 5;
const SEARCH_MIN_RESULTS = 1;
const SEARCH_MAX_RESULTS_LIMIT = 10;
const SEARCH_TITLE_CHARS = 300;
const SEARCH_URL_CHARS = 2_000;
const SEARCH_SNIPPET_CHARS = 500;
const SEARCH_FAILURE_CHARS = 500;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type ProviderName = SearchData["provider"];

type ProviderAttempt =
  { ok: true; items: SearchItem[] } | { ok: false; reason: string };

// Throws naming the constraint, never the supplied value. runSearch wraps
// these as "Web search failed: <message>".
export function validateQuery(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) throw new Error("query is empty");
  if (trimmed.length > SEARCH_MAX_QUERY_CHARS) {
    throw new Error(`query exceeds ${SEARCH_MAX_QUERY_CHARS} characters`);
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new Error("query contains control characters");
  }
  return trimmed;
}

export async function runSearch(
  query: string,
  maxResults: number | undefined,
  opts: SearchRunOptions = {},
): Promise<{ text: string; data: SearchData }> {
  let trimmed: string;
  try {
    trimmed = validateQuery(query);
  } catch (error) {
    throw new Error(`Web search failed: ${validationMessage(error)}`);
  }
  const limit = clampMaxResults(maxResults);

  // The chain is strictly sequential and never mixes providers: the first
  // provider that returns at least one item supplies the whole result.
  const exa = await attemptProvider(() => exaSearch(trimmed, limit, opts));
  if (exa.ok) return formatResult(trimmed, "exa", exa.items);

  const bing = await attemptProvider(() => bingSearch(trimmed, limit, opts));
  if (bing.ok) return formatResult(trimmed, "bing", bing.items);

  throw new Error(
    truncateCodePoints(
      `Web search failed: Exa (${exa.reason}); Bing (${bing.reason})`,
      SEARCH_FAILURE_CHARS,
    ),
  );
}

export function formatSearchBody(
  query: string,
  provider: string,
  items: SearchItem[],
): string {
  const entries = items.map((item, index) => formatEntry(index + 1, item));
  let included = entries.length;
  let entriesChars = 0;
  for (let i = 0; i < included; i += 1) {
    entriesChars += (i === 0 ? 1 : 2) + entries[i].length;
  }

  // Drop trailing entries until the header plus the remaining entries fits.
  // This is exact even when the header's result count changes digit width.
  while (
    included > 0 &&
    formatHeader(query, provider, included).length + entriesChars >
      SEARCH_MAX_OUTPUT_CHARS
  ) {
    entriesChars -= (included === 1 ? 1 : 2) + entries[included - 1].length;
    included -= 1;
  }

  let body = formatHeader(query, provider, included);
  if (included > 0) body += "\n" + entries.slice(0, included).join("\n\n");

  // The marker is appended after the cap check, so it may push the returned
  // string past SEARCH_MAX_OUTPUT_CHARS by its own length.
  const omitted = items.length - included;
  if (omitted > 0) body += `\n[${omitted} more results omitted]`;
  return body;
}

function formatHeader(
  query: string,
  provider: string,
  included: number,
): string {
  return `Web search results for "${query}" (provider: ${provider}, ${included} results):`;
}

function formatEntry(index: number, item: SearchItem): string {
  const title = truncateCodePoints(item.title, SEARCH_TITLE_CHARS);
  const url = truncateCodePoints(item.url, SEARCH_URL_CHARS);
  const snippet = truncateCodePoints(
    collapseWhitespace(item.snippet),
    SEARCH_SNIPPET_CHARS,
  );
  return `${index}. ${title}\n   ${url}\n   ${snippet}`;
}

async function attemptProvider(
  search: () => Promise<SearchItem[]>,
): Promise<ProviderAttempt> {
  try {
    const items = await search();
    if (items.length === 0) return { ok: false, reason: "no results" };
    return { ok: true, items };
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    return { ok: false, reason: failureReason(error) };
  }
}

function failureReason(error: unknown): string {
  if (error instanceof RequestError) return error.message;
  return "invalid response";
}

function validationMessage(error: unknown): string {
  return error instanceof Error ? error.message : "invalid query";
}

function clampMaxResults(maxResults: number | undefined): number {
  if (maxResults === undefined || !Number.isFinite(maxResults)) {
    return SEARCH_DEFAULT_MAX_RESULTS;
  }
  const floored = Math.floor(maxResults);
  if (floored < SEARCH_MIN_RESULTS) return SEARCH_MIN_RESULTS;
  if (floored > SEARCH_MAX_RESULTS_LIMIT) return SEARCH_MAX_RESULTS_LIMIT;
  return floored;
}

function formatResult(
  query: string,
  provider: ProviderName,
  items: SearchItem[],
): { text: string; data: SearchData } {
  return {
    text: wrapUntrusted("search", formatSearchBody(query, provider, items)),
    data: { provider, query, results: items },
  };
}
