// Unit tests for the OpenAPI auto-generator. Uses a SYNTHETIC Hono app + a
// controlled overlay, so it exercises the generator logic deterministically
// without importing server.ts (whose boot fires background workers). Runs in CI
// with no DB. Route COVERAGE against the real app is guaranteed by construction
// (the served /openapi.json walks the live app.routes).
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { generateOpenApi, routeCoverage, liveOps } from './generate';

function makeApp() {
  const sandboxes = new Hono()
    .get('/', (c) => c.text('list'))
    .post('/', (c) => c.text('create'))
    .get('/:id', (c) => c.text('get'))
    .post('/:id/exec', (c) => c.text('exec'))
    .get('/:id/logs/*', (c) => c.text('logs'));               // wildcard -> {path}
  const hosts = new Hono().post('/:id/heartbeat', (c) => c.text('hb'));
  return new Hono()
    .get('/health', (c) => c.text('ok'))
    .use('/v1/*', (_c, next) => next())                       // middleware (method ALL) — must be skipped
    .route('/v1/sandboxes', sandboxes)
    .route('/internal/hosts', hosts);
}

const OVERLAY = {
  openapi: '3.1.0',
  info: { title: 'Test API', version: '9.9.9' },
  servers: [{ url: 'https://api.platinum.dev' }],
  security: [{ bearerAuth: [] }],
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/v1/sandboxes': { get: { summary: 'Rich list', operationId: 'listRich', responses: { '200': { description: 'ok' } } } },
    '/v1/gone': { get: { summary: 'removed route', responses: {} } },   // STALE — no live route
  },
};

test('liveOps: real HTTP methods only, :param -> {param}, ALL/middleware skipped', () => {
  const set = new Set(liveOps(makeApp()).map((o) => `${o.method} ${o.path}`));
  expect(set.has('GET /health')).toBe(true);
  expect(set.has('POST /v1/sandboxes')).toBe(true);
  expect(set.has('GET /v1/sandboxes/{id}')).toBe(true);
  expect(set.has('POST /v1/sandboxes/{id}/exec')).toBe(true);
  expect(set.has('GET /v1/sandboxes/{id}/logs/{path}')).toBe(true);      // wildcard
  expect(set.has('POST /internal/hosts/{id}/heartbeat')).toBe(true);
  expect([...set].some((k) => k.startsWith('ALL'))).toBe(false);          // no middleware leaked
});

test('generateOpenApi: overlay merged per-op; undocumented routes get flagged skeletons; stale dropped', () => {
  const spec = generateOpenApi(makeApp(), OVERLAY) as any;
  // path params materialized
  expect(spec.paths['/v1/sandboxes/{id}'].get.parameters?.[0]).toMatchObject({ name: 'id', in: 'path', required: true });
  expect(spec.paths['/v1/sandboxes/{id}/logs/{path}'].get.parameters.map((p: any) => p.name)).toEqual(['id', 'path']);
  // overlay op used verbatim where the route is live
  expect(spec.paths['/v1/sandboxes'].get.operationId).toBe('listRich');
  // undocumented live route -> secured, tagged skeleton, flagged
  const sk = spec.paths['/v1/sandboxes/{id}/exec'].post;
  expect(sk['x-undocumented']).toBe(true);
  expect(sk.security).toEqual([{ bearerAuth: [] }]);
  expect(sk.tags).toEqual(['sandboxes']);
  // stale overlay op (no live route) must NOT appear
  expect(spec.paths['/v1/gone']).toBeUndefined();
  // top-level carried from overlay
  expect(spec.openapi).toBe('3.1.0');
  expect(spec.info.title).toBe('Test API');
  expect(spec.components.securitySchemes.bearerAuth).toBeTruthy();
});

test('routeCoverage: undocumented + STALE reported', () => {
  const cov = routeCoverage(makeApp(), OVERLAY);
  expect(cov.total).toBeGreaterThan(5);
  expect(cov.documented).toBe(1);                              // only /v1/sandboxes GET matched overlay
  expect(cov.undocumented).toContain('POST /v1/sandboxes/{id}/exec');
  expect(cov.stale).toEqual(['GET /v1/gone']);
});

test('unsecured public route (/health) skeleton carries no bearer security', () => {
  const spec = generateOpenApi(makeApp(), OVERLAY) as any;
  expect(spec.paths['/health'].get.security).toEqual([]);
  expect(spec.paths['/health'].get.tags).toEqual(['ops']);
});

test('Hono regex params are stripped + static/docs/well-known routes excluded', () => {
  const app = new Hono()
    .get('/health', (c) => c.text('ok'))
    .get('/v1/items/:id{[0-9]+}', (c) => c.text('item'))     // regex-constrained param
    .get('/install.sh', (c) => c.text('#!/bin/sh'))          // static asset
    .get('/docs/:slug{.+\\.md}', (c) => c.text('doc'))       // docs
    .get('/.well-known/thing.json', (c) => c.text('{}'));    // well-known
  const paths = Object.keys((generateOpenApi(app) as any).paths);
  expect(paths).toContain('/v1/items/{id}');                 // regex stripped to {id}
  expect(paths.some((p) => /\[0-9\]|\{id\[/.test(p))).toBe(false);
  expect(paths).not.toContain('/install.sh');
  expect(paths.some((p) => p.startsWith('/docs'))).toBe(false);
  expect(paths.some((p) => p.startsWith('/.well-known'))).toBe(false);
  expect(paths).toContain('/health');                        // real ops route kept
});
