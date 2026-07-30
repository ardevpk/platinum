// OpenAPI body/response/query overlay for the client-facing endpoints.
//
// generate.ts derives every path/method/param/auth from the live Hono route
// table but emits no request/response bodies. This registry supplies those,
// keyed "METHOD path" (OpenAPI-style, e.g. "POST /v1/sandboxes/{id}/exec") —
// the SAME key space and graceful-degradation contract as the SUMMARIES map:
// an entry whose route disappears is simply unused, never wrong.
//
// Request/response schemas are hand-authored JSON Schema. They intentionally do
// NOT import the runtime zod validators from api/sandboxes: that module pulls in
// the DB + guest-agent stack, which would make this registry (and the DB-free
// emit-openapi script + the boot generator) drag in the whole server. The create
// body is curated to one canonical key per option (the runtime still accepts the
// dual-key E2B aliases ram_mb/ramMb, env/envVars). Responses have no zod to reuse
// anyway — handlers return untyped c.json(); verify/spec-contract.sh guards them.
// A future refinement could source request bodies from a zod-only schema module.

type JSON = Record<string, unknown>;
const ref = (name: string): JSON => ({ $ref: `#/components/schemas/${name}` });

// Inline image spec (mirror of ImageSpecZ input).
const ImageSpec: JSON = {
  type: 'object',
  properties: {
    base_image: { type: 'string' },
    steps: { type: 'array', items: { type: 'object', additionalProperties: true } },
    entrypoint: { type: 'string' },
    ready_cmd: { type: 'string' },
    default_cpu: { type: 'integer' },
    default_ram_mb: { type: 'integer' },
    default_disk_gb: { type: 'integer' },
    size_mb: { type: 'integer' },
  },
  required: ['base_image'],
};

// ── shared component schemas (referenced by $ref) ──
export const COMPONENTS: Record<string, JSON> = {
  ExposedPort: {
    type: 'object',
    properties: {
      port: { type: 'integer' }, url: { type: 'string' },
      token: { type: 'string' }, public: { type: 'boolean' },
    },
    required: ['port', 'url', 'public'],
  },
  ExecResult: {
    type: 'object',
    properties: {
      stdout: { type: 'string' }, stderr: { type: 'string' },
      exit_code: { type: 'integer' }, error: { type: 'string' },
    },
    required: ['stdout', 'stderr', 'exit_code'],
  },
  FsEntry: {
    type: 'object',
    properties: {
      name: { type: 'string' }, size: { type: 'integer' },
      mode: { type: 'integer' }, is_dir: { type: 'boolean' },
    },
    required: ['name', 'size', 'mode', 'is_dir'],
  },
  SandboxState: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      orgId: { type: 'string' },
      templateId: { type: 'string' },
      hostId: { type: ['string', 'null'] },
      state: {
        type: 'string',
        enum: ['pending', 'provisioning', 'starting', 'running', 'stopping',
               'stopped', 'resuming', 'archived', 'failed-provision',
               'failed-start', 'lost', 'deleted'],
      },
      type: { type: 'string', enum: ['persistent', 'ephemeral'] },
      region: { type: ['string', 'null'] },
      datacenter: { type: ['string', 'null'] },
      agent_ready: { type: ['boolean', 'null'] },
      runtime_ready: { type: ['boolean', 'null'], description: "In-VM runtime's OWN readiness, distinct from agent_ready (the agent HTTP surface being up). true=runtime ready, false=running but runtime NOT ready (see runtime_reason), null=unknown (not running, stale, or image has no runtime health endpoint)." },
      runtime_reason: { type: ['string', 'null'], description: 'Machine-readable reason the runtime is not ready (e.g. "initial_opencode_session_failed"). Set only when runtime_ready is false.' },
      cpu: { type: 'integer' },
      ramMb: { type: 'integer' },
      diskGb: { type: 'integer' },
      vsockCid: { type: ['integer', 'null'] },
      internalIp: { type: ['string', 'null'] },
      exposedPorts: { type: 'array', items: { type: 'integer' } },
      metadata: { type: 'object', additionalProperties: true },
      errorMessage: { type: ['string', 'null'] },
      createdAt: { type: 'string' },
      startedAt: { type: ['string', 'null'] },
      stoppedAt: { type: ['string', 'null'] },
      deletedAt: { type: ['string', 'null'] },
    },
    required: ['id', 'name', 'state', 'cpu', 'ramMb', 'diskGb', 'createdAt'],
  },
  SandboxCreated: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      state: { type: 'string' },
      host_id: { type: 'string' },
      via: { type: 'string' },
      warm: { type: 'boolean' },
      exposed: { type: 'array', items: ref('ExposedPort') },
    },
    required: ['id', 'state'],
  },
  ExecResponse: {
    type: 'object',
    properties: { result: ref('ExecResult'), error: { type: 'string' } },
    required: ['result'],
  },
  Region: {
    type: 'object',
    properties: {
      region: { type: 'string' }, label: { type: 'string' },
      gpuAvailable: { type: 'boolean' },
    },
    required: ['region'],
  },
  TemplateInfo: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' },
      version: { type: 'string' }, state: { type: 'string' },
    },
    required: ['id', 'name', 'state'],
  },
  Identity: {
    type: 'object',
    properties: {
      orgId: { type: 'string' },
      role: { type: 'string', enum: ['admin', 'org'] },
      userId: { type: 'string' },
      orgRole: { type: 'string', enum: ['owner', 'admin', 'member'] },
    },
    required: ['orgId', 'role'],
  },
  Health: {
    type: 'object',
    properties: { status: { type: 'string' }, ts: { type: 'string' } },
    required: ['status', 'ts'],
  },
  // Org secrets. NOTE what is absent and must stay absent: there is no `value`
  // field on any response schema here, and no `placeholder` on Binding. The
  // value is never returned by any endpoint, to any caller, at any privilege —
  // and this spec is what SDK codegen reads, so a field added here would mint a
  // client that expects one.
  Secret: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string', description: 'Org-unique, lowercase: ^[a-z][a-z0-9_-]{0,63}$' },
      description: { type: ['string', 'null'] },
      current_gen: { type: 'integer', description: 'Version counter. Bumped by a rotation AND by any allow/headers/on_echo edit.' },
      allow: {
        type: 'array', items: { type: 'string' }, maxItems: 32,
        description: 'EXACT destination hostnames. Wildcards (*.example.com) are rejected.',
      },
      headers: {
        type: 'array', items: { type: 'string' }, maxItems: 16,
        description: 'Request header names the proxy may write the value into. Framing headers are rejected.',
      },
      on_echo: { type: 'string', enum: ['block', 'redact'] },
      created_at: { type: 'string' },
      created_by: { type: ['string', 'null'] },
      last_used_at: { type: ['string', 'null'] },
    },
    required: ['id', 'name', 'current_gen', 'allow', 'headers', 'on_echo', 'created_at'],
  },
  SecretBinding: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      sandbox_id: { type: 'string' },
      secret_id: { type: 'string' },
      env_name: { type: 'string', description: 'Identity key for the binding: ^[A-Z_][A-Z0-9_]{0,63}$. NOT exported into the guest environment.' },
      created_at: { type: 'string' },
      revoked_at: { type: ['string', 'null'] },
    },
    required: ['id', 'sandbox_id', 'secret_id', 'env_name', 'created_at'],
  },
};

