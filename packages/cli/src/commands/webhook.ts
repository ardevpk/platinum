import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, type Column } from '../output';
import { CliError } from '../context';

const COLS: Column[] = [
  { key: 'id' },
  { key: 'url' },
  { key: 'events', get: (r) => (r.events || ['*']).join(',') },
  { key: 'status', get: (r) => (r.enabled === false ? paint.yellow('paused') : paint.green('active')) },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List webhooks.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/webhooks'), ctx.output, COLS)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Add a webhook endpoint (secret shown once).' },
  args: { ...GLOBAL_ARGS, url: { type: 'string', required: true, description: 'Endpoint URL (https)' }, events: { type: 'string', description: 'Comma-separated events (default *)' } },
  run: handler(async (ctx, args) => {
    const events = args.events ? String(args.events).split(',').map((s) => s.trim()) : ['*'];
    const r = await ctx.client.post('/v1/webhooks', { url: args.url, events });
    if (ctx.output !== 'table') return render(r, ctx.output);
    const secret = r.secret_returned_once ?? r.secret;
    note(ctx, paint.green('✓') + ` added ${r.url || args.url}`);
    if (secret) { process.stdout.write(secret + '\n'); note(ctx, paint.dim('  signing secret — shown once')); }
  }),
});
const test = defineCommand({
  meta: { name: 'test', description: 'Send a test event.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.post(`/v1/webhooks/${args.id}/test`, {}); note(ctx, paint.green('✓') + ' test event sent'); }),
});
const update = defineCommand({
  meta: { name: 'update', description: 'Pause/resume a webhook or change its url/events.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    enable: { type: 'boolean', description: 'Resume delivery' },
    disable: { type: 'boolean', description: 'Pause delivery (stops fan-out + retries)' },
    url: { type: 'string', description: 'New endpoint URL' },
    events: { type: 'string', description: 'New comma-separated events' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.enable) body.enabled = true;
    if (args.disable) body.enabled = false;
    if (args.url) body.url = args.url;
    if (args.events) body.events = String(args.events).split(',').map((s) => s.trim());
    if (Object.keys(body).length === 0) throw new CliError('nothing to update', 'pass --enable/--disable, --url, or --events');
    render(await ctx.client.patch(`/v1/webhooks/${args.id}`, body), ctx.output);
  }),
});
const deliveries = defineCommand({
  meta: { name: 'deliveries', description: 'List a webhook\'s delivery attempts (--status to filter).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, status: { type: 'string', description: 'Filter by status (failed, dead_letter, delivered, …)' } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/webhooks/${args.id}/deliveries`, args.status ? { status: args.status } : undefined), ctx.output, [
    { key: 'id' },
    { key: 'event', get: (r) => r.event || r.eventType || '-' },
    { key: 'status', get: (r) => (/fail|dead/.test(String(r.status)) ? paint.red(String(r.status)) : paint.green(String(r.status ?? '-'))) },
    { key: 'code', header: 'response', get: (r) => r.response_code ?? r.responseCode ?? '-' },
    { key: 'attempts', get: (r) => r.attempts ?? r.attempt ?? '-' },
  ])),
});
const retry = defineCommand({
  meta: { name: 'retry', description: 'Retry one failed or dead-letter delivery.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, delivery: { type: 'positional', required: true, description: 'Delivery id (whd_…)' } },
  run: handler(async (ctx, args) => {
    await ctx.client.post(`/v1/webhooks/${args.id}/deliveries/${args.delivery}/retry`, {});
    note(ctx, paint.green('✓') + ` retry queued for ${args.delivery}`);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a webhook.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => { await ctx.client.del(`/v1/webhooks/${args.id}`); note(ctx, paint.green('✓') + ` deleted ${args.id}`); }),
});

export const webhookCommand = defineCommand({
  meta: { name: 'webhook', description: 'Manage webhooks.' },
  subCommands: { list, ls: list, create, update, test, deliveries, retry, rm, delete: rm },
});
