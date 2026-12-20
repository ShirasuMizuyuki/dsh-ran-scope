import { redactSecrets } from '../stores/secret-store.js';

export const BALANCE_SCHEMA_VERSION = 1;
export const BALANCE_PROVIDER = 'deepseek';
export const BALANCE_ENDPOINT = 'https://api.deepseek.com/user/balance';

const numOrNull = (v) => (Number.isFinite(v) ? v : null);

export function emptyBalance(provider = BALANCE_PROVIDER, keySource = 'auto') {
  return {
    schemaVersion: BALANCE_SCHEMA_VERSION,
    provider,
    keySource,
    status: 'no-key',
    checkedAt: 0,
    currency: 'CNY',
    total: null,
    granted: null,
    toppedUp: null,
    available: false,
    error: null,
  };
}

/** 解析 DeepSeek /user/balance：优先 CNY，否则取第一项；字符串转数值，失败视为解析错误。 */
export function parseDeepSeekBalance(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('余额响应不是对象');
  const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
  if (infos.length === 0) throw new Error('余额响应为空');
  const picked = infos.find((x) => x && x.currency === 'CNY') ?? infos[0];
  if (!picked || typeof picked !== 'object') throw new Error('余额条目无效');
  const parseNumber = (field) => {
    const raw = picked[field];
    if (raw === undefined || raw === null || raw === '') throw new Error(`余额字段缺失：${field}`);
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`余额字段不是数字：${field}`);
    return n;
  };
  return {
    available: data.is_available === true,
    currency: typeof picked.currency === 'string' && picked.currency !== '' ? picked.currency : 'CNY',
    total: parseNumber('total_balance'),
    granted: parseNumber('granted_balance'),
    toppedUp: parseNumber('topped_up_balance'),
  };
}

const normalizeState = (raw, provider = BALANCE_PROVIDER, keySource = 'auto') => {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== BALANCE_SCHEMA_VERSION) return null;
  const status = ['ok', 'no-key', 'error', 'unsupported'].includes(raw.status) ? raw.status : 'no-key';
  return {
    schemaVersion: BALANCE_SCHEMA_VERSION,
    provider: typeof raw.provider === 'string' ? raw.provider : provider,
    keySource: ['auto', 'manual', 'off'].includes(raw.keySource) ? raw.keySource : keySource,
    status,
    checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0,
    currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : 'CNY',
    total: numOrNull(raw.total),
    granted: numOrNull(raw.granted),
    toppedUp: numOrNull(raw.toppedUp),
    available: raw.available === true,
    error: typeof raw.error === 'string' ? raw.error : null,
  };
};

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === 'function') timer.unref();
  return controller.signal;
}

function errorMessageOf(error) {
  const name = error?.name ?? '';
  const message = String(error?.message ?? error ?? '');
  if (name === 'TimeoutError' || name === 'AbortError' || /abort|timeout/i.test(message)) return '请求超时';
  if (/^HTTP 401/.test(message)) return 'API Key 无效或已失效';
  if (/^HTTP 403/.test(message)) return '没有余额查询权限';
  if (/^HTTP 429/.test(message)) return '请求过于频繁，请稍后再试';
  if (/^HTTP 5\d\d/.test(message)) return 'DeepSeek 服务暂时不可用';
  if (/^HTTP \d+/.test(message)) return `接口返回错误（${message}）`;
  return redactSecrets(message || '未知错误');
}