// Curated create request — one canonical key per option (no dual aliases). The
// runtime CreateBody still accepts ram_mb+ramMb+env+envVars for compatibility.
const CreateRequest: JSON = {
  type: 'object',
  properties: {
    template: { type: 'string', description: 'Pre-built template name or id. Mutually exclusive with image.' },
    image: ImageSpec,
    name: { type: 'string' },
    type: { type: 'string', enum: ['persistent', 'ephemeral'] },
    region: { type: 'string' },
    cpu: { type: 'integer', minimum: 1, maximum: 16 },
    ram_mb: { type: 'integer', minimum: 128, maximum: 32768 },
    disk_gb: { type: 'integer', minimum: 1, maximum: 100 },
    gpus: { type: 'integer', minimum: 0, maximum: 8 },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    volume_ids: { type: 'array', items: { type: 'string' } },
    ssh_keys: { type: 'array', items: { type: 'string' } },
    language: { type: 'string', enum: ['python', 'bash', 'node', 'sh'] },
    auto_stop_minutes: { type: 'integer', minimum: 0 },
    auto_archive_days: { type: 'integer', minimum: 0 },
    auto_delete_days: { type: 'integer', minimum: 0 },
    metadata: { type: 'object', additionalProperties: true },
    expose: {
      type: 'array', maxItems: 8,
      items: {
        type: 'object',
        properties: {
          port: { type: 'integer', minimum: 1, maximum: 65535 },
          public: { type: 'boolean' },
          ttl_seconds: { type: 'integer' },
        },
        required: ['port'],
      },
    },
  },
};

