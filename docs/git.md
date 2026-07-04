---
title: Git in Sandboxes
description: Run git inside the guest via exec — the HTTP git API is not implemented.
---

> **Status: not implemented.** The `/v1/sandboxes/:id/git/*` endpoints described
> below are a planned convenience layer — the control plane does **not** serve
> them today (no `git/*` routes exist in `apps/api/src`). Until they land, run
> git directly inside the sandbox via `exec` / `run-code`; the `git` binary
> ships in the base template:
>
> ```ts
> await sbx.exec(["git", "-C", "/workspace/repo", "clone", url, "."]);
> await sbx.exec(["git", "-C", "/workspace/repo", "commit", "-am", "msg"]);
> ```

In-sandbox git, exposed as HTTP endpoints. Runs the `git` binary inside the guest (the base template has it; bring your own in custom templates).

## Clone

```bash
POST /v1/sandboxes/:id/git/clone
Content-Type: application/json

{
  "url":       "https://github.com/yourorg/repo.git",
  "path":      "/workspace/repo",
  "ref":       "main",                   // branch / tag / sha
  "depth":     1,                        // shallow clone (omit for full history)
  "auth_token": "ghp_…"                  // optional — sent as basic-auth user
}
```

For SSH URLs, push an SSH key into the sandbox first via `/v1/sandboxes/:id/ssh-keys` (it lands in `~/.ssh/authorized_keys` and `~/.ssh/id_ed25519` for git's use).

## Add / commit / push / pull

```bash
POST /v1/sandboxes/:id/git/add         { "path": "/workspace/repo", "paths": [".", "src/"] }
POST /v1/sandboxes/:id/git/commit      { "path": "/workspace/repo", "message": "agent: refactor", "author": { "name": "Platinum Agent", "email": "agent@aec" } }
POST /v1/sandboxes/:id/git/push        { "path": "/workspace/repo", "remote": "origin", "branch": "main", "force": false }
POST /v1/sandboxes/:id/git/pull        { "path": "/workspace/repo", "remote": "origin", "branch": "main" }
POST /v1/sandboxes/:id/git/checkout    { "path": "/workspace/repo", "ref": "feat-x", "create": false }
```

All POST endpoints return `{ ok, stdout, stderr, exit_code }`.

## Read operations

```bash
GET /v1/sandboxes/:id/git/status?path=/workspace/repo
GET /v1/sandboxes/:id/git/branches?path=/workspace/repo
GET /v1/sandboxes/:id/git/log?path=/workspace/repo&limit=10
```

`status` returns a parsed view:

```jsonc
{
  "branch":   "main",
  "ahead":    2,
  "behind":   0,
  "dirty":    true,
  "staged":   ["src/foo.ts"],
  "unstaged": ["src/bar.ts"],
  "untracked":["TODO.md"]
}
```

## Credentials

Two patterns:

**Token in URL (HTTPS)** — short-lived agent flow. Pass `auth_token` on `/clone` and `/push`. Server forwards as `Authorization: Basic`.

**SSH key in guest** — set up once via:

```bash
POST /v1/sandboxes/:id/ssh-keys
Content-Type: application/json

{
  "private_ed25519": "-----BEGIN OPENSSH PRIVATE KEY-----\n…",
  "known_hosts":     "github.com ssh-ed25519 AAAA…"
}
```

Lives at `~/.ssh/id_ed25519` (mode 600) and `~/.ssh/known_hosts`. Use SSH-style URLs (`git@github.com:org/repo.git`) for clone/push/pull.

## Examples

### "Open this PR, run tests, push the fix"

```ts
const sbx = await dn.sandboxes.create({ template: "py3-data", ram_mb: 1024 });
await sbx.waitRunning();

// install SSH key (or use HTTPS auth_token)
await fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/ssh-keys`, {
  method: "POST",
  headers: { authorization: `Bearer ${dn.token}`, "content-type": "application/json" },
  body: JSON.stringify({ private_ed25519: process.env.DEPLOY_KEY }),
});

const git = (op, body) => fetch(`${dn.apiUrl}/v1/sandboxes/${sbx.id}/git/${op}`, {
  method: "POST",
  headers: { authorization: `Bearer ${dn.token}`, "content-type": "application/json" },
  body: JSON.stringify(body),
}).then(r => r.json());

await git("clone",    { url: "git@github.com:org/repo.git", path: "/w/repo" });
await git("checkout", { path: "/w/repo", ref: "fix/null-pointer" });
const { stdout } = await sbx.sh("cd /w/repo && pytest -q");
if (stdout.includes("passed")) {
  await git("add",    { path: "/w/repo", paths: ["src/"] });
  await git("commit", { path: "/w/repo", message: "fix(npe): handle empty input" });
  await git("push",   { path: "/w/repo", remote: "origin", branch: "fix/null-pointer" });
}
```

## See also

- **[Exec & files](exec-files.md)** — push code into the sandbox via `/files` if you don't want to clone a repo
- **[Sessions](exec-files.md#persistent-shell-sessions)** — run `cd /workspace && git …` from a persistent shell
