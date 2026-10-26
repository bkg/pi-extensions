import { randomBytes } from "node:crypto";

export function wrapUntrusted(kind: "search" | "fetch", body: string): string {
  const nonce = randomBytes(8).toString("hex");
  return `<untrusted_web_content kind="${kind}" nonce="${nonce}">\n${body}\n</untrusted_web_content nonce="${nonce}">`;
}
