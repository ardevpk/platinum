// `pt open` — open the Platinum dashboard for the current profile's cluster.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { paint } from '../output';
import { openUrl, dashboardUrl } from '../browser';

export const openCommand = defineCommand({
  meta: { name: 'open', description: 'Open the Platinum dashboard in your browser.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const url = dashboardUrl(ctx.apiUrl);
    note(ctx, paint.dim('opening ') + url);
    openUrl(url);
  }, { auth: false }),
});
