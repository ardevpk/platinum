# Platinum project memory

## Overview

Platinum is a hardware-isolated sandbox platform — bare-metal, self-hosted, one
Cloud Hypervisor microVM per sandbox. Drop-in for E2B, Daytona, and Modal, run
on your own metal.

## Key files

- `kortix.yaml` — Kortix project manifest
- `.kortix/opencode/opencode.jsonc` — OpenCode runtime config
- `.kortix/opencode/agents/` — Agent persona definitions

## Active agents

| Agent | Purpose |
| --- | --- |
| engineer | Coding agent — develops, builds, tests, opens PRs |
| kortix | General-purpose for administrative tasks |
| qa | Quality assurance and verification |

## Infrastructure

- Control plane (Bun + Hono + Drizzle + Postgres) in `apps/api/`
- Web UI (Next.js) in `apps/web/`
- Edge proxy in `apps/edge/`
- Host agent (Go) in `hosts/`
- Release lines: main → dev, staging → staging, prod → production