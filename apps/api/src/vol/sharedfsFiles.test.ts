import { expect, test } from 'bun:test';
import { __setSharedfsFilesForTests, pinSfsCursor, sfsFiles, sfsRange, unpinSfsCursor } from './sharedfsFiles';

test('a listing cursor carries the stamp of its first page', () => {
  const c = pinSfsCursor('0000000000000000002a', 'name with/slash and ü')!;
  expect(unpinSfsCursor(c)).toEqual({ stamp: '0000000000000000002a', cursor: 'name with/slash and ü' });
  expect(pinSfsCursor('0000000000000000002a', null)).toBeNull();
  expect(unpinSfsCursor(undefined)).toBeNull();
  expect(() => unpinSfsCursor('/a/b')).toThrow('cursor');
});

test('a byte range becomes off/len; a suffix range reads the whole file', () => {
  expect(sfsRange('bytes=10-19')).toEqual({ off: 10, len: 10 });
  expect(sfsRange('bytes=5-')).toEqual({ off: 5 });
  expect(sfsRange('bytes=-5')).toBeNull();
  expect(sfsRange(undefined)).toBeNull();
});

test('without the file API configured, calls answer 503 sharedfs_files_unavailable', async () => {
  const saved = [process.env.PT_SHAREDFS_FILES_URL, process.env.PT_SHAREDFS_FILES_TOKEN];
  delete process.env.PT_SHAREDFS_FILES_URL;
  delete process.env.PT_SHAREDFS_FILES_TOKEN;
  __setSharedfsFilesForTests(null);
  try {
    await expect(sfsFiles.head('vol_x')).rejects.toMatchObject({ status: 503, code: 'sharedfs_files_unavailable' });
  } finally {
    if (saved[0] !== undefined) process.env.PT_SHAREDFS_FILES_URL = saved[0];
    if (saved[1] !== undefined) process.env.PT_SHAREDFS_FILES_TOKEN = saved[1];
  }
});
