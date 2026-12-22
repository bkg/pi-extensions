import { RequestError, type FetchImpl, request } from "./http.ts";
import {
  collapseWhitespace,
  decodeXmlEntities,
  extractXmlTag,
  isHttpUrl,
  stripTags,
  type SearchItem,
} from "./parse.ts";

export const BING_RSS_URL = "https://www.bing.com/search";
export const BING_TIMEOUT_MS = 15_000;
export const BING_MAX_BYTES = 2 * 1024 * 1024;

export interface BingOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
}

const BING_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BING_ACCEPT = "application/rss+xml, application/xml; q=0.9, */*;q=0.8";
const BING_ACCEPT_LANGUAGE = "en-US,en;q=0.9";

const ITEM_OPEN = "<item>";
const ITEM_CLOSE = "</item>";

export function parseBingRss(xml: string, maxResults: number): SearchItem[] {
  const items: SearchItem[] = [];
  if (maxResults <= 0 || xml.length === 0) return items;

  let cursor = 0;
  while (items.length < maxResults) {
    const open = xml.indexOf(ITEM_OPEN, cursor);
    if (open === -1) break;

    // A truncated tail (no closing tag) drops only the malformed item; items
    // parsed before it are still returned and nothing throws.
    const start = open + ITEM_OPEN.length;
    const close = xml.indexOf(ITEM_CLOSE, start);
    if (close === -1) break;

    const item = parseBingItem(xml.slice(start, close));
    if (item !== null) items.push(item);

    cursor = close + ITEM_CLOSE.length;
  }

  return items;
}

function parseBingItem(block: string): SearchItem | null {
  const title = readDecodedTag(block, "title");
  const url = readDecodedTag(block, "link");
  if (title === "" || url === "" || !isHttpUrl(url)) return null;

  // Strip markup from the raw inner text before decoding entities (R2):
  // decoding first would turn `&lt;y&gt;` into `<y>`, which stripTags would
  // then delete. Raw mode unwraps CDATA but leaves entities encoded.
  const raw = extractXmlTag(block, "description", 0, false);
  const snippet =
    raw === null
      ? ""
      : collapseWhitespace(decodeXmlEntities(stripTags(raw.value)));

  return { title, url, snippet };
}

function readDecodedTag(block: string, tag: string): string {
  const found = extractXmlTag(block, tag);
  return found === null ? "" : collapseWhitespace(found.value);
}

export async function bingSearch(
  query: string,
  maxResults: number,
  opts: BingOptions = {},
): Promise<SearchItem[]> {
  const url = `${BING_RSS_URL}?q=${encodeURIComponent(query)}&format=rss`;

  // CancelledError from `request` is deliberately not caught: the search chain
  // must rethrow a user cancel instead of reporting a provider failure.
  const result = await request(url, {
    headers: {
      "User-Agent": BING_USER_AGENT,
      Accept: BING_ACCEPT,
      "Accept-Language": BING_ACCEPT_LANGUAGE,
    },
    allowHosts: ["www.bing.com", "bing.com"],
    timeoutMs: BING_TIMEOUT_MS,
    maxBytes: BING_MAX_BYTES,
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
  });

  if (result.status < 200 || result.status >= 300) {
    throw new RequestError(`HTTP ${result.status}`);
  }

  // An empty parse is not thrown: the search chain reports "no results" for
  // this leg and both provider failures together.
  return parseBingRss(result.body, maxResults);
}
