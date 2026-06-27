// Tests for the profile-avatar feature (PATCH /v1/auth/profile + the `image`
// exposure on /me and /orgs/members).
//
// Two layers:
//  1. Behavioral — mount the real authRoute over a stubbed DB and exercise
//     PATCH /profile: a valid data: URL persists, null clears, a non-data URL
//     400s, an over-cap blob 413s, and an API-key (no userId) caller 403s.
//  2. Source guards — cheap invariants so the `image` field can't silently lose
//     its wiring in the /me + members payloads.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── programmable DB stub (no Postgres) ──────────────────────────────────────
// The profile handler only writes (db.update().set().where()); capture the set
// payload so we can assert what would be persisted.
let updateCalls: any[] = [];

mock.module('../db/client', () => {
  const db = {
    update: () => ({ set: (v: any) => { updateCalls.push(v); return { where: async () => undefined }; } }),
    select: () => ({ from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [],
  };
  return { db, sql: {}, url: '' };
});

const { authRoute } = await import('./auth');

// Mount under a parent that injects auth + mirrors server.ts's ZodError→400.
let currentAuth: any;
const app = new Hono();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: err.issues ?? null }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', authRoute);

async function patchProfile(body: unknown, auth: any = { userId: 'usr_1', orgId: 'org_1', role: 'user', orgRole: 'owner' }) {
  currentAuth = auth;
  const res = await app.request('/profile', {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => null) };
}

beforeEach(() => { updateCalls = []; });

// A minimal-but-valid PNG data URL (1x1 transparent pixel).
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pY7AAAAAElFTkSuQmCC';

test('valid data: URL → 200, persists image', async () => {
  const { res, json } = await patchProfile({ image: PNG_1PX });
  expect(res.status).toBe(200);
  expect(json.ok).toBe(true);
  expect(json.image).toBe(PNG_1PX);
  expect(updateCalls.length).toBe(1);
  expect(updateCalls[0].image).toBe(PNG_1PX);
  // updatedAt is bumped alongside the image.
  expect(updateCalls[0].updatedAt instanceof Date).toBe(true);
});

test('null → 200, clears image back to the placeholder', async () => {
  const { res, json } = await patchProfile({ image: null });
  expect(res.status).toBe(200);
  expect(json.image).toBe(null);
  expect(updateCalls).toEqual([{ image: null, updatedAt: updateCalls[0].updatedAt }]);
});

test('a jpeg data URL is accepted too', async () => {
  const jpg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ==';
  const { res } = await patchProfile({ image: jpg });
  expect(res.status).toBe(200);
});

test('arbitrary remote URL → 400, no write (no SSRF/tracking avatars)', async () => {
  const { res, json } = await patchProfile({ image: 'https://evil.example.com/track.png' });
  expect(res.status).toBe(400);
  expect(json.error).toBe('invalid request body');
  expect(updateCalls.length).toBe(0);
});

test('non-image data URL → 400', async () => {
  const { res } = await patchProfile({ image: 'data:text/html;base64,PHNjcmlwdD4=' });
  expect(res.status).toBe(400);
  expect(updateCalls.length).toBe(0);
});

test('over-cap image (>256 KB of base64) → 413, no write', async () => {
  const huge = 'data:image/png;base64,' + 'A'.repeat(256 * 1024 + 4);
  const { res, json } = await patchProfile({ image: huge });
  expect(res.status).toBe(413);
  expect(json.code).toBe('image_too_large');
  expect(updateCalls.length).toBe(0);
});

test('API-key caller (no userId) → 403, no write', async () => {
  const { res } = await patchProfile({ image: PNG_1PX }, { orgId: 'org_1', role: 'org', apiKeyId: 'key_1' });
  expect(res.status).toBe(403);
  expect(updateCalls.length).toBe(0);
});

test('missing image key → 400 (schema requires it, even if to null)', async () => {
  const { res } = await patchProfile({});
  expect(res.status).toBe(400);
  expect(updateCalls.length).toBe(0);
});

// ── source guards: image is wired into the read payloads ─────────────────────

const AUTH_SRC = readFileSync(join(import.meta.dir, 'auth.ts'), 'utf8');

test('/me returns the user image', () => {
  // The user object built in GET /me must carry `image: u.image`.
  expect(/image:\s*u\.image/.test(AUTH_SRC)).toBe(true);
});

test('/orgs/members selects + returns each member image', () => {
  expect(/SELECT[\s\S]*u\.image/.test(AUTH_SRC)).toBe(true);
  expect(/image:\s*r\.image/.test(AUTH_SRC)).toBe(true);
});

test('PATCH /profile caps the stored avatar size', () => {
  expect(AUTH_SRC.includes("code: 'image_too_large'")).toBe(true);
  expect(/256\s*\*\s*1024/.test(AUTH_SRC)).toBe(true);
});
