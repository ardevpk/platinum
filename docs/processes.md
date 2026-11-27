---
icon: Play
title: Managed processes
description: Keep servers, builds, and interactive programs running in a sandbox after the request that started them returns.
---

A managed process keeps running after the request returns. Use one for servers, builds, watchers, and REPLs. Use [`exec`](exec.md) for a command that finishes within one request.

## Start a process

Start the program and keep its handle to check it, read its output, or stop it later:

```ts
const proc = await sandbox.process.start({
  cmd: ["npm", "run", "dev"],
  cwd: "/workspace",
});

for await (const event of proc.stream()) {
  if (event.type === "stdout") process.stdout.write(event.text);
  if (event.type === "exit") break;
}
```

For Python and raw HTTP, see the [TypeScript SDK](sdk/typescript.md#run-something-that-outlives-the-call), the [Python SDK](sdk/python.md#run-something-that-outlives-the-call), or the [API reference](/docs/api).

## Work with it

With the handle you can:

- read or stream output;
- send input, including EOF;
- wait for it to finish and read the exit code;
- send a signal or stop it;
- reconnect later from another client.

Set `pty: true` when the program needs an interactive terminal. A PTY process takes keystrokes and resize events. For a short-lived shell, use the [terminal](terminal.md).

## Know how long it lives

- The process outlives the request that started it. Reconnect to it while the sandbox runs.
- Output is buffered for reading and streaming, not stored for good. Read what matters while the process runs.
- A delete ends every managed process.
- A stop keeps them when it saved memory. After a start with `restore: "memory"` they are still running and their handles still work. After `restore: "disk_only"` they are gone. See [What a start restored](sandboxes.md#what-a-start-restored).

## See also

- **[Processes & code execution](exec.md)**: one-shot commands and code
- **[Terminal](terminal.md)**: an interactive shell
- **[Run Docker in a sandbox](docker.md)**: `dockerd` as a managed process
- **[Filesystem](filesystem.md)**: read, write, and search files
