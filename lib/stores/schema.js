import { homedir } from 'node:os';
import { join } from 'node:path';

export const SCHEMA = {
  config: 4, compartment: 1, summary: 1, memory: 1, usage: 1, pricing: 1,
  dashboard: 3, settings: 4, usageBalance: 1, secrets: 1,
  sessionSummary: 1, residuePlan: 1, deleteResult: 1, cleanResult: 1,
};

export const DEFAULT_CONFIG = Object.freeze({
  version: 4,
  engine: {
    enabled: 'shadow',
    profile: 'auto',
    executeThreshold: 65,
    forceThreshold: 85,
    protectTail: { writing: 16, editing: 12, coding: 8 },
    cooldownSec: 180,
    maxInputTokens: 24000,
    maxOutputTokens: 1024,
    deadlineMs: 15000,
    summaryBudget: { p1: 500, p2: 200, p3: 80, p4: 30 },
    summarizer: 'default',
  },
  memory: { autoPromote: true, promoteThreshold: 60, searchLimit: 10 },
  vector: {
    enabled: 'off', provider: '', model: '', dimensions: 0, topK: 5, minScore: 0.2, batchSize: 16, apiKeyEnv: '',
  },
  commands: { canonical: { status: 'ctx-status', wrapup: 'ctx-wrapup', flush: 'ctx-flush', recomp: 'ctx-recomp' } },
  ui: { exportImage: true },
  usage: {
    balance: { enabled: true, keySource: 'auto', provider: 'deepseek', refreshSec: 300 },
  },
  sessions: { manage: true, allowTombstonePurge: false, allowWorkspaceFix: false },
});

