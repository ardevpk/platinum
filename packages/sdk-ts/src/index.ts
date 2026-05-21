// @aegent-cloud/sdk — typed TypeScript client.
//
// Usage:
//   import { AegentCloud } from '@aegent-cloud/sdk';
//
//   const dn = new AegentCloud({ token: process.env.AEC_TOKEN! });
//
//   const sbx = await dn.sandboxes.create({
//     template: 'kortix-computer',
//     type:     'ephemeral',     // auto-stop 15m, archive 7d, delete 30d
//     region:   'fr-par',
//     env:      { OPENAI_API_KEY: '…' },
//   });
//   await sbx.waitRunning();
//
//   const r = await sbx.exec(['uname','-a']);
//   await sbx.runCode('print(2+2)', { lang: 'python' });
//
//   await sbx.share.put('inputs/data.parquet', fs.readFileSync('./local.parquet'));
//   await sbx.exec(['python','train.py','--in','/mnt/dnah-share/inputs/data.parquet']);
//
//   const twin = await sbx.fork();
//   await sbx.delete();

// ───────────────────────── types ─────────────────────────

export interface AegentCloudOptions {
  apiUrl?: string;       // default: process.env.AEC_API_URL ?? 'http://127.0.0.1:3000'
  token: string;         // API key (dnah_live_…) OR admin token
  fetch?: typeof fetch;  // override (for tests)
  timeoutMs?: number;    // per-request default; share I/O overrides per call
}

export type SandboxType = 'persistent' | 'ephemeral';
export type ExecLang    = 'python' | 'bash' | 'node' | 'sh';

export interface SandboxSpec {
  template:           string;
  /** persistent (default) | ephemeral (auto-stop 15m, archive 7d, delete 30d). */
  type?:              SandboxType;
  /** Pin to a specific region (must have at least one ready host). */
  region?:            string;
  cpu?:               number;      // default = template default
  ram_mb?:            number;
  disk_gb?:           number;
  gpus?:              number;      // default 0 — requires hosts with vfio-bound GPUs
  /** Env vars — written to /etc/environment on boot AND set on the running guest. */
  env?:               Record<string, string>;
  /** Alias of `env` for E2B compatibility. Both are merged. */
  envVars?:           Record<string, string>;
  /** Pre-existing volume IDs to attach at create-time. */
  volume_ids?:        string[];
  /** OpenSSH public keys, one per line — written to /root/.ssh/authorized_keys. */
  ssh_keys?:          string[];
  /** Default language for `runCode` calls. */
  language?:          ExecLang;
  /** Auto-lifecycle overrides — 0 = disabled. Defaults set by `type`. */
  auto_stop_minutes?:  number;
  auto_archive_days?:  number;
  auto_delete_days?:   number;
  /** Arbitrary metadata — surfaced on GET /v1/sandboxes/:id. */
  metadata?:          Record<string, unknown>;
}

export interface SandboxState {
  id: string;
  orgId: string;
  templateId: string;
  hostId: string | null;
  state: 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping'
       | 'stopped' | 'resuming' | 'archived'
       | 'failed-provision' | 'failed-start' | 'lost' | 'deleted';
  type?: SandboxType;
  region: string | null;
  cpu: number;
  ramMb: number;
  diskGb: number;
  vsockCid: number | null;
  internalIp: string | null;
  exposedPorts: number[];
  metadata: Record<string, unknown>;
  errorMessage: string | null;
  autoStopMinutes?: number;
  autoArchiveDays?: number;
  autoDeleteDays?:  number;
  lastActivityAt?:  string | null;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  deletedAt: string | null;
}

export interface ExecResult {
  stdout:    string;
  stderr:    string;
  exit_code: number;
  error?:    string;
}

export interface ExposeResult {
  url: string;
  port: number;
  sandbox_id: string;
}

export interface SnapshotResult {
  id: string;
  size_bytes: number;
  took_ms: number;
  signed?: boolean;
}

export interface ForkResult {
  id: string;        // new sandbox id
  parent_id: string;
  state: string;
}

export interface ShareEntry {
  name:     string;
  size:     number;
  is_dir:   boolean;
  mode:     string;
  mtime_ms: number;
}
export interface ShareListResult { entries: ShareEntry[]; path: string; }
export interface ShareStatResult { size: number; is_dir: boolean; mode: string; mtime_ms: number; }
export interface SharePutResult  { path: string; bytes: number; }
export interface ShareInfo       { guest_mount: string; sandbox_id: string; fs_type: 'virtio-fs'; }

export interface RegionInfo { region: string; hosts: number; }

