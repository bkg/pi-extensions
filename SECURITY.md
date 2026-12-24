# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them privately
through GitHub's private vulnerability reporting:

https://github.com/bkg/pi-extensions/security/advisories/new

Include the affected extension and commit, steps to reproduce, impact, and any
suggested fix. Reports are handled on a best-effort basis; there is no response
SLA.

## Scope

This repository contains two pi extensions.

In scope:

- `web-search`: URL validation or SSRF bypasses, redirect handling, response
  size or parser DoS, credential leakage through URLs, prompt-injection framing
  or nonce-envelope issues.
- `subagent`: argument or command injection, permission-system forwarding
  bypasses, agent discovery or precedence bugs, untrusted project-agent
  handling, child-process environment or secret exposure.

Out of scope: vulnerabilities in pi itself, the third-party providers (Exa,
Bing, Jina Reader), and documented limitations in the package documentation — for
example Jina seeing requested URLs and content, the Exa `---` separator parsing
limit, keyless providers being unofficial, or `subagent` running children
unsandboxed on the host working tree.

## Security model

- `web-search` reads no API keys or environment variables and makes direct
  requests only to `mcp.exa.ai`, `www.bing.com`, and `r.jina.ai`. Redirects are
  restricted to each provider's allowlist, including `bing.com` for Bing.
  Textual search and fetch results
  are wrapped in a nonce-tagged envelope; `structuredContent` and `details`
  contain raw untrusted data without the envelope. The envelope is a mitigation,
  not a guarantee against prompt injection.
- `subagent` spawns regular child `pi` processes on the host working tree with
  your normal permissions and globally installed extensions. It is not a
  sandbox; see `subagent/README.md` for the shared-working-tree limitation.
