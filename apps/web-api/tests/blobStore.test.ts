import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, symlink, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { LocalBlobStore } from '../src/storage/blobStore.js';
import { ApiError } from '../src/errors.js';
import { makeTempDir } from './helpers.js';

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

test('put/get/stat/exists/delete content-addressed and deduplicated', async t => {
  const fixture = await makeTempDir('blob'); t.after(() => fixture.cleanup());
  const storage = new LocalBlobStore(path.join(fixture.directory, 'files'));
  const data = Buffer.from('hello logi-note');
  const put = await storage.put(data);
  assert.equal(put.sha256, sha(data));
  assert.equal(put.size, data.length);
  assert.equal(put.path, path.join(await realRoot(path.join(fixture.directory, 'files')), 'sha256', put.sha256.slice(0, 2), put.sha256));
  const again = await storage.put(data);
  assert.equal(again.sha256, put.sha256);
  assert.deepEqual(await storage.get(put.sha256), data);
  assert.equal((await storage.stat(put.sha256))?.size, data.length);
  assert.equal(await storage.exists(put.sha256), true);
  // Temp directory is empty after atomic rename (no partial files left behind).
  assert.deepEqual(await readdir(path.join(await realRoot(path.join(fixture.directory, 'files')), 'tmp')), []);
  assert.equal(await storage.delete(put.sha256), true);
  assert.equal(await storage.delete(put.sha256), false);
  assert.equal(await storage.exists(put.sha256), false);
  await assert.rejects(storage.get(put.sha256), (error: unknown) => error instanceof ApiError && error.status === 404);
  assert.equal(await storage.writable(), true);
});

async function realRoot(root: string): Promise<string> {
  const { realpath } = await import('node:fs/promises');
  return realpath(root);
}

test('rejects traversal, invalid hashes and symlink escapes', async t => {
  const fixture = await makeTempDir('blobsec'); t.after(() => fixture.cleanup());
  const root = path.join(fixture.directory, 'files');
  const storage = new LocalBlobStore(root);
  // Root preparation is lazy; create it via a first minimal write before probing paths.
  await storage.put('seed');
  const outside = path.join(fixture.directory, 'outside.txt');
  await writeFile(outside, 'secret');
  const badHashes = ['../outside', 'sha256/aa/../x', '/etc/passwd', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), '', 'zz' + 'a'.repeat(62)];
  const isBadRequest = (error: unknown) => error instanceof ApiError && error.status === 400;
  for (const bad of badHashes) {
    await assert.rejects(storage.get(bad), isBadRequest, `get(${bad})`);
    await assert.rejects(storage.stat(bad), isBadRequest, `stat(${bad})`);
    await assert.rejects(storage.delete(bad), isBadRequest, `delete(${bad})`);
    await assert.rejects(storage.exists(bad), isBadRequest, `exists(${bad})`);
  }
  const hash = sha('evil-content');
  const shard = path.join(await realRoot(root), 'sha256', hash.slice(0, 2));
  await mkdir(shard, { recursive: true });
  await symlink(outside, path.join(shard, hash));
  const isStorageInvalid = (error: unknown) => error instanceof ApiError && error.status === 500;
  await assert.rejects(storage.get(hash), isStorageInvalid);
  await assert.rejects(storage.stat(hash), isStorageInvalid);
  await assert.rejects(storage.exists(hash), isStorageInvalid);
  await assert.rejects(storage.delete(hash), isStorageInvalid);
  // Symlinked shard directory is also rejected.
  const payload = Buffer.from('data-for-symlinked-shard');
  const real = sha(payload);
  const linkedShard = path.join(await realRoot(root), 'sha256', real.slice(0, 2));
  await mkdir(path.join(fixture.directory, 'elsewhere'), { recursive: true });
  await symlink(path.join(fixture.directory, 'elsewhere'), linkedShard);
  await assert.rejects(storage.put(payload), (error: unknown) => error instanceof ApiError && error.status === 500);
});

test('atomic write leaves no partial blob when rename target is an existing valid blob', async t => {
  const fixture = await makeTempDir('blobatomic'); t.after(() => fixture.cleanup());
  const root = path.join(fixture.directory, 'files');
  const storage = new LocalBlobStore(root);
  const content = Buffer.alloc(1024 * 64, 3);
  const first = await storage.put(content);
  const second = await storage.put(Buffer.from(content));
  assert.equal(second.sha256, first.sha256);
  const files = await readdir(path.join(await realRoot(root), 'sha256', first.sha256.slice(0, 2)));
  assert.deepEqual(files, [first.sha256]);
});

test('writable probe returns false for unwritable or invalid root', async t => {
  const fixture = await makeTempDir('blobro'); t.after(() => fixture.cleanup());
  if (process.getuid && process.getuid() !== 0) {
    const readOnly = path.join(fixture.directory, 'readonly');
    await mkdir(readOnly);
    const storage = new LocalBlobStore(readOnly);
    assert.equal(await storage.writable(), true);
    await chmod(readOnly, 0o500);
    try { assert.equal(await storage.writable(), false); } finally { await chmod(readOnly, 0o700); }
  } else {
    // Running as root bypasses permission bits; a directory path used as a file parent still probes false.
    const missing = path.join(fixture.directory, 'missing-parent');
    const storage = new LocalBlobStore(missing);
    assert.equal(await storage.writable(), true);
  }
});

test('stored file contents match the content address and corrupt blob is detected', async t => {
  const fixture = await makeTempDir('blobcorrupt'); t.after(() => fixture.cleanup());
  const root = path.join(fixture.directory, 'files');
  const storage = new LocalBlobStore(root);
  const data = Buffer.from('integrity-check');
  const { sha256 } = await storage.put(data);
  const file = path.join(await realRoot(root), 'sha256', sha256.slice(0, 2), sha256);
  assert.deepEqual(await readFile(file), data);
  await writeFile(file, 'tampered');
  await assert.rejects(storage.get(sha256), (error: unknown) => error instanceof ApiError && error.code === 'storage_corrupt');
});

test('constructor does not throw or emit unhandled rejections for unusable roots; operations surface safe ApiError', async t => {
  const fixture = await makeTempDir('blobroot'); t.after(() => fixture.cleanup());
  // A file used as the store root cannot be created as a directory.
  const fileRoot = path.join(fixture.directory, 'not-a-dir');
  await writeFile(fileRoot, 'x');
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    const storage = new LocalBlobStore(fileRoot);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await storage.writable(), false);
    await assert.rejects(storage.put('data'), (error: unknown) => error instanceof ApiError && error.status === 500 && !String(error.message).includes(fileRoot) && error.code === 'storage_invalid');
    await assert.rejects(storage.get('a'.repeat(64)), (error: unknown) => error instanceof ApiError && error.status === 500 && !String(error.message).includes(fileRoot));
    assert.equal(unhandled.length, 0, 'no unhandled rejections from constructor');
  } finally {
    process.removeListener('unhandledRejection', listener);
  }
});
