import { redactSecrets } from '../stores/secret-store.js';
import { BALANCE_PROVIDERS } from './classify.js';

export const BALANCE_SCHEMA_VERSION = 2;
export const BALANCE_PROVIDER = 'deepseek';
export const BALANCE_ENDPOINT = 'https://api.deepseek.com/user/balance';
export const KIMI_BALANCE_ENDPOINT = 'https://api.moonshot.cn/v1/users/me/balance';
export { BALANCE_PROVIDERS };

const numOrNull = (v) => (Number.isFinite(v) ? v : null);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const numberField = (obj, keys) => {
  for (const key of keys) {
    const raw = obj?.[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

export function emptyBalance(provider = BALANCE_PROVIDER, keySource = 'auto') {
  return {
    schemaVersion: BALANCE_SCHEMA_VERSION,
    provider,
    keySource,
    status: 'no-key',
    checkedAt: 0,
    lastSuccessAt: 0,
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
  if (!isObj(data)) throw new Error('余额响应不是对象');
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

/** Kimi / Moonshot 官方余额：available_balance 为可用余额，voucher/cash 为赠送/现金。 */
export function parseKimiBalance(data) {
  if (!isObj(data)) throw new Error('余额响应不是对象');
  const d = isObj(data.data) ? data.data : data;
  const total = numberField(d, ['available_balance']);
  if (total === null) throw new Error('未找到可用余额字段');
  return {
    available: true,
    currency: 'CNY',
    total,
    granted: numberField(d, ['voucher_balance']),
    toppedUp: numberField(d, ['cash_balance']),
  };
}

const normalizeEntry = (raw, provider) => {
  const base = emptyBalance(provider);
  if (!isObj(raw) || raw.schemaVersion !== BALANCE_SCHEMA_VERSION) return null;
  const status = ['ok', 'no-key', 'error', 'unsupported'].includes(raw.status) ? raw.status : 'no-key';
  return {
    ...base,
    provider: typeof raw.provider === 'string' && raw.provider ? raw.provider : provider,
    keySource: ['auto', 'manual', 'off'].includes(raw.keySource) ? raw.keySource : base.keySource,
    status,
    checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0,
    lastSuccessAt: Number.isFinite(raw.lastSuccessAt) ? raw.lastSuccessAt : (status === 'ok' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0),
    currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : base.currency,
    total: numOrNull(raw.total),
    granted: numOrNull(raw.granted),
    toppedUp: numOrNull(raw.toppedUp),
    available: raw.available === true,
    error: typeof raw.error === 'string' ? raw.error : null,
  };
};

function errorMessageOf(error) {
  const name = error?.name ?? '';
  const message = String(error?.message ?? error ?? '');
  if (name === 'TimeoutError' || name === 'AbortError' || /abort|timeout/i.test(message)) return '请求超时';
  if (/^HTTP 401/.test(message)) return 'API Key 无效或已失效';
  if (/^HTTP 403/.test(message)) return '没有余额查询权限（请检查该 Key 是否开启余额权限）';
  if (/^HTTP (404|410)/.test(message)) return '该站余额接口不可用或已下线';
  if (/^HTTP 429/.test(message)) return '请求过于频繁，请稍后再试';
  if (/^HTTP 5\d\d/.test(message)) return '余额服务暂时不可用';
  if (/^HTTP \d+/.test(message)) return `接口返回错误（${message}）`;
  return redactSecrets(message || '未知错误');
}

function parseProviderData(provider, data) {
  if (provider === 'kimi') return parseKimiBalance(data);
  return parseDeepSeekBalance(data);
}

/** 官方余额查询：TTL 缓存、按 Provider 单飞、失败保留上次成功值、不支持安全降级。 */
export function createBalanceManager({
  store, config, resolveHostKey, readManualKey, logger, fetchImpl, now = () => Date.now(), timeoutMs = 10000, emit,
} = {}) {
  if (!store) throw new Error('balance manager requires store');
  const getConfig = typeof config === 'function' ? config : () => ({});
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const filePath = () => (typeof store.path === 'function' ? store.path('balance.json') : null);

  const entries = new Map();
  const loadPersisted = () => {
    try {
      const file = filePath();
      const raw = file ? store.readJSON(file, null) : null;
      if (!isObj(raw)) return;
      let migrated = false;
      if (raw.schemaVersion === BALANCE_SCHEMA_VERSION && isObj(raw.entries)) {
        for (const provider of BALANCE_PROVIDERS) {
          const entry = normalizeEntry(raw.entries[provider], provider);
          if (entry) entries.set(provider, entry);
        }
      } else if (raw.schemaVersion === 1 && raw.provider) {
        const legacy = normalizeEntry({ ...raw, schemaVersion: BALANCE_SCHEMA_VERSION, lastSuccessAt: raw.status === 'ok' ? raw.checkedAt : 0 }, raw.provider);
        if (legacy && BALANCE_PROVIDERS.includes(legacy.provider)) entries.set(legacy.provider, legacy);
        migrated = true;
      }
      if (migrated && file) {
        store.writeJSON(file, {
          schemaVersion: BALANCE_SCHEMA_VERSION,
          entries: Object.fromEntries(BALANCE_PROVIDERS.map((id) => [id, entries.get(id) ?? emptyBalance(id)])),
        });
      }
    } catch { /* 读取失败按无缓存处理，不阻塞面板 */ }
  };
  loadPersisted();

  const inFlight = new Map();
  const activeControllers = new Set();
  let disposed = false;

  const currentConfig = () => {
    const b = getConfig()?.usage?.balance ?? {};
    return {
      enabled: b.enabled !== false,
      keySource: ['auto', 'manual', 'off'].includes(b.keySource) ? b.keySource : 'auto',
      provider: typeof b.provider === 'string' && b.provider ? b.provider : BALANCE_PROVIDER,
      relayName: typeof b.relayName === 'string' ? b.relayName : '',
      refreshSec: Math.max(60, Number(b.refreshSec) || 300),
    };
  };
  const providerAllowed = (provider) => BALANCE_PROVIDERS.includes(provider);

  const persist = (provider, state) => {
    entries.set(provider, state);
    try {
      const file = filePath();
      if (file) store.writeJSON(file, {
        schemaVersion: BALANCE_SCHEMA_VERSION,
        entries: Object.fromEntries(BALANCE_PROVIDERS.map((id) => [id, entries.get(id) ?? emptyBalance(id)])),
      });
    } catch (error) { logger?.warn?.(`ranscope balance persist failed: ${redactSecrets(error?.message ?? String(error))}`); }
    try { emit?.('balance:updated', { ...state }); } catch (error) { logger?.warn?.(`ranscope balance emit failed: ${error?.message ?? error}`); }
  };

  const entryOf = (provider) => entries.get(provider) ?? emptyBalance(provider);

  /** 同步读取当前状态（dashboard 用，绝不发起网络请求）。 */
  function peek(providerOverride) {
    const cfg = currentConfig();
    const provider = typeof providerOverride === 'string' && providerOverride ? providerOverride : cfg.provider;
    if (!providerAllowed(provider)) {
      return { ...emptyBalance(provider, cfg.keySource), status: 'unsupported', error: '该来源不支持余额查询' };
    }
    return { ...entryOf(provider), provider, keySource: cfg.keySource };
  }

  /** 有效配置或密钥变化后清除 TTL（保留上次数值，下次访问重新查询）。 */
  function invalidate(providerOverride) {
    const ids = providerOverride ? [providerOverride] : BALANCE_PROVIDERS;
    for (const id of ids) {
      const entry = entries.get(id);
      if (entry) entries.set(id, { ...entry, checkedAt: 0 });
    }
  }

  function endpointOf(provider) {
    if (provider === 'kimi') return KIMI_BALANCE_ENDPOINT;
    return BALANCE_ENDPOINT;
  }

  async function get({ force = false, provider: providerOverride } = {}) {
    if (disposed) return peek(providerOverride);
    const cfg = currentConfig();
    const provider = typeof providerOverride === 'string' && providerOverride ? providerOverride : cfg.provider;
    const keySource = cfg.keySource;
    if (!cfg.enabled) return { ...entryOf(provider), provider, keySource };
    if (!providerAllowed(provider)) {
      const state = { ...emptyBalance(provider, keySource), status: 'unsupported', error: '该来源不支持余额查询' };
      persist(provider, state);
      return state;
    }
    if (keySource === 'off') return { ...entryOf(provider), provider, keySource: 'off' };
    const ttlMs = cfg.refreshSec * 1000;
    const cached = entries.get(provider);
    if (!force && cached && cached.keySource === keySource && cached.status === 'ok'
      && cached.checkedAt > 0 && now() - cached.checkedAt < ttlMs) {
      return cached;
    }
    if (inFlight.has(provider)) return inFlight.get(provider);
    const flight = (async () => {
      let key = '';
      try {
        if (keySource === 'manual') key = typeof readManualKey === 'function' ? await readManualKey(provider) : '';
        else key = typeof resolveHostKey === 'function' ? await resolveHostKey(provider) : '';
      } catch (error) {
        logger?.warn?.(`ranscope balance key resolve failed: ${redactSecrets(error?.message ?? String(error))}`);
        key = '';
      }
      key = typeof key === 'string' ? key.trim() : '';
      if (key === '') {
        const state = { ...emptyBalance(provider, keySource), status: 'no-key', checkedAt: 0 };
        persist(provider, state);
        return state;
      }
      if (!doFetch) {
        const prev = cached && (cached.status === 'ok' || cached.total !== null) ? cached : null;
        const state = {
          ...(prev ?? emptyBalance(provider, keySource)), provider, keySource, status: 'error',
          error: '当前运行环境不支持 fetch',
        };
        persist(provider, state);
        return state;
      }
      const controller = new AbortController();
      activeControllers.add(controller);
      const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        const res = await doFetch(endpointOf(provider), {
          method: 'GET',
          headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
        const data = await res.json();
        const parsed = parseProviderData(provider, data);
        const state = {
          schemaVersion: BALANCE_SCHEMA_VERSION, provider, keySource, status: 'ok',
          checkedAt: now(), lastSuccessAt: now(), currency: parsed.currency,
          total: parsed.total, granted: parsed.granted, toppedUp: parsed.toppedUp,
          available: parsed.available, error: null,
        };
        persist(provider, state);
        return state;
      } catch (error) {
        const prev = cached && (cached.status === 'ok' || cached.total !== null) ? cached : null;
        const message = errorMessageOf(error);
        const state = {
          schemaVersion: BALANCE_SCHEMA_VERSION, provider, keySource, status: 'error',
          checkedAt: prev?.checkedAt ?? 0,
          lastSuccessAt: prev?.lastSuccessAt ?? prev?.checkedAt ?? 0,
          currency: prev?.currency ?? 'CNY',
          total: prev?.total ?? null, granted: prev?.granted ?? null, toppedUp: prev?.toppedUp ?? null,
          available: prev?.available ?? false, error: message,
        };
        logger?.warn?.(`ranscope balance query failed: ${message}`);
        persist(provider, state);
        return state;
      } finally {
        clearTimeout(timer);
        activeControllers.delete(controller);
      }
    })();
    inFlight.set(provider, flight);
    try { return await flight; } finally {
      if (inFlight.get(provider) === flight) inFlight.delete(provider);
    }
  }

  function dispose() {
    disposed = true;
    for (const controller of activeControllers) { try { controller.abort?.(); } catch { /* ignore */ } }
    activeControllers.clear();
    inFlight.clear();
  }
  return {
    get, peek, invalidate, dispose, filePath,
    parse: (provider, data) => parseProviderData(provider, data),
  };
}