export const defaultDshHome = (home = process.env.DSH_HOME || join(homedir(), '.dsh')) => home;
export const defaultRoot = (home = process.env.DSH_HOME || join(homedir(), '.dsh')) => join(home, 'cache', 'dsh-ran-scope', 'v2');
export const clone = (v) => JSON.parse(JSON.stringify(v));
export function defaultConfig() { return clone(DEFAULT_CONFIG); }

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 只合并已知结构键；未知键与旧字段忽略。传入 base 的默认值用于补齐缺失项。 */
function mergeKnown(base, patch) {
  if (!isObj(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in out)) continue;
    if (isObj(value) && isObj(out[key])) out[key] = mergeKnown(out[key], value);
    else if (Array.isArray(value)) out[key] = [...value];
    else if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * 配置迁移（0.2.1）：v3 → v4 保留 engine/memory/vector/commands/ui，补默认
 * usage.balance 与 sessions；v4 直接读取并补默认；其它版本重新生成默认。
 * 不保留旧字段/旧别名。
 */
export function migrateConfig(raw) {
  if (!isObj(raw)) return { config: defaultConfig(), from: null, migrated: false, invalid: true };
  if (raw.version === 4) {
    const config = mergeKnown(defaultConfig(), raw);
    config.version = 4;
    return { config, from: 4, migrated: false };
  }
  if (raw.version === 3) {
    const config = defaultConfig();
    for (const key of ['engine', 'memory', 'vector', 'commands', 'ui']) {
      if (isObj(raw[key])) config[key] = mergeKnown(config[key], raw[key]);
    }
    config.version = 4;
    return { config, from: 3, migrated: true };
  }
  return { config: defaultConfig(), from: raw.version ?? null, migrated: false, invalid: true };
}

/** 兼容旧调用：返回迁移/归一后的 v4 配置。 */
export function normalizeConfig(raw) { return migrateConfig(raw).config; }

export function validateConfig(cfg, opts = {}) {
  const errors = [];
  const e = cfg?.engine;
  if (cfg?.version !== 4) errors.push('config.version 必须为 4');
  if (!isObj(e)) errors.push('engine 缺失');
  if (!['off', 'shadow', 'on'].includes(e?.enabled)) errors.push('engine.enabled 必须是 off/shadow/on');
  if (!['auto', 'writing', 'editing', 'coding'].includes(e?.profile)) errors.push('engine.profile 无效');
  for (const k of ['executeThreshold', 'forceThreshold']) if (!(Number.isFinite(e?.[k]) && e[k] >= 0 && e[k] <= 100)) errors.push(`engine.${k} 必须在 0..100`);
  if (Number.isFinite(e?.forceThreshold) && Number.isFinite(e?.executeThreshold) && e.forceThreshold < e.executeThreshold) errors.push('forceThreshold 不能低于执行阈值');
  if (!(Number.isFinite(e?.cooldownSec) && e.cooldownSec >= 0)) errors.push('engine.cooldownSec 必须是非负数字');
  if (!(Number.isFinite(e?.maxInputTokens) && e.maxInputTokens > 0 && e.maxInputTokens <= 200000)) errors.push('engine.maxInputTokens 必须在 1..200000');
  if (!(Number.isFinite(e?.maxOutputTokens) && e.maxOutputTokens >= 128 && e.maxOutputTokens <= 8192)) errors.push('engine.maxOutputTokens 必须在 128..8192');
  if (!(Number.isFinite(e?.deadlineMs) && e.deadlineMs >= 100 && e.deadlineMs <= 120000)) errors.push('engine.deadlineMs 必须在 100..120000');
  for (const k of ['writing', 'editing', 'coding']) if (!Number.isInteger(e?.protectTail?.[k]) || e.protectTail[k] < 0) errors.push(`engine.protectTail.${k} 必须是非负整数`);
  for (const k of ['p1', 'p2', 'p3', 'p4']) if (!Number.isInteger(e?.summaryBudget?.[k]) || !(e.summaryBudget[k] > 0)) errors.push(`engine.summaryBudget.${k} 必须是正整数`);
  if (typeof e?.summarizer !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(e.summarizer)) errors.push('engine.summarizer 无效');
  else if (Array.isArray(opts.summarizers) && !opts.summarizers.includes(e.summarizer)) errors.push(`engine.summarizer 未注册: ${e.summarizer}`);

  const m = cfg?.memory;
  if (!isObj(m)) errors.push('memory 缺失');
  if (typeof m?.autoPromote !== 'boolean') errors.push('memory.autoPromote 必须是布尔值');
  if (!Number.isInteger(m?.promoteThreshold) || m.promoteThreshold < 0 || m.promoteThreshold > 100) errors.push('memory.promoteThreshold 必须是 0..100 整数');
  if (!Number.isInteger(m?.searchLimit) || m.searchLimit < 1 || m.searchLimit > 50) errors.push('memory.searchLimit 必须是 1..50 整数');

  const v = cfg?.vector;
  if (!isObj(v)) errors.push('vector 缺失');
  if (!['off', 'auto'].includes(v?.enabled)) errors.push('vector.enabled 必须是 off/auto');
  if (typeof v?.provider !== 'string') errors.push('vector.provider 必须是字符串');
  else if (v.provider !== '' && !/^[a-z][a-z0-9_-]{0,31}$/.test(v.provider)) errors.push('vector.provider 无效');
  else if (Array.isArray(opts.embeddingProviders) && v.provider !== '' && !opts.embeddingProviders.includes(v.provider)) errors.push(`vector.provider 未注册: ${v.provider}`);
  if (v?.enabled === 'auto' && !v?.provider && !opts.allowUnconfiguredVector) errors.push('vector.enabled=auto 时必须选择已注册的 Provider');
  if (typeof v?.model !== 'string' || v.model.length > 128) errors.push('vector.model 必须是长度≤128 的字符串');
  if (!Number.isInteger(v?.dimensions) || v.dimensions < 0 || v.dimensions > 16384) errors.push('vector.dimensions 必须是 0..16384 整数');
  if (!Number.isInteger(v?.topK) || v.topK < 1 || v.topK > 50) errors.push('vector.topK 必须是 1..50 整数');
  if (!(typeof v?.minScore === 'number' && Number.isFinite(v.minScore) && v.minScore >= 0 && v.minScore <= 1)) errors.push('vector.minScore 必须在 0..1');
  if (!Number.isInteger(v?.batchSize) || v.batchSize < 1 || v.batchSize > 128) errors.push('vector.batchSize 必须是 1..128 整数');
  if (typeof v?.apiKeyEnv !== 'string' || (v.apiKeyEnv !== '' && !/^[A-Z_][A-Z0-9_]{0,63}$/.test(v.apiKeyEnv))) errors.push('vector.apiKeyEnv 必须是环境变量名');

  if (!cfg?.commands?.canonical || typeof cfg.commands.canonical !== 'object') errors.push('commands.canonical 缺失');
  else {
    const seen = new Set();
    for (const k of ['status', 'wrapup', 'flush', 'recomp']) {
      const name = cfg.commands.canonical[k];
      if (typeof name !== 'string' || !/^[a-z0-9_-]+$/.test(name)) errors.push(`commands.canonical.${k} 名称无效`);
      else if (seen.has(name)) errors.push(`commands.canonical.${k} 与其他命令重复`);
      else seen.add(name);
    }
  }
  if (typeof cfg?.ui?.exportImage !== 'boolean') errors.push('ui.exportImage 必须是布尔值');

  const b = cfg?.usage?.balance;
  if (!isObj(b)) errors.push('usage.balance 缺失');
  if (typeof b?.enabled !== 'boolean') errors.push('usage.balance.enabled 必须是布尔值');
  if (!['auto', 'manual', 'off'].includes(b?.keySource)) errors.push('usage.balance.keySource 必须是 auto/manual/off');
  if (typeof b?.provider !== 'string' || b.provider.length === 0 || b.provider.length > 32) errors.push('usage.balance.provider 必须是字符串');
  if (!Number.isInteger(b?.refreshSec) || b.refreshSec < 60 || b.refreshSec > 86400) errors.push('usage.balance.refreshSec 必须是 60..86400 整数');
  if ('apiKey' in (b ?? {})) errors.push('usage.balance.apiKey 不能写入 config.json');

  const s = cfg?.sessions;
  if (!isObj(s)) errors.push('sessions 缺失');
  for (const k of ['manage', 'allowTombstonePurge', 'allowWorkspaceFix']) {
    if (typeof s?.[k] !== 'boolean') errors.push(`sessions.${k} 必须是布尔值`);
  }
  return { ok: errors.length === 0, errors };
}
