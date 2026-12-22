export type SearchItem = {
  title: string;
  url: string;
  snippet: string;
};

const MAX_ENTITY_BODY_LENGTH = 32;
const MAX_EXA_ITEMS = 10;

export function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function decodeXmlEntities(text: string): string {
  let out = "";
  let cursor = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] !== "&") {
      i++;
      continue;
    }

    const limit = Math.min(text.length, i + 1 + MAX_ENTITY_BODY_LENGTH);
    let end = i + 1;
    while (end < limit && text[end] !== ";") end++;
    if (end >= limit || text[end] !== ";") {
      i++;
      continue;
    }

    const decoded = decodeEntityBody(text.slice(i + 1, end));
    if (decoded === null) {
      i++;
      continue;
    }

    out += text.slice(cursor, i);
    out += decoded;
    i = end + 1;
    cursor = i;
  }

  return cursor === 0 ? text : out + text.slice(cursor);
}

function decodeEntityBody(body: string): string | null {
  switch (body) {
    case "amp":
      return "&";
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "quot":
      return '"';
    case "apos":
      return "'";
  }

  if (body[0] !== "#") return null;

  let digits: string;
  let radix: number;
  if (body[1] === "x" || body[1] === "X") {
    digits = body.slice(2);
    radix = 16;
  } else {
    digits = body.slice(1);
    radix = 10;
  }
  if (digits.length === 0) return null;
  for (const ch of digits) {
    if (!isDigitInRadix(ch, radix)) return null;
  }

  const codePoint = Number.parseInt(digits, radix);
  if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) return null;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return null;
  return String.fromCodePoint(codePoint);
}

function isDigitInRadix(ch: string, radix: number): boolean {
  if (ch >= "0" && ch <= "9") return true;
  return radix === 16 && ((ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F"));
}

export function extractXmlTag(
  xml: string,
  tag: string,
  start = 0,
  decode = true,
): { value: string; end: number } | null {
  const openToken = `<${tag}`;
  const closeName = `</${tag}`;
  let search = Math.max(0, start);

  while (true) {
    const open = xml.indexOf(openToken, search);
    if (open === -1) return null;

    const afterName = open + openToken.length;
    const boundary = xml[afterName];
    if (
      boundary !== undefined &&
      boundary !== ">" &&
      boundary !== "/" &&
      !isXmlWhitespace(boundary)
    ) {
      search = afterName;
      continue;
    }

    const openEnd = xml.indexOf(">", afterName);
    if (openEnd === -1) return null;
    const contentStart = openEnd + 1;

    let closeSearch = contentStart;
    while (true) {
      const close = xml.indexOf(closeName, closeSearch);
      if (close === -1) return null;

      const afterCloseName = close + closeName.length;
      const closeBoundary = xml[afterCloseName];
      if (
        closeBoundary === ">" ||
        (closeBoundary !== undefined && isXmlWhitespace(closeBoundary))
      ) {
        const closeEnd = xml.indexOf(">", afterCloseName);
        if (closeEnd === -1) return null;
        const raw = xml.slice(contentStart, close);
        return { value: unwrapAndDecode(raw, decode), end: closeEnd + 1 };
      }

      closeSearch = afterCloseName;
    }
  }
}

function unwrapAndDecode(raw: string, decode: boolean): string {
  let value = raw.trim();
  if (value.startsWith("<![CDATA[") && value.endsWith("]]>")) {
    value = value.slice("<![CDATA[".length, -"]]>".length).trim();
  }
  return decode ? decodeXmlEntities(value) : value;
}

function isXmlWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v"
  );
}

export function stripTags(html: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;

    parts.push(html.slice(cursor, lt));
    cursor = gt + 1;
    i = gt + 1;
  }

  if (parts.length === 0) return html;
  parts.push(html.slice(cursor));
  return parts.join("");
}

export function isHttpUrl(value: string): boolean {
  const prefix = value.slice(0, 8).toLowerCase();
  return prefix.startsWith("http://") || prefix.startsWith("https://");
}

export function truncateCodePoints(text: string, max: number): string {
  if (max <= 0) return "";

  let count = 0;
  let i = 0;
  while (i < text.length && count < max) {
    i += codePointSize(text, i);
    count++;
  }
  return text.slice(0, i);
}

function codePointSize(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 2;
  }
  return 1;
}

export function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += codePointSize(text, i)) count++;
  return count;
}

export function clampInteger(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

export function parseExaBlocks(text: string): SearchItem[] {
  const items: SearchItem[] = [];
  if (text.length === 0) return items;

  const lines = text.split("\n");
  let blockStart = 0;

  // Exa returns one text blob per tool result, so a `---` line inside
  // attacker-controlled highlights is indistinguishable from a provider block
  // separator and can start a forged block. Title/URL are only read before
  // `Highlights:` in each block.
  for (let i = 0; i <= lines.length; i++) {
    const atEnd = i === lines.length;
    if (!atEnd && lines[i].trim() !== "---") continue;

    const item = parseExaBlock(lines, blockStart, i);
    if (item !== null) {
      items.push(item);
      if (items.length === MAX_EXA_ITEMS) break;
    }
    blockStart = i + 1;
  }

  return items;
}

function parseExaBlock(
  lines: string[],
  start: number,
  end: number,
): SearchItem | null {
  let title = "";
  let url = "";
  let highlightsAt = -1;

  for (let i = start; i < end; i++) {
    const line = lines[i].trim();
    if (line === "Highlights:") {
      highlightsAt = i;
      break;
    }
    if (title === "" && line.startsWith("Title:")) {
      title = collapseWhitespace(line.slice("Title:".length));
    } else if (url === "" && line.startsWith("URL:")) {
      url = collapseWhitespace(line.slice("URL:".length));
    }
  }

  if (highlightsAt === -1 || title === "" || url === "" || !isHttpUrl(url))
    return null;

  const snippet = collapseWhitespace(
    lines.slice(highlightsAt + 1, end).join("\n"),
  );
  return { title, url, snippet };
}