// ── request bodies (application/json), keyed "METHOD path" ──
export const REQUEST_BODIES: Record<string, JSON> = {
  'POST /v1/sandboxes': CreateRequest,
  'POST /v1/sandboxes/{id}/exec': {
    type: 'object',
    properties: {
      cmd: {
        description: 'Command as argv array, or a string run via sh -c.',
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 300000 },
    },
    required: ['cmd'],
  },
  'PATCH /v1/sandboxes/{id}': {
    type: 'object',
    properties: { name: { type: ['string', 'null'], description: 'Display label; null/blank clears it.' } },
  },
  'POST /v1/sandboxes/{id}/run-code': {
    type: 'object',
    properties: {
      code: { type: 'string' },
      lang: { type: 'string', enum: ['python', 'bash', 'node', 'sh'] },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 300000 },
    },
    required: ['code'],
  },
  'POST /v1/sandboxes/{id}/expose': {
    type: 'object',
    properties: { port: { type: 'integer', minimum: 1, maximum: 65535 } },
    required: ['port'],
  },
  'POST /v1/secrets': {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string', maxLength: 500 },
      value: {
        type: 'string', maxLength: 4096,
        description: 'The credential. Write-only: no endpoint ever returns it. Printable ASCII, space or tab only (it is written verbatim into a request header).',
      },
      allow: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32, description: 'Exact hostnames. No wildcards.' },
      headers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16 },
      on_echo: { type: 'string', enum: ['block', 'redact'], default: 'block' },
    },
    required: ['name', 'value', 'allow', 'headers'],
  },
  'PATCH /v1/secrets/{id}': {
    type: 'object',
    description:
      'name/description are metadata. Editing allow/headers/on_echo requires the `secrets:use` scope IN ADDITION to `secrets:write` ' +
      '(widening the allowlist to a destination you control discloses the value) and transparently mints a new version.',
    properties: {
      name: { type: 'string' },
      description: { type: ['string', 'null'] },
      allow: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 },
      headers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16 },
      on_echo: { type: 'string', enum: ['block', 'redact'] },
    },
  },
  'POST /v1/secrets/{id}/versions': {
    type: 'object',
    description: 'Rotate: a new value at gen+1. Routing and bindings are untouched.',
    properties: { value: { type: 'string', maxLength: 4096 } },
    required: ['value'],
  },
  // Naming the secret is a real one-of, expressed as a two-variant body rather
  // than left to prose: `secret_id` (the id) or `secret` (the name). Written as
  // two WHOLE variants so codegen emits a usable union — sibling `properties` +
  // a bare `anyOf: [{required:[…]}]` degrades to `unknown` in the generated TS.
  //
  // `anyOf`, not `oneOf`: the handler resolves `secret_id ?? secret`, so a body
  // carrying both is accepted (the id wins) and `oneOf` — exactly one variant —
  // would reject a request the server honours. What is actually required is that
  // AT LEAST one of the two is present.
  'POST /v1/secrets/bindings': (() => {
    const base = (secretKey: 'secret_id' | 'secret'): JSON => ({
      type: 'object',
      properties: {
        sandbox_id: { type: 'string' },
        env_name: { type: 'string', description: 'Uppercase identity for this binding: ^[A-Z_][A-Z0-9_]{0,63}$.' },
        [secretKey]: secretKey === 'secret_id'
          ? { type: 'string', description: 'Secret id (sec_…). Wins if `secret` is sent too.' }
          : { type: 'string', description: 'Secret NAME — the alternative to `secret_id`.' },
      },
      required: ['sandbox_id', 'env_name', secretKey],
    });
    return {
      description: 'Authorize one sandbox to spend one secret. Requires the `secrets:use` scope. '
        + 'Name the secret with EITHER `secret_id` (its id) OR `secret` (its name); at least one is required.',
      anyOf: [base('secret_id'), base('secret')],
    };
  })(),
};

