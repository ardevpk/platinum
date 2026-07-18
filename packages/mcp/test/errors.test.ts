// errors.ts — toolErrorMessage maps SDK error classes to prescriptive,
// agent-actionable text. The load-bearing invariant: 429/402 must say "Do NOT
// retry", and each class must name the recovery tool the agent should reach for.

import { describe, it, expect } from 'bun:test';
import {
  PlatinumError, RateLimitError, NotFoundError, ConflictError,
  AuthenticationError, PlatinumTimeoutError,
} from '@platinum-dev/sdk';
import { toolErrorMessage } from '../src/errors.js';

describe('toolErrorMessage', () => {
  it('RateLimitError → do-not-retry, points at sandbox_delete to free capacity', () => {
    const msg = toolErrorMessage(new RateLimitError(429, { error: 'rate limited' }, '429 rate limited', 'rate_limited', 12));
    expect(msg).toContain('Do NOT retry');
    expect(msg).toContain('sandbox_delete');
  });

  it('402 / insufficient_credits → do-not-retry (retrying cannot succeed)', () => {
    // via status
    const byStatus = toolErrorMessage(new PlatinumError(402, undefined, 'payment required'));
    expect(byStatus).toContain('Do NOT retry');
    // via code (even if status differs)
    const byCode = toolErrorMessage(new PlatinumError(400, undefined, 'no credits', 'insufficient_credits'));
    expect(byCode).toContain('Do NOT retry');
  });

  it('NotFoundError → recover via sandbox_list, replace via sandbox_create', () => {
    const msg = toolErrorMessage(new NotFoundError(404, { error: 'gone' }, '404 not found'), { sandboxId: 'sbx_1' });
    expect(msg).toContain('sandbox_list');
    expect(msg).toContain('sandbox_create');
    expect(msg).toContain('sbx_1');
  });

  it('ConflictError(sandbox_not_running) → tells the agent it is auto-resumed', () => {
    const msg = toolErrorMessage(new ConflictError(409, { code: 'sandbox_not_running' }, '409 not running', 'sandbox_not_running'));
    expect(msg).toMatch(/resume/i);
    expect(msg).toMatch(/automatical/i); // "resume it automatically"
  });

  it('AuthenticationError → re-authenticate via pt login', () => {
    const msg = toolErrorMessage(new AuthenticationError(401, undefined, '401 unauthorized'));
    expect(msg).toContain('pt login');
  });

  it('PlatinumTimeoutError → warns against blindly repeating a mutating call', () => {
    const msg = toolErrorMessage(new PlatinumTimeoutError(undefined, 'POST /v1/sandboxes timed out after 60000ms'));
    expect(msg).toMatch(/before repeating/i);
    expect(msg).toMatch(/creates? or mutat/i); // "creates or mutates"
    expect(msg).toContain('sandbox_list'); // check state first
  });
});