class AegentCloudError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, message: string) {
    super(message);
    this.name = 'AegentCloudError';
  }
}
export { AegentCloudError };

// ───────────────────────── client ─────────────────────────

export class AegentCloud {
  readonly apiUrl: string;
  readonly token: string;
  private readonly _fetch: typeof fetch;
  readonly timeoutMs: number;

  constructor(opts: AegentCloudOptions) {
    this.apiUrl = (opts.apiUrl
      ?? (typeof process !== 'undefined' ? process.env?.AEC_API_URL : '')
      ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    this.token = opts.token;
    this._fetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  // ──────────── low-level request ────────────
  async request<T = unknown>(
    method: string, path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; rawBody?: Uint8Array | string | ArrayBuffer | Blob; rawResponse?: boolean; query?: Record<string, string | number | boolean | undefined> },
  ): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts?.timeoutMs ?? this.timeoutMs);
    try {
      const q = opts?.query
        ? '?' + Object.entries(opts.query)
            .filter(([, v]) => v !== undefined && v !== '')
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
            .join('&')
        : '';
      const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
      // fetch accepts Uint8Array at runtime in every modern runtime (Bun/Node/Deno/
      // browsers); the lib.dom.d.ts BodyInit union doesn't include it cleanly across
      // versions, so cast through `any` once at the boundary instead of polluting
      // every call site.
      let payload: any;
      if (opts?.rawBody !== undefined) {
        payload = opts.rawBody;
      } else if (body !== undefined) {
        headers['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const res = await this._fetch(this.apiUrl + path + q, { method, headers, body: payload, signal: ctl.signal });
      if (opts?.rawResponse) return res as unknown as T;
      const text = await res.text();
      const parsed = text ? safeParse(text) : null;
      if (!res.ok) {
        throw new AegentCloudError(res.status, parsed ?? text, `${method} ${path} → ${res.status}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  // ──────────── high-level: sandboxes ────────────
  readonly sandboxes = {
    create: async (spec: SandboxSpec): Promise<Sandbox> => {
      const created = await this.request<{ id: string; state: string; host_id: string; warm?: boolean }>('POST', '/v1/sandboxes', spec);
      return new Sandbox(this, created.id, { state: created.state, hostId: created.host_id, warm: created.warm });
    },
    get:    async (id: string): Promise<SandboxState> => this.request<SandboxState>('GET', `/v1/sandboxes/${id}`),
    list:   async (opts?: { limit?: number; offset?: number; state?: string }): Promise<{ rows: SandboxState[]; total: number; has_more: boolean }> => {
      return this.request('GET', '/v1/sandboxes', undefined, {
        query: { paginated: 'true', limit: opts?.limit ?? 50, offset: opts?.offset ?? 0, state: opts?.state },
      });
    },
    delete: async (id: string): Promise<void> => { await this.request('DELETE', `/v1/sandboxes/${id}`); },
  };

  readonly templates = {
    list: async (): Promise<Array<{ id: string; name: string; version: string; state: string; defaultCpu?: number; defaultRamMb?: number; defaultDiskGb?: number; region?: string | null }>> =>
      this.request('GET', '/v1/templates'),
  };

  readonly regions = {
    /** GET /v1/regions — regions with at least one ready host. */
    list: async (): Promise<RegionInfo[]> => this.request('GET', '/v1/regions'),
  };

  readonly health = {
    check: async (): Promise<{ status: string; ts: string }> => this.request('GET', '/health'),
  };

  /** Identity + role of the current bearer. */
  async me(): Promise<{ orgId: string; role: 'admin' | 'org'; userId?: string; orgRole?: 'owner' | 'admin' | 'member' }> {
    return this.request('GET', '/v1/me');
  }
}

// ───────────────────────── sandbox handle ─────────────────────────

export interface SandboxInit {
  state?: string;
  hostId?: string | null;
  warm?:  boolean;
}

export class Sandbox {
  /** True if the create() returned a warm-pool VM (claim, not spawn). */
  readonly warm: boolean;
  /** Host that runs this sandbox — may change on cross-host resume. */
  hostId: string | null;

  constructor(public readonly client: AegentCloud, public readonly id: string, init: SandboxInit = {}) {
    this.warm = !!init.warm;
    this.hostId = init.hostId ?? null;
  }

  // ── lifecycle ──
  async refresh(): Promise<SandboxState> {
    const s = await this.client.sandboxes.get(this.id);
    this.hostId = s.hostId;
    return s;
  }

  /** Block until the sandbox reaches state='running'. */
  async waitRunning(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const intervalMs = opts?.intervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    let last: SandboxState;
    while (Date.now() < deadline) {
      last = await this.refresh();
      if (last.state === 'running') return last;
      if (last.state.startsWith('failed') || last.state === 'lost' || last.state === 'deleted') {
        throw new AegentCloudError(0, last, `sandbox ${this.id} entered terminal state: ${last.state}`);
      }
      await sleep(intervalMs);
    }
    throw new AegentCloudError(0, last!, `timeout waiting for running (last: ${last!.state})`);
  }

  async delete(): Promise<void> { await this.client.sandboxes.delete(this.id); }

  async pause():    Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/pause`, {}); }
  async resume():   Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/resume`, {}); }
  async fork():     Promise<ForkResult> { return this.client.request('POST', `/v1/sandboxes/${this.id}/fork`, {}); }
  async snapshot(opts?: { name?: string }): Promise<SnapshotResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/snapshot`, opts ?? {});
  }
  async archive():  Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/archive`, {}); }
  async backup():   Promise<{ id: string; backup_state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/backup`, {});
  }

  // ── exec / run-code ──
  async exec(cmd: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const r = await this.client.request<{ result: ExecResult; error?: string }>(
      'POST', `/v1/sandboxes/${this.id}/exec`,
      { cmd, timeout_ms: opts?.timeoutMs ?? 30_000 },
      { timeoutMs: (opts?.timeoutMs ?? 30_000) + 5_000 },
    );
    if (r.error) throw new AegentCloudError(0, r, r.error);
    return r.result;
  }
  /** Wrap a shell script — sugar for exec(['sh','-c', script]). */
  async sh(script: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }
  /** POST /v1/sandboxes/:id/run-code — Daytona-style code runner. */
  async runCode(code: string, opts?: { lang?: ExecLang; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exit_code: number }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/run-code`,
      { code, lang: opts?.lang ?? 'python', timeout_ms: opts?.timeoutMs ?? 30_000 });
  }

  // ── networking ──
  async expose(port: number): Promise<ExposeResult> {
    return this.client.request<ExposeResult>('POST', `/v1/sandboxes/${this.id}/expose`, { port });
  }
  async unexpose(port: number): Promise<void> {
    await this.client.request('DELETE', `/v1/sandboxes/${this.id}/expose`, undefined, { query: { port } });
  }

  // ── files (vsock — small reads/writes anywhere in the guest FS) ──
  readonly files = {
    read:  async (path: string): Promise<Uint8Array> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined, { query: { path }, rawResponse: true });
      if (!res.ok) throw new AegentCloudError(res.status, await res.text(), `read ${path}: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    write: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob): Promise<void> => {
      await this.client.request('PUT', `/v1/sandboxes/${this.id}/files`, undefined, { query: { path }, rawBody: body });
    },
    delete: async (path: string): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/files`, undefined, { query: { path } });
    },
    list:  async (path: string): Promise<Array<{ name: string; type: string; size: number }>> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/files/list`, undefined, { query: { path } }),
    stat:  async (path: string): Promise<{ size: number; mode: string; mtime_ms: number }> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/files/mkdir`, undefined, { query: { path } });
    },
  };

  // ── share (virtio-fs — bulk file transfer; works while sandbox is paused) ──
  readonly share = {
    info:  async (): Promise<ShareInfo> => this.client.request('GET', `/v1/sandboxes/${this.id}/share/info`),
    list:  async (path = ''): Promise<ShareListResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/list`, undefined, { query: { path } }),
    stat:  async (path: string): Promise<ShareStatResult> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/share/stat`, undefined, { query: { path } }),
    get:   async (path: string, opts?: { timeoutMs?: number }): Promise<Uint8Array> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/share/get`, undefined,
        { query: { path }, rawResponse: true, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 });
      if (!res.ok) throw new AegentCloudError(res.status, await res.text(), `share get ${path}: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    put:   async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number }): Promise<SharePutResult> =>
      this.client.request<SharePutResult>('POST', `/v1/sandboxes/${this.id}/share/put`, undefined,
        { query: { path }, rawBody: body, timeoutMs: opts?.timeoutMs ?? 5 * 60_000 }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/share/mkdir`, undefined, { query: { path } });
    },
    delete: async (path: string, opts?: { recursive?: boolean }): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/share/delete`, undefined,
        { query: { path, recursive: opts?.recursive ? '1' : undefined } });
    },
  };
}

// ───────────────────────── helpers ─────────────────────────

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function safeParse(s: string) { try { return JSON.parse(s); } catch { return undefined; } }

// Declarative image / template builder (E2B Template / Daytona Image parity).
export { Template } from './template';
export type { BuildStep, BuildOpts, BuildResult } from './template';
