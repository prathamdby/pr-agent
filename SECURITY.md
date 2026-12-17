# Security policy

## Supported versions

Security fixes ship on the latest stable release line of PR Agent. While PR Agent is pre-1.0 (`0.x`), minor releases may include breaking changes alongside security updates, and older releases do not receive backports.

Runtime security behavior, redaction boundaries, and operator hardening live in [docs/operations.md#security](docs/operations.md#security).

## Scope

Report vulnerabilities affecting:

- Webhook signature verification, payload parsing, or replay handling.
- Credential storage, log redaction, or outbound comment redaction.
- Workspace isolation, sensitive-path gates, or tool execution boundaries.
- Container runtime privileges, shipped dependencies, or release integrity.

## Reporting a vulnerability

Do not open a public GitHub issue, pull request, or discussion containing vulnerability details, exploit payloads, or sensitive logs.

Private vulnerability reporting on GitHub is currently disabled for this repository until the maintainer enables it in repository settings. Until the private advisory form is enabled, open a minimal issue asking the maintainer for a private reporting channel without including technical vulnerability details, proof-of-concept payloads, or affected credentials.

When sharing a report over the private channel, include:

- The affected PR Agent version or container image digest.
- Deployment method and affected role (`web`, `worker`, or both).
- Minimal steps to reproduce the issue and expected versus actual behavior.
- Redacted logs or configuration snippets with all secrets, tokens, private keys, and database URLs removed.
