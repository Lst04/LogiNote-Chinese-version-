import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Same OWASP 32 MiB scrypt profile as apps/community-api/src/security.ts.
const PASSWORD_N = 32768;
const PASSWORD_R = 8;
const PASSWORD_P = 3;
const KEY_BYTES = 64;
const dummySalt = Buffer.alloc(16, 0x71);
const dummyKey = Buffer.alloc(KEY_BYTES);

export const opaqueToken = (): string => randomBytes(32).toString('base64url');
export const newActivationCode = (): string => randomBytes(32).toString('base64url');
/** SHA-256 used for one-time activation codes (stored only as hash; codes are 256-bit random). */
export const tokenHash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * Keyed HMAC-SHA256 for session tokens, derived from LOGINOTE_SESSION_SECRET.
 * Rotating the session secret therefore invalidates every existing session row.
 */
export function sessionTokenHash(secret: Buffer, token: string): string {
  return createHmac('sha256', secret).update(`loginote-web-session:v1:${token}`, 'utf8').digest('hex');
}

/** Public derivation used as the stable anonymous user key for idempotency rows (no session state). */
export function clientIdempotencyUserKey(secret: Buffer, token: string): string {
  return createHmac('sha256', secret).update(`loginote-web-client-idem:v1:${token}`, 'utf8').digest('hex');
}

export function constantTimeEqual(left: string | undefined, right: string | undefined): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8'), b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 12–128 characters and at most 512 UTF-8 bytes (matches community-api). */
export function passwordWithinBounds(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128 && Buffer.byteLength(value, 'utf8') <= 512;
}

export function passwordIssue(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return '请输入密码。';
  if (value.length < 12 || value.length > 128) return '密码长度需为 12–128 个字符。';
  if (Buffer.byteLength(value, 'utf8') > 512) return '密码过长。';
  return undefined;
}

const derive = (password: string, salt: Buffer): Promise<Buffer> => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, KEY_BYTES, { N: PASSWORD_N, r: PASSWORD_R, p: PASSWORD_P, maxmem: 64 * 1024 * 1024 },
    (error, key) => error ? reject(error) : resolve(key));
});

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$${PASSWORD_N}$${PASSWORD_R}$${PASSWORD_P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded?: string | null): Promise<boolean> {
  let salt = dummySalt, expected = dummyKey, valid = false;
  if (encoded) {
    const parts = encoded.split('$');
    if (parts.length === 6 && parts[0] === 'scrypt' && parts[1] === String(PASSWORD_N) && parts[2] === String(PASSWORD_R) && parts[3] === String(PASSWORD_P)) {
      const candidateSalt = Buffer.from(parts[4], 'base64url'), candidateKey = Buffer.from(parts[5], 'base64url');
      if (candidateSalt.length === 16 && candidateKey.length === KEY_BYTES) { salt = candidateSalt; expected = candidateKey; valid = true; }
    }
  }
  const actual = await derive(password, salt);
  return timingSafeEqual(actual, expected) && valid;
}

/** Deliberately burns the same scrypt work for unknown/pending accounts to reduce timing leaks. */
export async function dummyPasswordCheck(password: string): Promise<false> {
  await verifyPassword(password, undefined);
  return false;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}
export function isValidEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 320 && EMAIL_PATTERN.test(value.trim()) && value.trim().length >= 3;
}
