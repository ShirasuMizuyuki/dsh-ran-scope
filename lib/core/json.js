import { createHash } from 'node:crypto';

export function safeParse(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}
export function safeStringify(value) {
  try { return JSON.stringify(value); } catch { return undefined; }
}
/** 稳定序列化：键排序，用于快照哈希与 ETag。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
export function sha256(text) {
  return createHash('sha256').update(typeof text === 'string' ? text : stableStringify(text)).digest('hex');
}
export function hashJSON(value) {
  return sha256(stableStringify(value));
}
/** 把任意对象夹成可序列化的纯 JSON（去掉 undefined/函数）。 */
export function plainJSON(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}
