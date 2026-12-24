import {
  CancelledError,
  RequestError,
  type FetchImpl,
  type RequestResult,
  request,
} from "./http.ts";
import { parseExaBlocks, type SearchItem } from "./parse.ts";

export const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
export const EXA_TIMEOUT_MS = 20_000;
export const EXA_MAX_BYTES = 2 * 1024 * 1024;

export interface ExaOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
}

const PROTOCOL_VERSION = "2025-03-26";
const CLIENT_NAME = "pi-web-search-min";
const CLIENT_VERSION = "0.1.0";
const INITIALIZE_ID = 1;
const TOOL_CALL_ID = 2;

export function parseSseEvents(body: string): unknown[] {
  const events: unknown[] = [];
  const lines = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    try {
      events.push(JSON.parse(payload));
    } catch {
      // A malformed event is skipped; other events may still carry a response.
    }
  };

  for (const line of lines) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (!line.startsWith("data:")) continue;

    let value = line.slice("data:".length);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
  }
  flush();

  return events;
}

export function findResponse(
  events: unknown[],
  id: number,
): Record<string, unknown> | null {
  for (const event of events) {
    if (!isRecord(event)) continue;
    if (event.id !== id) continue;
    return event;
  }
  return null;
}

export function toolTextFromResponse(
  response: Record<string, unknown>,
): string {
  if ("error" in response) throw invalidResponse();

  const result = response.result;
  if (!isRecord(result)) throw invalidResponse();
  if (result.isError === true) throw invalidResponse();

  const content = result.content;
  if (!Array.isArray(content)) throw invalidResponse();

  let text = "";
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type !== "text") continue;
    if (typeof item.text !== "string") continue;
    text += item.text;
  }
  return text;
}

export async function exaCallToolText(
  query: string,
  numResults: number,
  opts: ExaOptions = {},
): Promise<string> {
  const deadline = Date.now() + EXA_TIMEOUT_MS;

  const initialized = await postJsonRpc(
    {
      jsonrpc: "2.0",
      id: INITIALIZE_ID,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      },
    },
    opts,
    deadline,
    null,
  );
  const initializeResponse = responseFromResult(initialized, INITIALIZE_ID);
  if ("error" in initializeResponse) throw invalidResponse();
  if (!isRecord(initializeResponse.result)) throw invalidResponse();
  const sessionId = initialized.headers.get("mcp-session-id");

  await postJsonRpc(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    opts,
    deadline,
    sessionId,
  );

  const toolsCall = await postJsonRpc(
    {
      jsonrpc: "2.0",
      id: TOOL_CALL_ID,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: { query, numResults },
      },
    },
    opts,
    deadline,
    sessionId,
  );

  return toolTextFromResponse(responseFromResult(toolsCall, TOOL_CALL_ID));
}

export async function exaSearch(
  query: string,
  numResults: number,
  opts: ExaOptions = {},
): Promise<SearchItem[]> {
  return parseExaBlocks(await exaCallToolText(query, numResults, opts)).slice(
    0,
    numResults,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): RequestError {
  return new RequestError("invalid response");
}

async function postJsonRpc(
  payload: unknown,
  opts: ExaOptions,
  deadline: number,
  sessionId: string | null,
): Promise<RequestResult> {
  if (opts.signal?.aborted) throw new CancelledError();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new RequestError("timeout");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId !== null && sessionId !== "") {
    headers["Mcp-Session-Id"] = sessionId;
  }

  const result = await request(EXA_MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    timeoutMs: remaining,
    maxBytes: EXA_MAX_BYTES,
    allowHosts: ["mcp.exa.ai"],
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
  });

  if (result.status < 200 || result.status >= 300) {
    throw new RequestError(`HTTP ${result.status}`);
  }
  return result;
}

function responseFromResult(
  result: RequestResult,
  expectedId: number,
): Record<string, unknown> {
  let response: unknown;

  if (result.contentType.toLowerCase().includes("text/event-stream")) {
    response = findResponse(parseSseEvents(result.body), expectedId);
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.body);
    } catch {
      throw invalidResponse();
    }
    response = findResponse(
      Array.isArray(parsed) ? parsed : [parsed],
      expectedId,
    );
  }

  if (!isRecord(response)) throw invalidResponse();
  return response;
}
