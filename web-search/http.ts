export type FetchImpl = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export class RequestError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "RequestError";
    this.reason = reason;
  }
}

export class CancelledError extends RequestError {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

export interface RequestOptions {
  timeoutMs: number;
  maxBytes: number;
  allowHosts: readonly string[];
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  method?: "GET" | "POST";
  body?: string;
}

export interface RequestResult {
  status: number;
  url: string;
  body: string;
  contentType: string;
  headers: Headers;
}

const MAX_REDIRECTS = 3;
const MAX_REQUESTS = MAX_REDIRECTS + 1;

export async function request(
  url: string,
  options: RequestOptions,
): Promise<RequestResult> {
  if (options.signal?.aborted) throw new CancelledError();

  const deadline = Date.now() + options.timeoutMs;
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;

  let rejectAbort: (error: RequestError) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  // The request may settle normally just before the timer fires; keep the
  // abort rejection from becoming an unhandled rejection in that case.
  void aborted.catch(() => {});

  const onAbort = () => rejectAbort(abortReason(options.signal));
  signal.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(
    () => {
      controller.abort();
    },
    Math.max(0, deadline - Date.now()),
  );

  const work = run(url, options, signal, deadline);
  // If the deadline wins the race, the in-flight work may still reject later.
  void work.catch(() => {});

  try {
    return await Promise.race([work, aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function run(
  initialUrl: string,
  options: RequestOptions,
  signal: AbortSignal,
  deadline: number,
): Promise<RequestResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let currentUrl = initialUrl;

  for (let hop = 0; ; hop += 1) {
    if (signal.aborted) throw abortReason(options.signal);
    if (Date.now() >= deadline) throw new RequestError("timeout");

    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: options.method ?? "GET",
        headers: options.headers,
        body: options.body,
        redirect: "manual",
        signal,
      });
    } catch {
      if (signal.aborted) throw abortReason(options.signal);
      throw new RequestError("network error");
    }

    if (isRedirect(response.status)) {
      discardBody(response);
      if (hop === MAX_REQUESTS - 1)
        throw new RequestError("too many redirects");
      currentUrl = redirectTarget(response, currentUrl, options.allowHosts);
      continue;
    }

    if (response.status >= 300 && response.status < 400) {
      discardBody(response);
      throw new RequestError("invalid redirect");
    }

    if (response.status < 200 || response.status >= 300) {
      discardBody(response);
      return {
        status: response.status,
        url: currentUrl,
        body: "",
        contentType: response.headers.get("content-type") ?? "",
        headers: response.headers,
      };
    }

    const body = await readBody(
      response,
      options.maxBytes,
      signal,
      options.signal,
    );
    return {
      status: response.status,
      url: currentUrl,
      body,
      contentType: response.headers.get("content-type") ?? "",
      headers: response.headers,
    };
  }
}

function isRedirect(status: number): boolean {
  switch (status) {
    case 301:
    case 302:
    case 303:
    case 307:
    case 308:
      return true;
    default:
      return false;
  }
}

function redirectTarget(
  response: Response,
  currentUrl: string,
  allowHosts: readonly string[],
): string {
  const location = response.headers.get("location");
  if (!location) throw new RequestError("invalid redirect");

  let next: URL;
  try {
    next = new URL(location, currentUrl);
  } catch {
    throw new RequestError("invalid redirect");
  }

  if (next.protocol !== "http:" && next.protocol !== "https:") {
    throw new RequestError("invalid redirect");
  }
  if (next.username !== "" || next.password !== "") {
    throw new RequestError("invalid redirect");
  }
  if (!allowHosts.includes(next.hostname.toLowerCase())) {
    throw new RequestError("invalid redirect");
  }

  return next.toString();
}

function discardBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // The redirect body is irrelevant; ignoring cleanup failures is safe.
  }
}

async function readBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): Promise<string> {
  if (response.body === null) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  const cancelReader = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancelReader, { once: true });
  if (signal.aborted) cancelReader();

  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        if (signal.aborted) throw abortReason(callerSignal);
        throw new RequestError("network error");
      }
      if (signal.aborted) throw abortReason(callerSignal);
      if (chunk.done) break;

      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new RequestError("response too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    signal.removeEventListener("abort", cancelReader);
    try {
      await reader.cancel();
    } catch {
      // The stream may already be errored or closed.
    }
    try {
      reader.releaseLock();
    } catch {
      // A pending read keeps the lock; dropping it is still safe.
    }
  }
}

function abortReason(callerSignal: AbortSignal | undefined): RequestError {
  return callerSignal?.aborted
    ? new CancelledError()
    : new RequestError("timeout");
}
