const INVALID_URL = "invalid URL";
const UNSAFE_SCHEME = "only http and https URLs are allowed";
const EMBEDDED_CREDENTIALS = "URLs with embedded credentials are not allowed";
const PRIVATE_ADDRESS = "local and private addresses are not allowed";

/**
 * Validate an untrusted web_fetch target before any network request.
 *
 * Returns the parsed URL, or throws with a fixed message that names the rule
 * but never echoes the input. DNS names are not resolved; only literal local
 * and private addresses are rejected.
 */
export function validateFetchUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(INVALID_URL);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(UNSAFE_SCHEME);
  }

  if (url.username !== "" || url.password !== "") {
    throw new Error(EMBEDDED_CREDENTIALS);
  }

  if (isLocalOrPrivateHost(url.hostname)) {
    throw new Error(PRIVATE_ADDRESS);
  }

  return url;
}

function isLocalOrPrivateHost(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/\.$/, "");

  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return true;
  }

  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const groups = expandIpv6(hostname.slice(1, -1));
    return groups === null || isPrivateIpv6(groups);
  }

  if (hostname.includes(":")) {
    const groups = expandIpv6(hostname);
    return groups === null || isPrivateIpv6(groups);
  }

  const ipv4 = parseIpv4(hostname);
  return ipv4 !== null && isPrivateIpv4(ipv4);
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function isPrivateIpv4(octets: number[]): boolean {
  const a = octets[0]!;
  const b = octets[1]!;
  const c = octets[2]!;

  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10
    a === 127 || // 127.0.0.0/8
    (a === 169 && b === 254) || // 169.254.0.0/16
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15
    a >= 224 // 224.0.0.0/4 and 240.0.0.0/4
  );
}

/**
 * Expand a canonical or compressed IPv6 literal to eight 16-bit groups.
 * The WHATWG parser canonicalizes `::ffff:127.0.0.1` to hex groups, but a
 * dotted embedded IPv4 tail is accepted defensively.
 */
function expandIpv6(value: string): number[] | null {
  let text = value.toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);

  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    if (lastColon < 0) return null;
    const ipv4 = parseIpv4(text.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const high = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const low = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups =
    halves.length === 2
      ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
      : left;

  if (groups.length !== 8) return null;

  const expanded: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    expanded.push(parseInt(group, 16));
  }
  return expanded;
}

function isPrivateIpv6(groups: number[]): boolean {
  const first = groups[0]!;

  // :: and ::1
  if (groups.every((group) => group === 0)) return true;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;

  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10

  // 64:ff9b::/96
  if (
    first === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    return true;
  }

  // ::ffff:0:0/96 with an embedded IPv4 address in a private range.
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const embedded = [
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff,
    ];
    return isPrivateIpv4(embedded);
  }

  return false;
}