// ── responses: "METHOD path" -> { status -> schema } ──
export const RESPONSES: Record<string, Record<string, JSON>> = {
  'POST /v1/sandboxes': { '201': ref('SandboxCreated') },
  'GET /v1/sandboxes/{id}': { '200': ref('SandboxState') },
  'GET /v1/sandboxes': {
    '200': {
      type: 'object',
      properties: {
        rows: { type: 'array', items: ref('SandboxState') },
        total: { type: 'integer' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        has_more: { type: 'boolean' },
      },
      required: ['rows', 'total'],
    },
  },
  'POST /v1/sandboxes/{id}/exec': { '200': ref('ExecResponse') },
  'POST /v1/sandboxes/{id}/run-code': { '200': ref('ExecResult') },
  'POST /v1/sandboxes/{id}/expose': { '200': ref('ExposedPort') },
  'DELETE /v1/sandboxes/{id}': {
    '200': {
      type: 'object',
      properties: { id: { type: 'string' }, state: { type: 'string' } },
      required: ['id', 'state'],
    },
  },
  'POST /v1/sandboxes/{id}/resume': {
    '200': {
      type: 'object',
      properties: {
        id: { type: 'string' }, state: { type: 'string' },
        host_id: { type: ['string', 'null'] },
      },
      required: ['id', 'state'],
    },
  },
  'GET /v1/sandboxes/{id}/files/find': {
    '200': {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        matches: { type: 'array', items: { type: 'string' } },
        error: { type: 'string' },
      },
      required: ['ok', 'matches'],
    },
  },
  'GET /v1/sandboxes/{id}/files/grep': {
    '200': {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        lines: { type: 'array', items: { type: 'string' } },
        error: { type: 'string' },
      },
      required: ['ok', 'lines'],
    },
  },
  'GET /v1/sandboxes/{id}/files/list': {
    '200': {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        entries: { type: 'array', items: ref('FsEntry') },
        error: { type: 'string' },
      },
      required: ['ok'],
    },
  },
  'POST /v1/secrets': { '201': ref('Secret') },
  'GET /v1/secrets': {
    '200': {
      type: 'object',
      properties: {
        items: { type: 'array', items: ref('Secret') },
        total: { type: 'integer', description: 'Live secrets in the whole org, NOT the page — it does not count down as you page.' },
        cursor: { type: ['string', 'null'], description: 'Pass as ?cursor= for the next page. null on the last page.' },
      },
      required: ['items', 'total', 'cursor'],
    },
  },
  'GET /v1/secrets/{id}': {
    '200': {
      allOf: [ref('Secret'), { type: 'object', properties: { bindings: { type: 'array', items: ref('SecretBinding') } } }],
    },
  },
  'PATCH /v1/secrets/{id}': { '200': ref('Secret') },
  'POST /v1/secrets/{id}/versions': { '200': ref('Secret') },
  'DELETE /v1/secrets/{id}': {
    '200': {
      type: 'object',
      properties: {
        id: { type: 'string' }, name: { type: 'string' },
        deleted: { type: 'boolean' },
        value_erased: { type: 'boolean', description: 'Always true: delete overwrites the stored ciphertext, it does not merely flag the row.' },
      },
      required: ['id', 'deleted', 'value_erased'],
    },
  },
  'POST /v1/secrets/bindings': { '201': ref('SecretBinding') },
  // The revoke ALWAYS succeeds when this returns 200; `warning` says the host
  // refused the re-pushed egress policy, which leaves the sandbox's requests to
  // the allowed hostname failing CLOSED (503) until it is re-applied. It is on
  // the response schema so generated clients keep it — a client that drops it
  // reports a broken datapath as a clean success.
  'DELETE /v1/secrets/bindings/{id}': {
    '200': {
      allOf: [
        ref('SecretBinding'),
        {
          type: 'object',
          properties: {
            warning: {
              type: 'string',
              description: 'Present ONLY when the binding was revoked but the host rejected the updated egress policy. '
                + 'Requests from that sandbox to the allowed hostname fail closed until the policy is re-applied '
                + '(POST /v1/sandboxes/{id}/network, or the next start).',
            },
          },
        },
      ],
    },
  },
  'GET /v1/templates': { '200': { type: 'array', items: ref('TemplateInfo') } },
  'GET /v1/regions': { '200': { type: 'array', items: ref('Region') } },
  'GET /v1/me': { '200': ref('Identity') },
  'GET /health': { '200': ref('Health') },
};

// ── query params: "METHOD path" -> [ parameter objects ] ──
const q = (name: string, type = 'string', required = false, extra: JSON = {}): JSON =>
  ({ name, in: 'query', required, schema: { type, ...extra } });

export const QUERY_PARAMS: Record<string, JSON[]> = {
  'POST /v1/sandboxes': [
    q('wait_for_state'), q('wait_timeout_ms', 'integer'),
  ],
  'GET /v1/sandboxes': [
    q('paginated'), q('limit', 'integer'), q('offset', 'integer'), q('state'),
  ],
  'GET /v1/sandboxes/{id}/files': [q('path', 'string', true), q('offset', 'integer'), q('limit', 'integer')],
  'PUT /v1/sandboxes/{id}/files': [q('path', 'string', true), q('mode')],
  'DELETE /v1/sandboxes/{id}/files': [q('path', 'string', true), q('recurse')],
  'GET /v1/sandboxes/{id}/files/stat': [q('path', 'string', true)],
  'GET /v1/sandboxes/{id}/files/list': [q('path')],
  'POST /v1/sandboxes/{id}/files/mkdir': [q('path', 'string', true), q('mode')],
  'GET /v1/sandboxes/{id}/files/find': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/sandboxes/{id}/files/grep': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/secrets': [q('limit', 'integer'), q('cursor')],
};
