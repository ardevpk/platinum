// NOTE (2026-07-15): the virtio-fs SHARE (`sbx.share`) is DISABLED — removed from
// the SDK, the API doesn't register /share/*, and the platform no longer attaches
// /mnt/pt-share. This example is kept for when it's re-enabled; only the `files.*`
// half runs today. Use `sbx.files.*` for file I/O.
//
// Two file channels, two jobs:
//   files.*  — vsock RPC, any path in the guest FS, small payloads (≤ 16 MiB per write)
//   share.*  — virtio-fs mount (/mnt/pt-share in the guest), bulk data, works while paused
//
//   PT_API_URL=… PT_TOKEN=… bun examples/02-files-vs-share.ts

import { Platinum } from '../src/index';

const dn = new Platinum({ token: process.env.PT_TOKEN!, url: process.env.PT_API_URL });
const sbx = await dn.sandboxes.create({ template: 'pt-base' }, { waitForRunning: true });
console.log('created', sbx.id);

try {
  // files: small config anywhere in the FS
  await sbx.files.write('/etc/motd', 'built by example 02\n');
  const motd = await sbx.files.read('/etc/motd');
  console.log('files.read /etc/motd →', new TextDecoder().decode(motd).trim());
  console.log('files.list /etc →', (await sbx.files.list('/etc')).length, 'entries');

  // share: bulk payloads. 4 MiB here; share handles hundreds of MiB, while
  // files.write must stay ≤ 16 MiB per call (larger currently truncates+fails).
  const blob = new Uint8Array(4 * 1024 * 1024).fill(65);
  const put = await sbx.share.put('inputs/blob.bin', blob);
  console.log(`share.put → ${put.bytes} bytes at ${put.path}`);

  // The guest sees it under the mount point immediately:
  const guest = await sbx.sh('wc -c < /mnt/pt-share/inputs/blob.bin');
  console.log('guest sees bytes:', guest.stdout.trim());

  const back = await sbx.share.get('inputs/blob.bin');
  console.log('share.get round-trip OK:', back.byteLength === blob.byteLength);
} finally {
  await sbx.delete();
  console.log('deleted');
}
