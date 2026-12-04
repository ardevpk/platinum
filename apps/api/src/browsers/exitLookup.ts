// A managed-proxy browser's exit lookup, made by the sandbox's host while it
// restores the guest (host-agent exitprobe.go), instead of by the guest once it
// is up.
//
// The guest's lookup (proxy.ts applyProxy) never left from the guest: its :443
// connection is taken by the host's egress proxy and re-originated through the
// sandbox's residential grant. So the host makes the same request through the
// same grant, from the moment it picks the restore up: no node process on the
// two vCPUs Chromium is starting on, and the restore as a head start
// (reports/Browser boot speed 2026-12-04.md, 5.3). The host keeps that grant for
// the guest's own connections, so the exit it reports is the one the browser
// leaves from.
//
//   1. The sandbox create puts `exitProbe` in a browser's restore_clone payload
//      when the browser has a managed proxy (exitProbeAsk).
//   2. The browsers service asks the host for the answer as soon as the create
//      returns (invmAgent.ts hostExitLookup), beside the guest's readiness.
//   3. The exit check takes the host's answer as its first lookup when the far
//      end answered (firstFromHost). Anything else (an older host agent, a cold
//      boot, no grant, no answer, a policy that changed meanwhile) and the guest
//      makes the lookup as before. Every later request of the check (the exit
//      check of a lookup with no answer, a lookup after a move to another exit)
//      is the guest's, so a dead exit and an exit elsewhere are decided as before.
//
// No imports: the sandbox create reads this module.

/** The HTTPS lookup a managed exit is checked with (proxy.ts GEO_LOOKUP_URL): its IP, country and timezone. */
export const EXIT_LOOKUP_URL = 'https://ipinfo.io/json';

/** The restore_clone payload key the host reads (host-agent main.go sandbox.restore_clone). */
export const EXIT_PROBE_KEY = 'exitProbe';

/** How long the browsers service waits for the host's answer. The host's lookup ends within 10 s
 *  (exitprobe.go exitProbeTimeout); a guest lookup through the same exit would take as long. */
export const HOST_LOOKUP_WAIT_MS = 11_000;

/**
 * The restore payload's `exitProbe` for a sandbox the browsers service made (its reserved
 * browser_id, sandboxes.ts serviceMetadataOf) with the residential proxy in its policy: a browser
 * with a managed proxy. Nothing for anything else.
 */
export function exitProbeAsk(
  metadata: Record<string, unknown> | null | undefined,
  policy: { residential?: unknown } | null | undefined,
): { [EXIT_PROBE_KEY]?: { url: string } } {
  if (typeof metadata?.browser_id !== 'string' || !policy?.residential) return {};
  return { [EXIT_PROBE_KEY]: { url: EXIT_LOOKUP_URL } };
}

/** A probe answer in which the far end answered over HTTP, whatever its status or body. */
export const hostAnswered = (a: any): boolean => a?.ok === true && typeof a.status === 'number' && a.status > 0;

/**
 * `run`, with its first request for EXIT_LOOKUP_URL answered by the host's lookup when the far end
 * answered there. Once only: every other request, and the lookup asked again (a second ask, or the
 * exit's lookup after a move to another exit), goes to `run`.
 */
export function firstFromHost<R extends (url: string, ...rest: any[]) => Promise<any>>(fromHost: unknown, run: R): R {
  let host: unknown = hostAnswered(fromHost) ? fromHost : null;
  return ((url: string, ...rest: any[]) => {
    if (host && url === EXIT_LOOKUP_URL) {
      const a = host;
      host = null;
      return Promise.resolve(a);
    }
    return run(url, ...rest);
  }) as R;
}
