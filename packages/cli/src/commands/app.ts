import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';
import { openUrl } from '../browser';
import { CliError } from '../context';

const st = (s: string) => s === 'running' || s === 'live' ? paint.green(s) : /fail/.test(s) ? paint.red(s) : paint.yellow(s);
const COLS: Column[] = [
  { key: 'slug' },
  { key: 'state', get: (r) => st(String(r.state ?? '-')) },
  { key: 'url', get: (r) => (r.url ? String(r.url).replace(/^https?:\/\//, '') : '-') },
  { key: 'id' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List apps.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/apps'), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}`), ctx.output)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create an app from a container image. (Git-source apps: `pt api POST /v1/apps`.)' },
  args: {
    ...GLOBAL_ARGS,
    slug: { type: 'positional', required: true, description: 'DNS label (lowercase, hyphens)' },
    image: { type: 'string', required: true, description: 'Container image, e.g. nginx:1.27' },
    port: { type: 'string', required: true, description: 'Container port to expose' },
    'health-path': { type: 'string', description: 'Health check path (default /)' },
    env: { type: 'string', description: 'Runtime env "K=V,K2=V2"' },
    cpu: { type: 'string' }, ram: { type: 'string', description: 'RAM in MB' }, region: { type: 'string' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {
      slug: args.slug,
      source: { kind: 'image', image: args.image },
      port: Number(args.port),
    };
    if (args['health-path']) body.health_path = args['health-path'];
    if (args.cpu) body.cpu = Number(args.cpu);
    if (args.ram) body.ram_mb = Number(args.ram);
    if (args.region) body.region = args.region;
    if (args.env) {
      const env: Record<string, { value: string }> = {};
      for (const kv of String(args.env).split(',')) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = { value: kv.slice(i + 1) }; }
      body.runtime_env = env;
    }
    const r = await ctx.client.post('/v1/apps', body);
    note(ctx, paint.green('✓') + ` created ${r.slug || args.slug} → ${r.id || ''}`);
    render(r, ctx.output);
  }),
});
const deploy = defineCommand({
  meta: { name: 'deploy', description: 'Trigger a new deployment.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.post(`/v1/apps/${args.id}/deploy`, {}); note(ctx, paint.green('✓') + ` deploy queued for ${args.id}`); }),
});
const deployments = defineCommand({
  meta: { name: 'deployments', description: 'List an app\'s deployments (release history).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/apps/${args.id}/deployments`), ctx.output, [
    { key: 'seq', header: 'release' }, { key: 'status', get: (d) => st(String(d.status ?? '-')) },
    { key: 'createdAt', header: 'created', get: (d) => (d.createdAt || d.created_at || '').slice(0, 19).replace('T', ' ') }, { key: 'id' },
  ])),
});
const rollback = defineCommand({
  meta: { name: 'rollback', description: 'Roll back to a previous release (default: the last one).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, release: { type: 'string', description: 'Release number (seq) to roll back to' } },
  run: handler(async (ctx, args) => {
    const body = args.release ? { to_release: Number(args.release) } : {};
    await ctx.client.post(`/v1/apps/${args.id}/rollback`, body);
    note(ctx, paint.green('✓') + ` rolled back ${args.id}${args.release ? ` → release ${args.release}` : ''}`);
  }),
});
const logs = defineCommand({
  meta: { name: 'logs', description: 'Show recent app logs.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.get(`/v1/apps/${args.id}/logs`);
    process.stdout.write((typeof r === 'string' ? r : (r?.logs ?? JSON.stringify(r, null, 2))) + '\n');
  }),
});
const open = defineCommand({
  meta: { name: 'open', description: 'Open the app\'s URL in the browser.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const app = await ctx.client.get(`/v1/apps/${args.id}`);
    if (!app.url) throw new CliError('app has no URL yet', 'deploy it first, or check `pt app get`');
    note(ctx, paint.dim('opening ') + app.url);
    openUrl(app.url);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete an app.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/apps/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

function lifecycle(name: string, verb: string, done: string) {
  return defineCommand({
    meta: { name, description: `${name[0].toUpperCase() + name.slice(1)} an app.` },
    args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
    run: handler(async (ctx, args) => { await ctx.client.post(`/v1/apps/${args.id}/${verb}`, {}); note(ctx, paint.green('✓') + ` ${done} ${args.id}`); }),
  });
}

export const appCommand = defineCommand({
  meta: { name: 'app', description: 'Manage on-demand apps.' },
  subCommands: {
    list, ls: list, get, create, deploy, deployments, rollback, logs, open,
    start: lifecycle('start', 'start', 'started'), stop: lifecycle('stop', 'stop', 'stopped'), restart: lifecycle('restart', 'restart', 'restarted'),
    rm, delete: rm,
  },
});
