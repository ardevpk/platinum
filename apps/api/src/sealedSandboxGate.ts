// A browser started from a sealed profile (exportable: false) runs in a sandbox
// whose disk holds that profile: Chromium's own profile directory, cookies
// included. The browsers API never hands that state out (browsers/profiles.ts),
// so the sandbox API must not either. Its create tags the sandbox with
// browser_profile_sealed, on the service channel no caller can write
// (api/sandboxes.ts stripReservedMetadata, serviceMetadataOf), or
// browsers/sealTags.ts adds it to a browser whose profile was sealed later, and
// every sandbox route that reads, writes or copies its disk, or runs code in it,
// is refused here for that sandbox, whatever the key: an admin key included, as
// for a sealed profile's download. The operator routes are no exception: the
// agent upgrade runs a binary staged in the guest as PID 1, and the logs route
// reads a file off the guest's disk, so both are refused too; no operator route
// that runs code in or reads files from a sealed sandbox is left open.
//
// What stays open is what the browsers service itself sends through the sandbox
// route (browsers/service.ts sbxCall): reads, pause and resume, stop and start,
// delete, and the private exposure of the browser's own CDP port. Its guest
// steps (the profile's load and save, the CDP filter and probes) go to the guest
// agent directly (invmAgent.ts), never through these routes.
//
// ONE TABLE, the shape of runtimeGate.ts, mounted the same way: a middleware on
// sandboxesRoute's /:id/* (which the in-process dispatcher, and so every compat
// plane, goes through too), the volume routes' own middleware, and the terminal
// WebSocket preflight in server.ts. Dependency free: those three import it.

/** Reserved sandbox metadata: the browser on this sandbox started from a sealed profile. */
export const BROWSER_PROFILE_SEALED = 'browser_profile_sealed';
/** The browser's own CDP port (browsers/image.ts BROWSER_PORT; a test pins them equal). */
export const SEALED_BROWSER_CDP_PORT = 3000;
export const PROFILE_SEALED_CODE = 'profile_sealed';

/** Whether a sandbox row's metadata carries the seal. Only `true` counts, as only the service writes it. */
export function isSealedSandbox(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    && (metadata as Record<string, unknown>)[BROWSER_PROFILE_SEALED] === true;
}

interface SealedRoute {
  /** Matched against the path after the router's mount prefix, `/:id/...`, as runtimeGate.ts. */
  test: RegExp;
  /** Only these methods; every method when absent. */
  methods?: ReadonlyArray<string>;
  /** What the caller tried, in words, for the error. */
  what: string;
}

// Every route here reads, writes or copies the disk, or runs code in the guest.
// Not here, and so open: GET /:id and the list, the control-plane reads (metrics
// and usage from the host's samples, events, network, children, the agent's
// version), pause, resume, stop, start, restart, archive (a stop that keeps the
// disk in place for the same sandbox), resize, recreate, migrate, delete, the
// network and egress policy, secrets bindings, sandbox keys (a key confined to
// this sandbox reaches only what stays open), and expose, which is checked
// on its body (sealedExposeRefusal) because the browser's own CDP port must stay.
export const SEALED_ROUTES: ReadonlyArray<SealedRoute> = [
  { test: /^\/[^/]+\/(exec|run-code)$/,          what: 'running a command' },
  { test: /^\/[^/]+\/processes(\/|$)/,           what: 'running a process' },
  { test: /^\/[^/]+\/schedules(\/|$)/,           what: 'scheduling a process' },
  { test: /^\/[^/]+\/terminal(\/|$)/,            what: 'an interactive terminal' },
  { test: /^\/[^/]+\/files(\/|$)/,               what: 'filesystem access' },
  { test: /^\/[^/]+\/ssh-keys$/,                 what: 'installing SSH keys' },
  // The env reaches every process the guest starts after it (LD_PRELOAD, NODE_OPTIONS): code, in effect.
  { test: /^\/[^/]+\/env$/,                      what: 'changing the environment' },
  { test: /^\/[^/]+\/snapshots?(\/|$)/,          what: 'snapshots' },
  { test: /^\/[^/]+\/restore$/,                  what: 'restoring a snapshot onto it' },
  { test: /^\/[^/]+\/(fork|clone)$/,             what: 'copying it (fork or clone)' },
  { test: /^\/[^/]+\/(backup|restore-from-backup)$/, what: 'backups' },
  // Operator routes (api/sandboxAgent.ts, sandboxLogs.ts): a guest-staged binary run as PID 1, a guest file read.
  { test: /^\/[^/]+\/agent\/upgrade$/,           what: 'upgrading the guest agent' },
  { test: /^\/[^/]+\/logs$/,                     what: 'reading its log files' },
  // The volume routes (api/volumes.ts sandboxVolumesRoute): attach, detach, commit, pull, and PTXP's layout.
  { test: /^\/[^/]+\/volumes(\/|$)/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'], what: 'attaching volumes' },
  { test: /^\/[^/]+\/layout$/,                   what: 'mounting volumes' },
];

/** The sealed route a request names, or null when the route stays open for a sealed sandbox. */
export function sealedRouteFor(method: string, path: string): SealedRoute | null {
  const m = method.toUpperCase();
  for (const r of SEALED_ROUTES) {
    if (r.test.test(path) && (!r.methods || r.methods.includes(m))) return r;
  }
  return null;
}

export interface SealedRefusal {
  status: 403;
  body: { error: string; code: typeof PROFILE_SEALED_CODE };
}

export function sealedRefusal(what: string): SealedRefusal {
  return {
    status: 403,
    body: {
      error: `this sandbox runs a browser started from a sealed profile (exportable: false): ${what} is refused for every key, `
        + 'so the profile never leaves it. Use /v1/browsers for this browser.',
      code: PROFILE_SEALED_CODE,
    },
  };
}

/** POST /:id/expose on a sealed sandbox: only the browser's own CDP port, private, over http, as the
 *  browsers service asks for it. Anything else publishes a port the profile is not behind. */
export function sealedExposeRefusal(body: { port?: unknown; public?: unknown; protocol?: unknown; direct?: unknown; proxy_protocol?: unknown }): SealedRefusal | null {
  const own = body.port === SEALED_BROWSER_CDP_PORT && body.public !== true
    && (body.protocol === undefined || body.protocol === 'http') && body.direct !== true && body.proxy_protocol === undefined;
  return own ? null : sealedRefusal(`exposing a port other than the browser's own CDP port, privately`);
}
