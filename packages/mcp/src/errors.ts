// PlatinumError → prescriptive tool-error text.
//
// Every error message tells the agent what to DO next, not just what broke.
// The one class that gets special care is 429/402: the SDK contract forbids
// auto-retry (double-spawn is real money), so the error text itself must stop
// a naive agent from hammering the same call in a loop.

import {
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError,
} from '@platinum-dev/sdk';

/** A 404 whose request path is a files endpoint is a missing PATH, not a
 *  missing sandbox (the exec/GET-sandbox 404s carry no `/files` segment). */
export function isPathNotFound(e: unknown): boolean {
  return e instanceof NotFoundError && /\/files\b/.test(e.message);
}

export function toolErrorMessage(e: unknown, ctx?: { sandboxId?: string }): string {
  const sbx = ctx?.sandboxId ? ` ${ctx.sandboxId}` : '';

  if (e instanceof RateLimitError) {
    const wait = e.retryAfterSeconds ? `wait ~${e.retryAfterSeconds}s` : 'wait before the next call';
    return `Rate limited (429). Do NOT retry immediately — ${wait}, or free capacity by deleting `
      + `unused sandboxes (sandbox_list, then sandbox_delete). ${e.message}`;
  }
  if (e instanceof PlatinumError && (e.status === 402 || e.code === 'insufficient_credits')) {
    return `Insufficient credits / spend limit reached (402). Do NOT retry — retrying cannot succeed until `
      + `the account adds credits. You can free capacity by deleting unused sandboxes `
      + `(sandbox_list, then sandbox_delete). ${e.message}`;
  }
  if (e instanceof NotFoundError) {
    // A 404 from a files endpoint is about the PATH, not the sandbox — the box
    // exists, the file/dir doesn't. Steering the agent to sandbox_list/create
    // here would be actively wrong.
    if (isPathNotFound(e)) {
      return `Path not found on sandbox${sbx}: the sandbox exists but that file or directory `
        + `does not. Check the path with fs_list, or create parent dirs via run_command (mkdir -p). ${e.message}`;
    }
    return `Sandbox${sbx} not found — it may have been deleted or expired (ephemeral sandboxes `
      + `self-delete after their lifecycle). Call sandbox_list to see what exists, or `
      + `sandbox_create for a fresh one. ${e.message}`;
  }
  if (e instanceof ConflictError && e.code === 'sandbox_not_running') {
    return `Sandbox${sbx} is not running. run_command / run_code resume it automatically — `
      + `run a command first, or create a fresh sandbox with sandbox_create. ${e.message}`;
  }
  if (e instanceof ConflictError) {
    return `Conflict (409)${e.code ? ` [${e.code}]` : ''}: ${e.message} — the request was valid but the `
      + `resource is in the wrong state. Check current state via sandbox_list before acting again.`;
  }
  if (e instanceof AuthenticationError) {
    return `Authentication failed (401) — the API key is missing, invalid, or revoked. `
      + `Run 'pt login' again (or fix PT_TOKEN). ${e.message}`;
  }
  if (e instanceof ForbiddenError) {
    return `Forbidden (403) — the API key lacks the required scope for this operation. ${e.message}`;
  }
  if (e instanceof ValidationError) {
    return `Invalid request (400): ${e.message} — fix the arguments and call again.`;
  }
  if (e instanceof PlatinumTimeoutError) {
    return `${e.message} The operation may still be running server-side — check state via `
      + `sandbox_list before repeating any call that creates or mutates.`;
  }
  if (e instanceof PlatinumConnectionError) {
    return `Cannot reach the Platinum API — connection failed. Check the network and the configured `
      + `API URL, then retry. ${e.message}`;
  }
  if (e instanceof ServerError) {
    return `Platinum API error (${e.status}): ${e.message} The request may or may not have taken effect — `
      + `verify via sandbox_list before repeating a create or delete.`;
  }
  if (e instanceof PlatinumError) return e.message;
  return e instanceof Error ? e.message : String(e);
}
