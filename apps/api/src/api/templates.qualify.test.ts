// Guards image-ref qualification (2026-06-03): podman on the hosts has no
// unqualified-search-registries fallback, so a bare `oven/bun` or `python`
// failed the pull silently → build died 90s in. qualifyImageRef resolves the
// registry up front so stored ref == pulled ref.
import { test, expect } from 'bun:test';
import { qualifyImageRef } from './templates';

test('qualifyImageRef: bare name → docker.io/library/', () => {
  expect(qualifyImageRef('python')).toBe('docker.io/library/python');
  expect(qualifyImageRef('python:3.12-alpine')).toBe('docker.io/library/python:3.12-alpine');
  expect(qualifyImageRef('alpine')).toBe('docker.io/library/alpine');
});

test('qualifyImageRef: user/repo → docker.io/', () => {
  expect(qualifyImageRef('oven/bun')).toBe('docker.io/oven/bun');
  expect(qualifyImageRef('oven/bun:debian')).toBe('docker.io/oven/bun:debian');
});

test('qualifyImageRef: already registry-qualified → unchanged', () => {
  expect(qualifyImageRef('docker.io/library/python')).toBe('docker.io/library/python');
  expect(qualifyImageRef('docker.io/oven/bun:debian')).toBe('docker.io/oven/bun:debian');
  expect(qualifyImageRef('ghcr.io/foo/bar:v1')).toBe('ghcr.io/foo/bar:v1');
  expect(qualifyImageRef('gcr.io/proj/img')).toBe('gcr.io/proj/img');
  expect(qualifyImageRef('quay.io/org/app')).toBe('quay.io/org/app');
});

test('qualifyImageRef: explicit host:port (incl localhost) → unchanged', () => {
  expect(qualifyImageRef('localhost:5000/x')).toBe('localhost:5000/x');
  expect(qualifyImageRef('registry.example.com:5000/team/img:tag')).toBe('registry.example.com:5000/team/img:tag');
});
