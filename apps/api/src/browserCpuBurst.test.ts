// Burst browsers (config.ts browserCpuBurstFor, browsers/image.ts BURST_VCPUS): an org granted
// browserCpuBurst gets browsers charged as the default 2 vCPU, 2 GiB sandbox (placement, the warm
// pool, its own pool, billing, the limits it reads) that run 4 vCPU threads: their template's capture
// is taken by a 4 vCPU builder, and the restore names the threads to the host (cpuMax), which caps the
// VM at them and weighs it as its 2 (host-agent cpu_burst.go). Every other org is unchanged.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, browserCpuBurstAnywhere, browserCpuBurstFor, browserSizeFor, burstCpuMaxFor, ORG_OVERRIDE_PATCH_FIELDS, validateOrgOverrides,
} from './config';
import {
  ALL_BROWSER_TEMPLATE_PREFIXES, BROWSER_KINDS, BROWSER_TEMPLATE, BROWSER_TEMPLATE_PREFIXES, BURST_VCPUS, HEADFUL_TEMPLATE,
  HEADFUL_TEMPLATE_PREFIXES, browserSpec, captureVcpusOf, kindOfTemplate,
} from './browsers/image';
import { statefulCfgFor } from './seedBaker';
import { poolClass } from './browsers/warmPool';

afterEach(() => { __setConfigValueForTest('limits.org_overrides', undefined); });

describe('the grant', () => {
  test('off by default; on only for an org whose override is true; a 4 vCPU org keeps its 4', () => {
    __setConfigValueForTest('limits.org_overrides', {
      burst: { browserCpuBurst: true }, off: { browserCpuBurst: false }, big: { browserVcpu: 4 }, both: { browserVcpu: 4, browserCpuBurst: true },
    });
    expect(['burst', 'off', 'big', 'both', 'nobody'].map(browserCpuBurstFor)).toEqual([true, false, false, true, false]);
    expect(['burst', 'off', 'big', 'both', 'nobody'].map(browserSizeFor)).toEqual(['burst', 2, 4, 4, 2]);
    expect(browserCpuBurstAnywhere()).toBe(true);
    // An org that has both stored is a 4 vCPU org: no burst template is wanted for it.
    __setConfigValueForTest('limits.org_overrides', { both: { browserVcpu: 4, browserCpuBurst: true }, off: { browserCpuBurst: false } });
    expect(browserCpuBurstAnywhere()).toBe(false);
    __setConfigValueForTest('limits.org_overrides', undefined);
    expect([browserCpuBurstFor('x'), browserSizeFor('x'), browserCpuBurstAnywhere()]).toEqual([false, 2, false]);
  });

  test('the stored map types it as a boolean, and the admin PATCH may write it (orgOverridePatch.int.test.ts)', () => {
    expect(validateOrgOverrides({ o: { browserCpuBurst: true } })).toBeNull();
    for (const bad of ['true', 1, 4, null]) expect(validateOrgOverrides({ o: { browserCpuBurst: bad } })).toContain('browserCpuBurst');
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserCpuBurst')).toBe(true);
  });
});

