// @daytonah/sdk — typed TypeScript client.
// Usage:
//   import { DaytoNah } from '@daytonah/sdk';
//   const dn = new DaytoNah({ token: 'dnah_live_...' });
//   const sbx = await dn.sandboxes.create({ template: 'dnah-base' });
//   const r = await sbx.exec(['uname','-a']);
//   const { url } = await sbx.expose(8000);
//   await sbx.delete();

export interface DaytoNahOptions {
  apiUrl?: string;       // default: process.env.DNAH_API_URL ?? 'http://127.0.0.1:3000'
  token: string;         // API key OR admin token
  fetch?: typeof fetch;  // override (for tests)
  timeoutMs?: number;
}

export interface SandboxSpec {
  template: string;
  cpu?: number;          // default 1
  ram_mb?: number;       // default 512
  disk_gb?: number;      // default 2
  metadata?: Record<string, unknown>;
}

export interface SandboxState {
  id: string;
  orgId: string;
  templateId: string;
  hostId: string | null;
  state: 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping'
       | 'stopped' | 'resuming' | 'archived'
       | 'failed-provision' | 'failed-start' | 'lost' | 'deleted';
  cpu: number;
  ramMb: number;
  diskGb: number;
  vsockCid: number | null;
  internalIp: string | null;
  exposedPorts: number[];
  metadata: Record<string, unknown>;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  deletedAt: string | null;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  error?: string;
}

export interface ExposeResult {
  url: string;
  port: number;
  sandbox_id: string;
}

class DaytoNahError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, message: string) {
    super(message);
    this.name = 'DaytoNahError';
  }
}
export { DaytoNahError };

export class DaytoNah {
  readonly apiUrl: string;
  readonly token: string;
  private readonly _fetch: typeof fetch;
  readonly timeoutMs: number;

  constructor(opts: DaytoNahOptions) {
    this.apiUrl = (opts.apiUrl ?? (typeof process !== 'undefined' ? process.env?.DNAH_API_URL : '') ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
    this.token = opts.token;
    this._fetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  // ──────────── low-level request ────────────
  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this._fetch(this.apiUrl + path, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
      const text = await res.text();
      const parsed = text ? safeParse(text) : null;
      if (!res.ok) {
        throw new DaytoNahError(res.status, parsed ?? text, `${method} ${path} → ${res.status}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  // ──────────── high-level: sandboxes ────────────
  readonly sandboxes = {
    create: async (spec: SandboxSpec): Promise<Sandbox> => {
      const created = await this.request<{ id: string; state: string; host_id: string }>('POST', '/v1/sandboxes', spec);
      // Don't auto-wait; return a Sandbox handle. Caller can call .waitRunning() if needed.
      return new Sandbox(this, created.id);
    },
    get: async (id: string): Promise<SandboxState> => this.request<SandboxState>('GET', `/v1/sandboxes/${id}`),
    delete: async (id: string): Promise<void> => { await this.request('DELETE', `/v1/sandboxes/${id}`); },
  };

  readonly templates = {
    list: async (): Promise<Array<{ id: string; name: string; version: string; state: string }>> =>
      this.request('GET', '/v1/templates'),
  };

  readonly health = {
    check: async (): Promise<{ status: string; ts: string }> =>
      this.request('GET', '/health'),
  };
}

// Sandbox handle — methods all hit the API; state cached only when explicitly fetched.
export class Sandbox {
  constructor(public readonly client: DaytoNah, public readonly id: string) {}

  async refresh(): Promise<SandboxState> {
    return await this.client.sandboxes.get(this.id);
  }

  async waitRunning(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const intervalMs = opts?.intervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    let last: SandboxState;
    while (Date.now() < deadline) {
      last = await this.refresh();
      if (last.state === 'running') return last;
      if (last.state.startsWith('failed') || last.state === 'lost' || last.state === 'deleted') {
        throw new DaytoNahError(0, last, `sandbox ${this.id} entered terminal state: ${last.state}`);
      }
      await sleep(intervalMs);
    }
    throw new DaytoNahError(0, last!, `timeout waiting for running (last: ${last!.state})`);
  }

  async exec(cmd: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const r = await this.client.request<{ result: ExecResult; error?: string }>(
      'POST', `/v1/sandboxes/${this.id}/exec`,
      { cmd, timeout_ms: opts?.timeoutMs ?? 30_000 },
    );
    if (r.error) throw new DaytoNahError(0, r, r.error);
    return r.result;
  }

  async sh(script: string, opts?: { timeoutMs?: number }): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }

  async expose(port: number): Promise<ExposeResult> {
    return this.client.request<ExposeResult>('POST', `/v1/sandboxes/${this.id}/expose`, { port });
  }

  async delete(): Promise<void> {
    await this.client.sandboxes.delete(this.id);
  }
}

// helpers
function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function safeParse(s: string) { try { return JSON.parse(s); } catch { return undefined; } }

// Declarative image / template builder (E2B Template / Daytona Image parity).
export { Template } from './template';
export type { BuildStep, BuildOpts, BuildResult } from './template';
