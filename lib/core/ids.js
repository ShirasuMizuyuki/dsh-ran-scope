import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 单调 ULID 风格标识（前缀 + 时间 48bit + 随机 80bit）。 */
export function ulid(now = Date.now()) {
  let time = '';
  let value = now;
  for (let i = 0; i < 10; i += 1) { time = ALPHABET[value % 32] + time; value = Math.floor(value / 32); }
  const bytes = randomBytes(10);
  let random = '';
  for (const byte of bytes) random += ALPHABET[byte % 32];
  return time + random;
}
export const newId = (prefix) => `${prefix}_${ulid()}`;
export const newCompactionId = (now) => `rc_${ulid(now)}`;
