import { expect, test } from 'bun:test';
import { emptySourceForm, runSummary, sourceBody, sourceFormError, withProvider } from '../lib/volumes.ts';

test('presets decide which of region and endpoint are sent', () => {
  const aws = { ...emptySourceForm('aws'), bucket: 'b12', accessKeyId: 'id', secretAccessKey: 'sk' };
  expect(sourceBody(aws)).toEqual({ provider: 'aws', bucket: 'b12', region: 'us-east-1', access_key_id: 'id', secret_access_key: 'sk' });
  const gcs = withProvider(aws, 'gcs');
  expect(sourceBody(gcs)).toEqual({ provider: 'gcs', bucket: 'b12', access_key_id: 'id', secret_access_key: 'sk' });
  const r2 = withProvider(aws, 'r2');
  expect(sourceFormError(r2)).toBe('Enter the https endpoint.');
  expect(sourceBody({ ...r2, endpoint: 'https://acct.r2.cloudflarestorage.com/', prefix: ' in/ ' }))
    .toEqual({ provider: 'r2', bucket: 'b12', prefix: 'in/', endpoint: 'https://acct.r2.cloudflarestorage.com', access_key_id: 'id', secret_access_key: 'sk' });
  expect(sourceFormError({ ...withProvider(aws, 'custom'), endpoint: 'http://x' })).toBe('Enter the https endpoint.');
  expect(sourceFormError({ ...aws, secretAccessKey: '' })).toBe('Enter the secret.');
});

test('a run in a few words', () => {
  expect(runSummary({ copied: 3, conflicts: 1, skipped: 0 })).toBe('3 copied · 1 conflict');
  expect(runSummary(null)).toBe('');
});
