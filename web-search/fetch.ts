import {
  CancelledError,
  RequestError,
  request,
  type FetchImpl,
  type RequestResult,
} from "./http.ts";
import { clampInteger, countCodePoints, truncateCodePoints } from "./parse.ts";
import { wrapUntrusted } from "./untrusted.ts";
import { validateFetchUrl } from "./url-safety.ts";

export const JINA_BASE = "https://r.jina.ai/";
export const FETCH_TIMEOUT_MS = 45_000;
export const FETCH_MAX_BYTES = 10 * 1024 * 1024;

export type FetchData = {
  url: string;
  title: string;
  chars: number;
  truncated: boolean;
};

export interface FetchRunOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
}

const FETCH_DEFAULT_MAX_CHARS = 20_000;
const FETCH_MIN_MAX_CHARS = 1_000;
const FETCH_MAX_MAX_CHARS = 50_000;
const MARKDOWN_CONTENT_LINE = "Markdown Content:";
const INVALID_RESPONSE = "Web fetch failed: invalid response";

interface JinaHeader {
  title: string;
  url: string | null;
}

export async function runFetch(
  url: string,
  maxChars: number | undefined,
  opts: FetchRunOptions = {},
): Promise<{ text: string; data: FetchData }> {
  let validated: URL;
  try {
    validated = validateFetchUrl(url);
  } catch (error) {
    throw new Error(`Web fetch failed: ${validationMessage(error)}`);
  }
  const limit = clampInteger(
    maxChars,
    FETCH_MIN_MAX_CHARS,
    FETCH_MAX_MAX_CHARS,
    FETCH_DEFAULT_MAX_CHARS,
  );

  // `request` owns redirects, the timeout, and the body cap. Cancellation is
  // deliberately rethrown untouched; every other failure becomes a fixed
  // message that never echoes the URL, a hostname, or a response body.
  let result: RequestResult;
  try {
    result = await request(`${JINA_BASE}${validated.href}`, {
      method: "GET",
      headers: {
        Accept: "text/plain",
        "X-Return-Format": "markdown",
      },
      allowHosts: ["r.jina.ai"],
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: FETCH_MAX_BYTES,
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
    });
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    throw new Error(transportMessage(error));
  }

  if (result.status < 200 || result.status >= 300) {
    throw new Error(statusMessage(result.status));
  }

  const header = classifyBody(result.body);
  const body = result.body;
  const total = countCodePoints(body);
  const truncated = total > limit;
  const kept = truncated ? truncateCodePoints(body, limit) : body;
  const content = truncated
    ? `${kept}\n[truncated: showing ${limit} of ${total} characters]`
    : kept;

  return {
    text: wrapUntrusted("fetch", content),
    data: {
      url: reportedUrl(header.url, validated.href),
      title: header.title,
      chars: truncated ? limit : total,
      truncated,
    },
  };
}

function reportedUrl(headerUrl: string | null, requested: string): string {
  if (headerUrl === null || headerUrl === "") return requested;
  try {
    return validateFetchUrl(headerUrl).href;
  } catch {
    return requested;
  }
}

function validationMessage(error: unknown): string {
  return error instanceof Error ? error.message : "invalid URL";
}

function transportMessage(error: unknown): string {
  if (!(error instanceof RequestError)) return INVALID_RESPONSE;

  switch (error.reason) {
    case "timeout":
      return "Web fetch failed: timeout from Jina Reader; retry later";
    case "response too large":
      return "Web fetch failed: response too large";
    case "network error":
    case "invalid redirect":
    case "too many redirects":
      return `Web fetch failed: ${error.reason} from Jina Reader`;
    default:
      return INVALID_RESPONSE;
  }
}

function statusMessage(status: number): string {
  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 429 ||
    status >= 500
  ) {
    return `Web fetch failed: HTTP ${status} from Jina Reader; retry later`;
  }
  return `Web fetch failed: HTTP ${status} from Jina Reader`;
}

function classifyBody(body: string): JinaHeader {
  const trimmed = body.trim();
  if (trimmed.length === 0) throw new Error(INVALID_RESPONSE);

  // Jina can return a JSON error document with a 2xx status. Only an object
  // carrying both fields is an error document; any other body still has to
  // look like a Reader response.
  if (trimmed.startsWith("{") && isErrorDocument(trimmed)) {
    throw new Error(INVALID_RESPONSE);
  }

  const header = parseHeader(body);
  if (header === null) throw new Error(INVALID_RESPONSE);
  return header;
}

function isErrorDocument(trimmed: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }

  return (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    "code" in parsed &&
    "message" in parsed
  );
}

function parseHeader(body: string): JinaHeader | null {
  let title: string | null = null;
  let url: string | null = null;
  let start = 0;

  while (start <= body.length) {
    const newline = body.indexOf("\n", start);
    const end = newline === -1 ? body.length : newline;
    const line = body.slice(start, end).trim();
    if (line === MARKDOWN_CONTENT_LINE) {
      return { title: title ?? "", url };
    }
    if (title === null && line.startsWith("Title:")) {
      title = line.slice("Title:".length).trim();
    } else if (url === null && line.startsWith("URL Source:")) {
      url = line.slice("URL Source:".length).trim();
    }
    if (newline === -1) break;
    start = newline + 1;
  }

  return null;
}
