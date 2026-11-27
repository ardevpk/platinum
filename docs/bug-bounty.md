---
icon: ShieldCheck
title: Bug bounty
description: How to report a security vulnerability in Platinum, what is in scope, the rules for testing, and how we reward valid findings.
---

Found a security issue in Platinum? Email **[vukasin@kortix.ai](mailto:vukasin@kortix.ai)**. Do not open a public issue or post about it before we fix it.

## What to send

- What the issue is and what an attacker gains.
- Steps to reproduce, with requests, code, or a short video.
- The IDs involved: your organization ID and any sandbox, volume, or key ID (never the key itself).
- Your name or handle, if you want credit.

One issue per email. We reply to every report and tell you when the issue is fixed.

## In scope

| Target | Examples |
|---|---|
| `api.platinum.dev` | Auth bypass, access to another organization's resources, scope or role escalation |
| `www.platinum.dev` and the dashboard | Account takeover, XSS, CSRF with real impact |
| Sandboxes | Escape from a sandbox to its host or to another sandbox, bypass of an egress rule |
| Preview URLs on `sbx.platinum.dev` | Access to a private exposure without its token |
| Secrets | Reading a bound secret's value inside the sandbox, other than through an allowed host that echoes it |
| SDKs, CLI, and MCP server | `@platinum-dev/sdk`, `platinum-sdk`, `@platinum-dev/cli`, `@platinum-dev/mcp` |

## Out of scope

- Running code as root inside your own sandbox. That is the product.
- Outbound traffic from your own sandbox that no egress rule blocks.
- Denial of service, load tests, and rate-limit reports without a security impact.
- Social engineering, phishing, and physical attacks.
- Reports from automated scanners without a working proof of concept.
- Missing headers, cookie flags, or SPF/DMARC records without a demonstrated attack.
- Self-XSS and clickjacking on pages with no sensitive action.
- Issues in third-party services we use, unless our integration causes them.
- Development and staging environments.

## Rules

- Test only against your own account and organization.
- If you reach another customer's data, stop, do not keep or share it, and tell us right away.
- Do not degrade the service for other users.
- Give us 90 days to fix an issue before you disclose it. We can agree on another date together.

If you follow these rules in good faith, we will not take legal action against you for your research.

## Rewards

Platinum is in beta, and we do not run a paid bounty program. For a valid, previously unreported issue, we may grant Platinum credits at our discretion. The amount depends on impact and report quality.
