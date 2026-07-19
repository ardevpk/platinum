import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';

// GET /v1/volumes returns raw Drizzle rows (camelCase sizeGb/attachedTo); POST
// returns snake_case (size_gb) — read both. Volumes have NO name column.
const COLS: Column[] = [
  { key: 'id' },
  { key: 'size_gb', header: 'size(gb)', get: (r) => r.size_gb ?? r.sizeGb ?? '-' },
  { key: 'state', get: (r) => r.state || '-' },
  { key: 'attached', get: (r) => r.attachedTo ?? r.attached_to ?? '-' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List volumes.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/volumes'), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}`), ctx.output)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a volume (host-local; pin to a sandbox or host).' },
  args: {
    ...GLOBAL_ARGS,
    size: { type: 'string', required: true, description: 'Size in GB (1-500)' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    sandbox: { type: 'string', description: "Pin to this sandbox's host (hot-attaches if it's running)" },
    host: { type: 'string', description: 'Pin to this host id instead' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { size_gb: Number(args.size) };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args.host) body.host_id = args.host;
    render(await ctx.client.post('/v1/volumes', body), ctx.output);
  }),
});
const attach = defineCommand({
  meta: { name: 'attach', description: 'Attach a volume to a running sandbox on the same host.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    sandbox: { type: 'string', required: true, description: 'Sandbox id to attach to' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { sandbox_id: args.sandbox };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    render(await ctx.client.post(`/v1/volumes/${args.id}/attach`, body), ctx.output);
  }),
});
const detach = defineCommand({
  meta: { name: 'detach', description: 'Detach a volume from its sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { render(await ctx.client.post(`/v1/volumes/${args.id}/detach`, {}), ctx.output); }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/volumes/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes.' },
  subCommands: { list, ls: list, get, create, attach, detach, rm, delete: rm },
});
