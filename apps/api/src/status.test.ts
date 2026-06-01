// Boundary tests for the status SLI mappers — the property that makes the page
// trustworthy: it must go yellow/red when actually broken, at the right
// thresholds. Pure functions, no DB. Run: `bun test src/status.test.ts`.
import { test, expect } from 'bun:test';
import { capacityStatus, provisioningStatus, overall, type Level } from './status';

test('capacityStatus: 0 reachable → major outage', () => {
  expect(capacityStatus(2, 0, 0).status).toBe('major_outage');
});
test('capacityStatus: up but no capacity → partial outage', () => {
  expect(capacityStatus(2, 2, 0).status).toBe('partial_outage');
});
test('capacityStatus: some hosts missing → degraded', () => {
  expect(capacityStatus(2, 1, 1).status).toBe('degraded');
});
test('capacityStatus: all placeable → operational', () => {
  expect(capacityStatus(2, 2, 2).status).toBe('operational');
  expect(capacityStatus(1, 1, 1).status).toBe('operational');
});

test('provisioning: idle + capacity → operational (not false-green/red)', () => {
  expect(provisioningStatus(0, 0, true).status).toBe('operational');
});
test('provisioning: idle + NO capacity → major (can not place)', () => {
  expect(provisioningStatus(0, 0, false).status).toBe('major_outage');
});
test('provisioning: success-rate thresholds (0.95 / 0.80 / 0.50 edges)', () => {
  expect(provisioningStatus(100, 95, true).status).toBe('operational');    // ==0.95
  expect(provisioningStatus(100, 94, true).status).toBe('degraded');       // 0.94
  expect(provisioningStatus(100, 80, true).status).toBe('degraded');       // ==0.80
  expect(provisioningStatus(100, 79, true).status).toBe('partial_outage'); // 0.79
  expect(provisioningStatus(100, 50, true).status).toBe('partial_outage'); // ==0.50
  expect(provisioningStatus(100, 49, true).status).toBe('major_outage');   // 0.49
  expect(provisioningStatus(100, 0,  true).status).toBe('major_outage');   // all fail
});
test('provisioning: no placeable capacity + any failure → major regardless of rate', () => {
  expect(provisioningStatus(10, 9, false).status).toBe('major_outage');
});
test('provisioning: no placeable but all recent succeeded → operational (host just filled)', () => {
  expect(provisioningStatus(5, 5, false).status).toBe('operational');
});

test('overall = worst component', () => {
  const c = (status: Level) => ({ key: 'k', name: 'n', status, detail: '' });
  expect(overall([c('operational'), c('operational')])).toBe('operational');
  expect(overall([c('operational'), c('degraded')])).toBe('degraded');
  expect(overall([c('degraded'), c('partial_outage')])).toBe('partial_outage');
  expect(overall([c('partial_outage'), c('major_outage')])).toBe('major_outage');
});
