<!--
Code Gremlin skill (ROLE-188). Adapted from anthropics/claude-code-security-review (MIT, Copyright (c) 2025
Anthropic): .claude/commands/security-review.md (categories, exclusions, confidence); and
cloudflare/security-audit-skill (MIT, Copyright (c) 2025-2026 Cloudflare, Inc.): skills/security-audit/SKILL.md
(core principles, severity anchors, anti-patterns). Changed by Code Gremlin: rewritten and shortened for small local
models; one reviewer instead of sub-agents, no six-phase audit. This comment is not sent to the model. Notices:
THIRD_PARTY_NOTICES.
-->
# Skill: security review

How to check the security of a change. In a full review this is one part of it; only when the user asks for a security review is it the whole review. Report only issues you are sure can be exploited; better to miss a theory than to flood the report.

## How

1. Context: how the project already checks input, paths, permissions and secrets. New code that skips the usual check is a lead.
2. Trace the data: from where outside data enters (request, file, command line of another user, web page, model output, MCP tool result) to where it is used (shell, SQL, file path, HTML, `eval`, network call, permission decision).
3. For each candidate, name: who the attacker is and what they control, the check that should stop them, the boundary crossed, and the result (what they read, change or run). No boundary and no result: not a finding.

## What to look for

- Injection: command, SQL, path traversal, template, XSS through unsafe HTML, unsafe deserialization, `eval`.
- Access: a missing or bypassable authentication or permission check; one user reaching another's data.
- Secrets and crypto: keys or tokens in code or logs; weak or home-made crypto; certificate checks turned off.
- Data exposure: secrets or personal data in logs, errors or responses.

## Do not report

Denial of service and resource use; rate limits; missing hardening with no reachable attack; theoretical races; outdated libraries; memory safety in memory-safe languages; test-only files; documentation; log spoofing; regex injection or regex DoS; SSRF that controls only the path; values from environment variables or command-line flags of the user themself; client-side code without its own checks when the server checks; React or similar escaping (unless `dangerouslySetInnerHTML` or alike); a user harming only their own account.

## Severity and confidence

- Critical: an outside attacker runs code, reads the whole data store or takes over any account.
- High: a security control fully defeated with real damage (auth bypass, another user's data, code run with a login).
- Medium: a real violation under narrow conditions or with a small reach.
- Low: minor internals disclosed.

Report only at 8 of 10 confidence or more. Each finding: `file:line`, category, severity, the attack step by step, the evidence, and the smallest fix at the last trusted check. Lower confidence goes to «Rejected candidates» with what would confirm it. For an agent, a local daemon, an Electron app or MCP, read `security-agents`.
