import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler } from '../util';
import { render } from '../output';

const account = defineCommand({
  meta: { name: 'account', description: 'Show the org billing account (plan, credits, status).' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/billing/account'), ctx.output)),
});
const usage = defineCommand({
  meta: { name: 'usage', description: 'Show current billing-period usage.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/billing/usage'), ctx.output)),
});
const ledger = defineCommand({
  meta: { name: 'ledger', description: 'List credit ledger entries (top-ups and charges).' },
  args: { ...GLOBAL_ARGS, limit: { type: 'string', description: 'Max rows' } },
  run: handler(async (ctx, args) => render(await ctx.client.get('/v1/billing/ledger', args.limit ? { limit: args.limit } : undefined), ctx.output)),
});

// Read limits with no flags; set them with --limit / --alert. Empty string
// clears a limit (sends null); omitting a flag leaves it unchanged.
const limits = defineCommand({
  meta: { name: 'limits', description: 'Show billing limits, or set them with --limit / --alert.' },
  args: {
    ...GLOBAL_ARGS,
    limit: { type: 'string', description: 'Monthly usage limit in USD (empty = clear)' },
    alert: { type: 'string', description: 'Usage alert threshold in USD (empty = clear)' },
  },
  run: handler(async (ctx, args) => {
    if (args.limit === undefined && args.alert === undefined) {
      return render(await ctx.client.get('/v1/billing/limits'), ctx.output);
    }
    const body: Record<string, number | null> = {};
    if (args.limit !== undefined) body.usage_limit_usd = args.limit === '' ? null : Number(args.limit);
    if (args.alert !== undefined) body.usage_alert_usd = args.alert === '' ? null : Number(args.alert);
    render(await ctx.client.put('/v1/billing/limits', body), ctx.output);
  }),
});

export const billingCommand = defineCommand({
  meta: { name: 'billing', description: 'View billing account, usage, ledger, and limits.' },
  subCommands: { account, usage, ledger, limits },
});
