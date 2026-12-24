import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { access, lstat, mkdir, open, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { ApiError } from '../errors.js';

export interface BlobStat { sha256: string; size: number; path: string }
export interface TempBlob { tempPath: string; sha256: string; size: number }

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

async function pathExists(target: string): Promise<boolean> {
  try { await access(target, fsConstants.F_OK); return true; } catch { return false; }
}

/**
 * Local content-addressed blob store on a persistent volume.
 * Layout: <root>/sha256/<first2>/<sha256>. Nothing user-controlled ever
 * becomes a path component; hashes are validated and every access rejects
 * symlinks so a compromised volume cannot escape the root.
 */
export class LocalBlobStore {
  private rootPromise: Promise<string> | undefined;

  constructor(private readonly root: string) {
    // Root preparation is lazy and cached only after success, so an invalid or
    // unwritable volume never produces an unhandled rejection in the constructor.
  }

  private rootDir(): Promise<string> {
    if (!this.rootPromise) {
      this.rootPromise = this.prepareRoot().catch(error => {
        this.rootPromise = undefined;
        if (error instanceof ApiError) throw error;
        throw new ApiError(500, 'storage_invalid', '文件存储目录无效或不可用。');
      });
    }
    return this.rootPromise;
  }

  private async prepareRoot(): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const real = await realpath(this.root);
    const info = await lstat(real);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new ApiError(500, 'storage_invalid', '文件存储目录无效。');
    return real;
  }

  private assertHash(sha256: string): string {
    if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) throw new ApiError(400, 'invalid_request', '文件标识无效。');
    return sha256;
  }

  private async resolveBlobPath(sha256: string): Promise<string> {
    const hash = this.assertHash(sha256);
    const root = await this.rootDir();
    const shard = hash.slice(0, 2);
    const base = path.join(root, 'sha256');
    const shardDir = path.join(base, shard);
    const candidate = path.join(shardDir, hash);
    const relative = path.relative(root, candidate);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new ApiError(400, 'invalid_request', '文件路径无效。');
    // Reject symlinked shard directories or blob files that could escape the root.
    for (const entry of [base, shardDir, candidate]) {
      try {
        const info = await lstat(entry);
        if (info.isSymbolicLink()) throw new ApiError(500, 'storage_invalid', '文件存储路径无效。');
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        break;
      }
    }
    return candidate;
  }

  /** Stores bytes by sha256 content address; identical content is stored once. */
  async put(data: Buffer | Uint8Array | string): Promise<BlobStat> {
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.isBuffer(data) ? data : Buffer.from(data);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const target = await this.resolveBlobPath(sha256);
    if (await pathExists(target)) {
      const info = await stat(target);
      if (info.size !== buffer.length) throw new ApiError(500, 'storage_invalid', '文件存储内容与索引不一致。');
      return { sha256, size: info.size, path: target };
    }
    const root = await this.rootDir();
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const tempDir = path.join(root, 'tmp');
    await mkdir(tempDir, { recursive: true, mode: 0o700 });
    const temporary = path.join(tempDir, `${sha256}.${randomUUID()}.part`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (await pathExists(target)) {
        const info = await stat(target);
        if (info.size === buffer.length) return { sha256, size: info.size, path: target };
      }
      throw error;
    }
    return { sha256, size: buffer.length, path: target };
  }

  async get(sha256: string): Promise<Buffer> {
    const target = await this.resolveBlobPath(sha256);
    try {
      const data = await readFile(target);
      const actual = createHash('sha256').update(data).digest('hex');
      if (actual !== sha256) throw new ApiError(500, 'storage_corrupt', '文件存储内容校验失败。');
      return data;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(404, 'not_found', '文件不存在。');
      throw new ApiError(500, 'storage_error', '无法读取文件。');
    }
  }

  async stat(sha256: string): Promise<BlobStat | null> {
    const target = await this.resolveBlobPath(sha256);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()) return null;
      return { sha256, size: info.size, path: target };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async exists(sha256: string): Promise<boolean> {
    return (await this.stat(sha256)) !== null;
  }

  async delete(sha256: string): Promise<boolean> {
    const target = await this.resolveBlobPath(sha256);
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * Streams upload bytes into a private temp file under <root>/tmp while
   * computing SHA-256 and the exact byte count. Enforces `maxBytes` (throws
   * 413 and deletes the partial temp file on overflow/error). The caller must
   * commit it with `commitTemp` or delete it with `discardTemp`.
   */
  async writeTempStream(source: AsyncIterable<Buffer | Uint8Array>, options: { maxBytes?: number } = {}): Promise<TempBlob> {
    const root = await this.rootDir();
    const tempDir = path.join(root, 'tmp');
    await mkdir(tempDir, { recursive: true, mode: 0o700 });
    const temporary = path.join(tempDir, `upload.${randomUUID()}.part`);
    const handle = await open(temporary, 'wx', 0o600);
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of source) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buffer.length === 0) continue;
        size += buffer.length;
        if (options.maxBytes !== undefined && size > options.maxBytes) {
          throw new ApiError(413, 'payload_too_large', '文件超过大小限制。');
        }
        hash.update(buffer);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
          if (bytesWritten <= 0) throw new ApiError(500, 'storage_error', '无法写入文件。');
          offset += bytesWritten;
        }
      }
      await handle.sync();
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return { tempPath: temporary, sha256: hash.digest('hex'), size };
  }

  private async assertTempPath(tempPath: string): Promise<string> {
    const root = await this.rootDir();
    const tempDir = path.join(root, 'tmp');
    const resolved = path.resolve(tempPath);
    if (path.dirname(resolved) !== tempDir || !path.basename(resolved).startsWith('upload.')) {
      throw new ApiError(500, 'storage_invalid', '文件临时路径无效。');
    }
    return resolved;
  }

  /** Atomically commits a streamed temp file to its content-addressed path (dedupes when it already exists). */
  async commitTemp(temp: TempBlob): Promise<BlobStat> {
    const temporary = await this.assertTempPath(temp.tempPath);
    const target = await this.resolveBlobPath(temp.sha256);
    const info = await lstat(temporary).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) throw new ApiError(500, 'storage_invalid', '上传临时文件不存在。');
    if (info.size !== temp.size) throw new ApiError(500, 'storage_invalid', '上传文件大小不一致。');
    if (await pathExists(target)) {
      const existing = await lstat(target);
      if (!existing.isFile() || existing.isSymbolicLink()) throw new ApiError(500, 'storage_invalid', '文件存储路径无效。');
      if (existing.size !== temp.size) throw new ApiError(500, 'storage_invalid', '文件存储内容与索引不一致。');
      await rm(temporary, { force: true }).catch(() => undefined);
      return { sha256: temp.sha256, size: temp.size, path: target };
    }
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (await pathExists(target)) {
        const existing = await stat(target);
        if (existing.size === temp.size) return { sha256: temp.sha256, size: temp.size, path: target };
      }
      throw error;
    }
    return { sha256: temp.sha256, size: temp.size, path: target };
  }

  /** Deletes an upload temp file (used on quota/idempotency/validation failures). */
  async discardTemp(tempPath: string): Promise<void> {
    try {
      const temporary = await this.assertTempPath(tempPath);
      await rm(temporary, { force: true });
    } catch { /* best effort cleanup */ }
  }

  /** Recomputes SHA-256 while streaming the blob and rejects corrupt content. */
  async verify(sha256: string): Promise<BlobStat> {
    const target = await this.resolveBlobPath(sha256);
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new ApiError(404, 'not_found', '文件不存在。');
      throw error;
    });
    if (!info.isFile() || info.isSymbolicLink()) throw new ApiError(500, 'storage_invalid', '文件存储路径无效。');
    const hash = createHash('sha256');
    let size = 0;
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(target);
      stream.on('data', (chunk: Buffer | string) => {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += buffer.length;
        hash.update(buffer);
      });
      stream.on('error', () => reject(new ApiError(500, 'storage_error', '无法读取文件。')));
      stream.on('end', () => resolve());
    });
    if (hash.digest('hex') !== sha256) throw new ApiError(500, 'storage_corrupt', '文件存储内容校验失败。');
    return { sha256, size, path: target };
  }

  /** Writes a probe file and removes it to confirm the volume is writable. */
  async writable(): Promise<boolean> {
    try {
      const root = await this.rootDir();
      const tempDir = path.join(root, 'tmp');
      await mkdir(tempDir, { recursive: true, mode: 0o700 });
      const probe = path.join(tempDir, `.write-probe-${randomUUID()}`);
      const handle = await open(probe, 'wx', 0o600);
      try { await handle.writeFile('ok'); await handle.sync(); } finally { await handle.close(); }
      await unlink(probe);
      await access(root, fsConstants.W_OK | fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  async createReadStream(sha256: string): Promise<ReadStream> {
    const target = await this.resolveBlobPath(sha256);
    if (!(await pathExists(target))) throw new ApiError(404, 'not_found', '文件不存在。');
    return createReadStream(target);
  }

  /**
   * Streams the blob while recomputing SHA-256 and enforcing the on-disk size.
   * All chunks except the last are forwarded as they arrive (no whole-file
   * buffering); the final chunk is held back until the digest verifies. On a
   * digest/size mismatch the stream errors with `storage_corrupt`, the held
   * chunk is never emitted and the HTTP layer destroys the response: the client
   * always sees a truncated/aborted transfer (never a complete corrupt body).
   * A connection reset/truncation on this endpoint therefore signals an
   * integrity failure; the already-delivered prefix is trusted only as long as
   * no such signal occurs.
   */
  async createVerifiedReadStream(sha256: string): Promise<Readable> {
    const target = await this.resolveBlobPath(sha256);
    const info = await lstat(target).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(404, 'not_found', '文件不存在。');
      throw error;
    });
    if (!info.isFile() || info.isSymbolicLink()) throw new ApiError(500, 'storage_invalid', '文件存储路径无效。');
    const expectedSize = info.size;
    const hash = createHash('sha256');
    let size = 0;
    let pending: Buffer | null = null;
    const verifier = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += buffer.length;
        hash.update(buffer);
        const previous = pending;
        pending = buffer;
        // Hold back the newest chunk so a corrupt file is never delivered in full.
        callback(null, previous);
      },
      flush(callback) {
        if (size !== expectedSize || hash.digest('hex') !== sha256) {
          pending = null;
          callback(new ApiError(500, 'storage_corrupt', '文件存储内容校验失败。'));
          return;
        }
        callback(null, pending ?? undefined);
        pending = null;
      },
    });
    const source: ReadStream = createReadStream(target);
    source.on('error', () => verifier.destroy(new ApiError(500, 'storage_error', '无法读取文件。')));
    source.pipe(verifier);
    return verifier;
  }
}