/** 余额查询、TTL 缓存、单飞与失败保留（失败不动会话，不抛给面板）。 */
export function createBalanceManager({
  store, config, resolveHostKey, readManualKey, logger, fetchImpl, now = () => Date.now(), timeoutMs = 10000, emit,
} = {}) {
  if (!store) throw new Error('balance manager requires store');
  const getConfig = typeof config === 'function' ? config : () => ({});
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const filePath = () => (typeof store.path === 'function' ? store.path('balance.json') : null);
  let persisted = (() => {
    try {
      const file = filePath();
      const raw = file ? store.readJSON(file, null) : null;
      return normalizeState(raw);
    } catch { return null; }
  })();
  let inFlight = null;
  let activeController = null;

  const currentKeySource = () => {
    const b = getConfig()?.usage?.balance ?? {};
    return ['auto', 'manual', 'off'].includes(b.keySource) ? b.keySource : 'auto';
  };
  const persist = (state) => {
    persisted = state;
    try {
      const file = filePath();
      if (file) store.writeJSON(file, state);
    } catch (error) { logger?.warn?.(`ranscope balance persist failed: ${redactSecrets(error?.message ?? String(error))}`); }
    try { emit?.('balance:updated', state); } catch (error) { logger?.warn?.(`ranscope balance emit failed: ${error?.message ?? error}`); }
  };
  const snapshot = (state, keySourceOverride) => {
    const ks = keySourceOverride ?? currentKeySource();
    const base = state ?? persisted ?? emptyBalance(BALANCE_PROVIDER, ks);
    return { ...base, keySource: ks };
  };

  /** 同步读取当前状态（dashboard 用，绝不发起网络请求）。 */
  function peek() {
    const cfg = getConfig();
    const ks = ['auto', 'manual', 'off'].includes(cfg?.usage?.balance?.keySource) ? cfg.usage.balance.keySource : 'auto';
    const provider = cfg?.usage?.balance?.provider ?? BALANCE_PROVIDER;
    const base = persisted ?? emptyBalance(provider, ks);
    return { ...base, provider, keySource: ks };
  }

  /** 有效配置或密钥变化后清除 TTL（不删除上次数值）。 */
  function invalidate() {
    if (persisted) {
      const ks = currentKeySource();
      persisted = { ...persisted, keySource: ks, checkedAt: 0 };
    }
  }

  async function get({ force = false } = {}) {
    const cfg = getConfig();
    const b = cfg?.usage?.balance ?? {};
    const keySource = ['auto', 'manual', 'off'].includes(b.keySource) ? b.keySource : 'auto';
    const provider = typeof b.provider === 'string' && b.provider ? b.provider : BALANCE_PROVIDER;
    if (b.enabled === false) return snapshot(persisted, keySource);
    if (provider !== BALANCE_PROVIDER) {
      const state = { ...emptyBalance(provider, keySource), status: 'unsupported' };
      persist(state);
      return state;
    }
    if (keySource === 'off') return snapshot(persisted, 'off');
    const ttlMs = Math.max(60, Number(b.refreshSec) || 300) * 1000;
    if (!force && persisted && persisted.keySource === keySource && persisted.status === 'ok'
      && persisted.checkedAt > 0 && now() - persisted.checkedAt < ttlMs) {
      return persisted;
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      let key = '';
      try {
        if (keySource === 'manual') key = typeof readManualKey === 'function' ? await readManualKey() : '';
        else key = typeof resolveHostKey === 'function' ? await resolveHostKey() : '';
      } catch (error) {
        logger?.warn?.(`ranscope balance key resolve failed: ${redactSecrets(error?.message ?? String(error))}`);
        key = '';
      }
      key = typeof key === 'string' ? key.trim() : '';
      if (key === '') {
        const state = { ...emptyBalance(provider, keySource), status: 'no-key', checkedAt: 0 };
        persist(state);
        return state;
      }
      if (!doFetch) {
        const prev = persisted && (persisted.status === 'ok' || persisted.total !== null) ? persisted : null;
        const state = {
          ...(prev ?? emptyBalance(provider, keySource)), provider, keySource, status: 'error',
          error: '当前运行环境不支持 fetch',
        };
        persist(state);
        return state;
      }
      const controller = new AbortController();
      activeController = controller;
      const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        const res = await doFetch(BALANCE_ENDPOINT, {
          method: 'GET',
          headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
        const data = await res.json();
        const parsed = parseDeepSeekBalance(data);
        const state = {
          schemaVersion: BALANCE_SCHEMA_VERSION, provider, keySource, status: 'ok',
          checkedAt: now(), currency: parsed.currency,
          total: parsed.total, granted: parsed.granted, toppedUp: parsed.toppedUp,
          available: parsed.available, error: null,
        };
        persist(state);
        return state;
      } catch (error) {
        const prev = persisted && (persisted.status === 'ok' || persisted.total !== null) ? persisted : null;
        const message = errorMessageOf(error);
        const state = {
          schemaVersion: BALANCE_SCHEMA_VERSION, provider, keySource, status: 'error',
          checkedAt: prev?.checkedAt ?? 0,
          currency: prev?.currency ?? 'CNY',
          total: prev?.total ?? null, granted: prev?.granted ?? null, toppedUp: prev?.toppedUp ?? null,
          available: prev?.available ?? false, error: message,
        };
        logger?.warn?.(`ranscope balance query failed: ${message}`);
        persist(state);
        return state;
      } finally {
        clearTimeout(timer);
        if (activeController === controller) activeController = null;
      }
    })();
    try { return await inFlight; } finally { inFlight = null; }
  }

  function dispose() {
    try { activeController?.abort?.(); } catch { /* ignore */ }
    activeController = null;
    inFlight = null;
  }
  return { get, peek, invalidate, dispose, filePath, parse: parseDeepSeekBalance };
}
