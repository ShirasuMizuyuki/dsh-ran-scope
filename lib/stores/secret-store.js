import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { safeParse } from '../core/json.js';

export const SECRETS_SCHEMA_VERSION = 1;
export const SECRETS_FILE_MODE = 0o600;
const MAX_KEY_LENGTH = 256;
// sk-... 常见形态；日志脱敏不保留任何密钥字符。
const SECRET_PATTERN = /sk-[A-Za-z0-9_-]{6,}/g;

/** 密钥格式校验：非空、可打印 ASCII、无控制字符、长度 ≤ 256；空字符串表示清除。 */
export function validateSecretValue(raw, { allowEmpty = false } = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: '密钥必须是字符串' };
  const value = raw.trim();
  if (value === '') return allowEmpty ? { ok: true, value: '' } : { ok: false, reason: '密钥不能为空' };
  if (value.length > MAX_KEY_LENGTH) return { ok: false, reason: '密钥过长（最多 256 字符）' };
  if (!/^[\x21-\x7E]+$/.test(value)) return { ok: false, reason: '密钥包含非法字符' };
  return { ok: true, value };
}

export function maskApiKey(key) {
  const value = typeof key === 'string' ? key.trim() : '';
  if (value === '') return '';
  if (value.length <= 8) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 3)}…${value.slice(-4)}`;
}

/** 日志/错误文本统一脱敏：任何疑似 sk- 密钥都被替换。 */
export function redactSecrets(text) {
  if (typeof text !== 'string') return text;
  return text.replace(SECRET_PATTERN, 'sk-***');
}

/** 密钥文件读写：$DSH_HOME/cache/dsh-ran-scope/v2/secrets.json（0600，原子替换）。 */
export function createSecretStore({ root, logger } = {}) {
  if (!root) throw new Error('secret store root is required');
  const file = join(root, 'secrets.json');
  const readState = () => {
    try {
      if (!existsSync(file)) return { schemaVersion: SECRETS_SCHEMA_VERSION, deepseekApiKey: '' };
      const raw = safeParse(readFileSync(file, 'utf8'), null);
      if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SECRETS_SCHEMA_VERSION) return { schemaVersion: SECRETS_SCHEMA_VERSION, deepseekApiKey: '' };
      return { schemaVersion: SECRETS_SCHEMA_VERSION, deepseekApiKey: typeof raw.deepseekApiKey === 'string' ? raw.deepseekApiKey : '' };
    } catch (error) {
      logger?.warn?.(`ranscope secret read failed: ${redactSecrets(error?.message ?? String(error))}`);
      return { schemaVersion: SECRETS_SCHEMA_VERSION, deepseekApiKey: '' };
    }
  };
  const writeState = (state) => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.secrets.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: SECRETS_FILE_MODE });
    try { chmodSync(tmp, SECRETS_FILE_MODE); } catch { /* Windows 无 mode */ }
    renameSync(tmp, file);
    try { chmodSync(file, SECRETS_FILE_MODE); } catch { /* ignore */ }
  };
  return {
    filePath: () => file,
    readKey() {
      const value = readState().deepseekApiKey;
      return typeof value === 'string' ? value : '';
    },
    /** 只返回掩码与是否已配置，永不返回明文。 */
    metadata() {
      const key = this.readKey();
      return { configured: key !== '', masked: key === '' ? '' : maskApiKey(key) };
    },
    setKey(raw) {
      const checked = validateSecretValue(raw, { allowEmpty: true });
      if (!checked.ok) throw new Error(checked.reason);
      writeState({ schemaVersion: SECRETS_SCHEMA_VERSION, deepseekApiKey: checked.value });
      return this.metadata();
    },
    clearKey() {
      writeState({ schemaVersion: SECRETS_SCHEMA_VERSION, deepseekApiKey: '' });
      return this.metadata();
    },
    mode() {
      try { return statSync(file).mode & 0o777; } catch { return null; }
    },
  };
}