describe('a burst browser\'s template', () => {
  test('charged as the default size, on its own template captured at 4 vCPUs', () => {
    expect(BURST_VCPUS).toBe(4);
    for (const kind of ['headless', 'headful'] as const) {
      const two = browserSpec(kind, 2), burst = browserSpec(kind, 'burst');
      // The sandbox a create asks for, and so everything that counts it: 2 vCPU, 2 GiB, the same disk.
      expect(burst.sandbox).toEqual(two.sandbox);
      expect(burst.template).not.toBe(two.template);
      expect(burst.template.startsWith(`burst4-${two.prefixes[0]}`)).toBe(true);
      // The same recipe at the same defaults: only the name (and so its capture) is its own.
      const { name: nb, ...restBurst } = burst.build as Record<string, unknown>;
      const { name: n2, ...rest2 } = two.build as Record<string, unknown>;
      expect([nb, n2]).toEqual([burst.template, two.template]);
      expect(restBurst).toEqual(rest2);
      expect(kindOfTemplate(burst.template)).toBe(kind);
      expect(ALL_BROWSER_TEMPLATE_PREFIXES.some((p) => burst.template.startsWith(p))).toBe(true);
      // Its capture's vCPUs, for a global template only.
      expect(captureVcpusOf(burst.template, null)).toBe(4);
      expect(captureVcpusOf(burst.template, 'org_tenant')).toBeNull();
      expect(captureVcpusOf(two.template, null)).toBeNull();
      expect(captureVcpusOf(browserSpec(kind, 4).template, null)).toBeNull();
    }
  });

  test('no default-size lookup takes a burst template, nor a burst lookup a default one', () => {
    for (const kind of ['headless', 'headful'] as const) {
      const burst = browserSpec(kind, 'burst').template;
      for (const p of [...BROWSER_TEMPLATE_PREFIXES, ...HEADFUL_TEMPLATE_PREFIXES]) expect([p, burst.startsWith(p)]).toEqual([p, false]);
      for (const p of browserSpec(kind, 'burst').prefixes) {
        expect([BROWSER_TEMPLATE, HEADFUL_TEMPLATE, browserSpec(kind, 4).template].some((n) => n.startsWith(p))).toBe(false);
      }
    }
  });

  test('the seed baker captures it at 4 vCPUs and keeps 2 as what a create asks and the restore gate matches', () => {
    const row = (name: string, orgId: string | null) => ({
      id: 'tpl_x', name, orgId, defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10, captureCondition: { cmd: 'true' },
    });
    const burst = statefulCfgFor(row(browserSpec('headless', 'burst').template, null));
    expect([burst.cpu, burst.ramMb, burst.vcpus]).toEqual([2, 2048, 4]);
    // Every other template: captured at its own size, no vcpus.
    for (const cfg of [statefulCfgFor(row(BROWSER_KINDS.headless.template, null)), statefulCfgFor(row(browserSpec('headful', 'burst').template, 'org_tenant'))]) {
      expect([cfg.cpu, cfg.vcpus]).toEqual([2, undefined]);
    }
    // The builder boots, is placed and is charged at the threads.
    const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
    const body = src.slice(src.indexOf('async function buildSnapshotTemplate('), src.indexOf('POST-COMMIT WAKE'));
    expect(body).toContain('const builderCpu = cfg.vcpus ?? cfg.cpu;');
    expect(body.match(/cpu: builderCpu/g)?.length).toBe(4);
    expect(body).not.toContain('cpu: cfg.cpu');
  });
});

describe('a burst org\'s browsers', () => {
  test('have their own warm-pool key: no pooled 2 vCPU browser serves them, nor the other way round', () => {
    const b = { kind: 'headless' as const, country: null };
    __setConfigValueForTest('limits.org_overrides', { o: { browserCpuBurst: true } });
    const burst = poolClass('o', b, 'tpl_1', 'us-east');
    __setConfigValueForTest('limits.org_overrides', { o: {} });
    expect(poolClass('o', b, 'tpl_1', 'us-east')).not.toBe(burst);
  });

  test('a restore names the capture\'s threads to the host only for the browsers service\'s create of a granted org', () => {
    __setConfigValueForTest('limits.org_overrides', { o: { browserCpuBurst: true }, big: { browserVcpu: 4, browserCpuBurst: true } });
    expect(burstCpuMaxFor('o', true, 4, 2)).toBe(4);
    // A plain sandbox create naming the burst template, the same org's: capped at its charge.
    expect(burstCpuMaxFor('o', false, 4, 2)).toBeUndefined();
    // Another org's browser, or the org's after the grant is taken back: the same.
    expect(burstCpuMaxFor('other', true, 4, 2)).toBeUndefined();
    // Every other template (no capture threads, or none above the charge).
    expect(burstCpuMaxFor('o', true, undefined, 2)).toBeUndefined();
    expect(burstCpuMaxFor('o', true, 4, 4)).toBeUndefined();
    __setConfigValueForTest('limits.org_overrides', {});
    expect(burstCpuMaxFor('o', true, 4, 2)).toBeUndefined();
    const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
    const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
    expect(at).toBeGreaterThan(0);
    const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
    expect(restorePayload).toContain('...(burstCpuMaxFor(auth.orgId, !!serviceMeta, cfg!.vcpus, body.cpu) ? { cpuMax: cfg!.vcpus } : {}),');
    // The cold create never sends it: a cold boot has exactly body.cpu vCPUs.
    const createPayload = src.slice(src.indexOf('[COLD_FALLBACK_KEY]', at), src.indexOf('createBootSnapshot:', at));
    expect(createPayload).not.toContain('cpuMax');
  });
});
