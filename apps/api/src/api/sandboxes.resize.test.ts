// Fence for in-place resize (2026-06-03). Resize cold-boots a stopped sandbox
// at a new cpu/ram/disk from its PRESERVED overlay (Daytona: resize=restart).
// These are source guards on the invariants that, if broken, cause real harm:
//  - capacity MUST be reserved for the new size (else resize overcommits the host)
//  - resize MUST require a stopped sandbox (resume snapshot is frozen at old topology)
//  - disk MUST only grow (offline resize2fs can't shrink populated fs safely)
//  - host-agent startVM MUST skip the clone when rootfs==overlay (else it wipes
//    the user's disk by cp-ing the overlay onto itself)
//  - the sandbox.resize_boot op MUST exist (the cold-boot path)
// Behavior is verified e2e on prod (1c/512m/2g -> 2c/1024m/4g: guest nproc 1->2,
// MemTotal ~459->961MB, root 2->4GB, data preserved); these lock it in cheaply.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SBX = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const HOST_AGENT = readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/main.go'), 'utf8');

function resizeHandler(): string {
  const i = SBX.indexOf(".post('/:id/resize'");
  expect(i, '/resize endpoint must exist').toBeGreaterThan(-1);
  // slice to the next route definition
  const j = SBX.indexOf("\n  .", i + 10);
  return SBX.slice(i, j === -1 ? SBX.length : j);
}

test('/resize reserves capacity for the new size (no overcommit)', () => {
  expect(/reserveCapacity\(/.test(resizeHandler()), 'resize must reserveCapacity for the new size').toBe(true);
});

test('/resize requires a stopped sandbox', () => {
  const h = resizeHandler();
  expect(h.includes("sbx.state !== 'stopped'"), 'resize must reject non-stopped sandboxes').toBe(true);
  expect(h.includes('sandbox_not_stopped'), 'with the sandbox_not_stopped code').toBe(true);
});

test('/resize refuses to shrink disk', () => {
  const h = resizeHandler();
  expect(h.includes('newDisk < sbx.diskGb'), 'resize must reject disk shrink').toBe(true);
  expect(h.includes('disk_shrink_unsupported')).toBe(true);
});

test('/resize enqueues the cold-boot op, not a resume', () => {
  const h = resizeHandler();
  expect(h.includes('sandbox.resize_boot'), 'resize must enqueue sandbox.resize_boot').toBe(true);
  expect(h.includes("op: 'sandbox.start'"), 'resize must NOT use the resume op').toBe(false);
});

test('host-agent startVM skips the clone when rootfs IS the overlay (no data wipe)', () => {
  expect(/rootfsPath != overlayPath/.test(HOST_AGENT), 'startVM must guard the reflink clone with rootfsPath != overlayPath').toBe(true);
});

test('host-agent has the sandbox.resize_boot op', () => {
  expect(HOST_AGENT.includes('case "sandbox.resize_boot":'), 'host-agent must handle sandbox.resize_boot').toBe(true);
  // It must discard the stale stop-snap (old topology) before the cold boot.
  const i = HOST_AGENT.indexOf('case "sandbox.resize_boot":');
  const seg = HOST_AGENT.slice(i, i + 1600);
  expect(seg.includes('stop-snap'), 'resize_boot must discard the stale stop-snap').toBe(true);
});
