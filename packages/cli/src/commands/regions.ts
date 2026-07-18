import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler } from '../util';
import { render, type Column } from '../output';

// GET /v1/regions → [{ region, label, gpuAvailable }] for every region with a
// placeable host right now. This is the canonical list of valid --region values.
const COLS: Column[] = [
  { key: 'region' },
  { key: 'label' },
  { key: 'gpu', get: (r) => (r.gpuAvailable ? 'yes' : '-') },
];

export const regionsCommand = defineCommand({
  meta: { name: 'regions', description: 'List regions you can place sandboxes in (valid --region values).' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/regions'), ctx.output, COLS)),
});
