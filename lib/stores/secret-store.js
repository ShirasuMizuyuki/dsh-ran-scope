import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { safeParse } from '../core/json.js';
import { BALANCE_PROVIDER_IDS } from './schema.js';

export const SECRETS_SCHEMA_VERSION = 2;
export const SECRETS_FILE_MODE = 0o600;
export const SECRET_PROVIDERS = [...BALANCE_PROVIDER_IDS];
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

const normalizeSecrets = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { schemaVersion: SECRETS_SCHEMA_VERSION, keys: {} };
  const keys = {};
  if (raw.schemaVersion === 2 && raw.keys && typeof raw.keys === 'object' && !Array.isArray(raw.keys)) {
    for (const [provider, value] of Object.entries(raw.keys)) {
      if (typeof value === 'string' && value.trim() !== '' && /^[a-z][a-z0-9_-]{0,31}$/.test(provider)) keys[provider] = value.trim();
    }
  } else if (raw.schemaVersion === 1 && typeof raw.deepseekApiKey === 'string' && raw.deepseekApiKey.trim() !== '') {
    keys.deepseek = raw.deepseekApiKey.trim();
  }
  return { schemaVersion: SECRETS_SCHEMA_VERSION, keys };
};

/** 密钥文件读写：设置保险库 secrets.json（0600，原子替换，secrets v2 多 Provider keys）。 */
export function createSecretStore({ root, vault, logger } = {}) {
  if (!vault && !root) throw new Error('secret store requires vault or root');
  const legacyFile = root ? join(root, 'secrets.json') : null;
  const file = vault ? vault.secretsFile() : legacyFile;

  const readState = () => {
    try {
      if (vault) return vault.loadSecrets();
      if (!existsSync(legacyFile)) return { schemaVersion: SECRETS_SCHEMA_VERSION, keys: {} };
      return normalizeSecrets(safeParse(readFileSync(legacyFile, 'utf8'), null));
    } catch (error) {
      logger?.warn?.(`ranscope secret read failed: ${redactSecrets(error?.message ?? String(error))}`);
      return { schemaVersion: SECRETS_SCHEMA_VERSION, keys: {} };
    }
  };
  const writeState = (state) => {
    const clean = normalizeSecrets(state);
    if (vault) { vault.saveSecrets(clean); return; }
    mkdirSync(dirname(legacyFile), { recursive: true });
    const tmp = join(dirname(legacyFile), `.secrets.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: SECRETS_FILE_MODE });
    try { chmodSync(tmp, SECRETS_FILE_MODE); } catch { /* Windows 无 mode */ }
    renameSync(tmp, legacyFile);
    try { chmodSync(legacyFile, SECRETS_FILE_MODE); } catch { /* ignore */ }
  };
  const providerOf = (provider, fallback = 'deepseek') => {
    const value = typeof provider === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(provider) ? provider : fallback;
    return value;
  };
  const readKey = (provider = 'deepseek') => {
    const keys = readState().keys ?? {};
    const value = keys[providerOf(provider)];
    return typeof value === 'string' ? value : '';
  };
  return {
    filePath: () => file,
    schemaVersion: SECRETS_SCHEMA_VERSION,
    readKey,
    /** 只返回掩码与是否已配置，永不返回明文。 */
    metadata(provider = 'deepseek') {
      const key = readKey(provider);
      return { provider: providerOf(provider), configured: key !== '', masked: key === '' ? '' : maskApiKey(key) };
    },
    metadataAll() {
      const keys = readState().keys ?? {};
      const out = {};
      for (const provider of new Set([...SECRET_PROVIDERS, ...Object.keys(keys)])) {
        const key = typeof keys[provider] === 'string' ? keys[provider] : '';
        out[provider] = { provider, configured: key !== '', masked: key === '' ? '' : maskApiKey(key) };
      }
      return out;
    },
    /** setKey(raw) 操作 deepseek；setKey(provider, raw) 操作指定 Provider。 */
    setKey(providerOrRaw, maybeRaw) {
      const provider = maybeRaw === undefined ? 'deepseek' : providerOf(providerOrRaw);
      const raw = maybeRaw === undefined ? providerOrRaw : maybeRaw;
      const checked = validateSecretValue(raw, { allowEmpty: true });
      if (!checked.ok) throw new Error(checked.reason);
      const state = readState();
      const keys = { ...(state.keys ?? {}) };
      if (checked.value === '') delete keys[provider];
      else keys[provider] = checked.value;
      writeState({ schemaVersion: SECRETS_SCHEMA_VERSION, keys });
      return this.metadata(provider);
    },
    clearKey(provider = 'deepseek') {
      const state = readState();
      const keys = { ...(state.keys ?? {}) };
      delete keys[providerOf(provider)];
      writeState({ schemaVersion: SECRETS_SCHEMA_VERSION, keys });
      return this.metadata(provider);
    },
    mode() {
      try { return statSync(file).mode & 0o777; } catch { return null; }
    },
  };
}
