import { BlockList, isIP } from "node:net";

const INVALID_URL = "invalid URL";
const UNSAFE_SCHEME = "only http and https URLs are allowed";
const EMBEDDED_CREDENTIALS = "URLs with embedded credentials are not allowed";
const PRIVATE_ADDRESS = "local and private addresses are not allowed";

// The IPv4 ranges the design spec lists. The mapped entries below cover the
// same ranges when they appear inside an IPv6 address as ::ffff:a.b.c.d.
const PRIVATE_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const PRIVATE_V6: ReadonlyArray<readonly [string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["64:ff9b::", 96],
];

const BLOCKED = new BlockList();
for (const [net, prefix] of PRIVATE_V4) {
  BLOCKED.addSubnet(net, prefix, "ipv4");
  // The same range as an IPv4-mapped IPv6 address, ::ffff:a.b.c.d.
  BLOCKED.addSubnet(`::ffff:${net}`, 96 + prefix, "ipv6");
}
for (const [net, prefix] of PRIVATE_V6) {
  BLOCKED.addSubnet(net, prefix, "ipv6");
}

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

  // WHATWG URL keeps IPv6 literals bracketed; BlockList wants the bare address.
  const address =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;

  switch (isIP(address)) {
    case 4:
      return BLOCKED.check(address, "ipv4");
    case 6:
      return BLOCKED.check(address, "ipv6");
    default:
      return false;
  }
}
