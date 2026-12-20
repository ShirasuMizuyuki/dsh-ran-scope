import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { migrateConfig, validateConfig, defaultConfig, SCHEMA } from './schema.js';
import { safeParse, sha256 } from '../core/json.js';
import { RanScopeError, errorJSON } from '../core/errors.js';

const safeName = (id, fallback = 'default') => {
  const text = String(id ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
  return text === '' || text === '.' || text === '..' ? fallback : text;
};

/** v2 数据目录：config.json / sessions / usage / memory / tmp / originals。 */
export class FileStore {
  constructor(root, logger) {
    if (!root) throw new RanScopeError('RANSCOPE_STORAGE', 'storage root is required');
    this.root = root;
    this.logger = logger;
    this.locks = new Map();
    this.ready = false;
    this.sessionVersions = new Map();
    this.memoryVersions = new Map();
  }
  ensure() {
    if (this.ready) return this;
    for (const dir of [this.root, join(this.root, 'sessions'), join(this.root, 'usage'), join(this.root, 'memory'), join(this.root, 'tmp'), join(this.root, 'originals')]) mkdirSync(dir, { recursive: true });
    this.ready = true;
    return this;
  }
  path(...parts) { return join(this.root, ...parts); }
  atomicWrite(file, text) {
    this.ensure();
    const tmp = join(this.root, 'tmp', `${safeName(file.split(/[\\/]/).pop())}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  }
  readJSON(file, fallback = null) {
    try { return safeParse(readFileSync(file, 'utf8'), fallback); } catch { return fallback; }
  }
  writeJSON(file, value) { this.atomicWrite(file, JSON.stringify(value, null, 2)); }
  /** 同进程串行锁：Go/网页/压缩/会话写操作共用同一 core 时保证只执行一次。 */
  async withLock(key, fn) {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chain = prev.then(() => gate);
    this.locks.set(key, chain);
    await prev;
    try { return await fn(); } finally {
      release();
      if (this.locks.get(key) === chain) this.locks.delete(key);
    }
  }
  backupConfig(name = 'config.backup.json') {
    try {
      const file = this.path('config.json');
      if (!existsSync(file)) return null;
      const target = this.path(name);
      this.atomicWrite(target, readFileSync(file, 'utf8'));
      return target;
    } catch (error) { this.logger?.warn?.(`ranscope config backup failed: ${error.message}`); return null; }
  }
  loadConfig() {
    const file = this.path('config.json');
    if (!existsSync(file)) {
      const cfg = defaultConfig();
      try { this.writeJSON(file, cfg); } catch (error) { this.logger?.warn?.(`ranscope config write failed: ${error.message}`); }
      return cfg;
    }
    const raw = this.readJSON(file, null);
    // v3 → v4：先备份原文件，再原子写回 v4（保留既有已知段，补默认 usage.balance / sessions）。
    if (raw && raw.version === 3) {
      try { this.backupConfig('config.v3.backup.json'); } catch (error) { this.logger?.warn?.(`ranscope v3 backup failed: ${error.message}`); }
      const migrated = migrateConfig(raw);
      const v = validateConfig(migrated.config, { allowUnconfiguredVector: true });
      if (v.ok) {
        try { this.writeJSON(file, migrated.config); } catch (error) { this.logger?.warn?.(`ranscope v4 write failed: ${error.message}`); }
        this.logger?.info?.('ranscope: 配置已从 v3 迁移到 v4（备份 config.v3.backup.json）');
        return migrated.config;
      }
      this.logger?.warn?.(`ranscope v3 migration invalid, using defaults: ${v.errors.join('; ')}`);
      return defaultConfig();
    }
    if (raw && raw.version === 4) {
      const normalized = migrateConfig(raw);
      const v = validateConfig(normalized.config, { allowUnconfiguredVector: true });
      if (!v.ok) { this.logger?.warn?.(`ranscope config invalid, using defaults: ${v.errors.join('; ')}`); return defaultConfig(); }
      return normalized.config;
    }
    this.logger?.warn?.('ranscope config version unsupported, using v4 defaults');
    return defaultConfig();
  }
  saveConfig(cfg, validationOptions = {}) {
    const v = validateConfig(cfg, validationOptions);
    if (!v.ok) throw new RanScopeError('RANSCOPE_CONFIG_INVALID', v.errors.join('; '), { errors: v.errors });
    this.writeJSON(this.path('config.json'), cfg);
    try {
      const stamp = this.readMeta('config-meta', {});
      this.writeMeta('config-meta', { ...stamp, lastSavedAt: Date.now() });
    } catch { /* non-critical */ }
  }
  configMeta() { return this.readMeta('config-meta', {}) || {}; }
  sessionFile(sessionId) { return this.path('sessions', `${safeName(sessionId, 'session')}.jsonl`); }
  appendSession(sessionId, entry) {
    this.ensure();
    appendFileSync(this.sessionFile(sessionId), `${JSON.stringify(entry)}\n`);
    this.sessionVersions.set(sessionId, (this.sessionVersions.get(sessionId) ?? 0) + 1);
  }
  sessionVersion(sessionId) { return this.sessionVersions.get(sessionId) ?? 0; }
  listSessionFiles() {
    try { return readdirSync(this.path('sessions')).filter((n) => n.endsWith('.jsonl')).map((n) => n.replace(/\.jsonl$/, '')); } catch { return []; }
  }
  readSessionLines(sessionId) {
    try {
      const text = readFileSync(this.sessionFile(sessionId), 'utf8');
      const out = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const item = safeParse(line, null);
        if (item && typeof item === 'object') out.push(item);
      }
      return out;
    } catch { return []; }
  }
  writeOriginal(ref, payload) {
    this.ensure();
    this.writeJSON(this.path('originals', `${safeName(ref, 'orig')}.json`), payload);
  }
  readOriginal(ref) { return this.readJSON(this.path('originals', `${safeName(ref, 'orig')}.json`), null); }
  memoryFile(scopeKey) { return this.path('memory', `${safeName(scopeKey, 'memory')}.jsonl`); }
  appendMemory(scopeKey, record) {
    this.ensure();
    appendFileSync(this.memoryFile(scopeKey), `${JSON.stringify(record)}\n`);
    this.memoryVersions.set(scopeKey, (this.memoryVersions.get(scopeKey) ?? 0) + 1);
  }
  memoryVersion(scopeKey) { return this.memoryVersions.get(scopeKey) ?? 0; }
  readMemory(scopeKey) {
    try {
      const text = readFileSync(this.memoryFile(scopeKey), 'utf8');
      const out = [];
      for (const line of text.split('\n')) { if (!line.trim()) continue; const r = safeParse(line, null); if (r && typeof r === 'object') out.push(r); }
      return out;
    } catch { return []; }
  }
  listMemoryFiles() {
    try { return readdirSync(this.path('memory')).filter((n) => n.endsWith('.jsonl')).map((n) => this.path('memory', n)); } catch { return []; }
  }
  removeTmp(file) { try { unlinkSync(file); } catch { /* ignore */ } }
  /** 用量索引读写（schemaVersion 2 顶层契约）。 */
  readUsageIndex() {
    const idx = this.readJSON(this.path('usage', 'index.json'), null);
    if (!idx || idx.schemaVersion !== 2 || typeof idx.files !== 'object') return { schemaVersion: 2, files: {}, live: [] };
    return { schemaVersion: 2, files: idx.files, live: Array.isArray(idx.live) ? idx.live : [] };
  }
  writeUsageIndex(index) { this.writeJSON(this.path('usage', 'index.json'), { schemaVersion: 2, files: index.files ?? {}, live: index.live ?? [], updatedAt: Date.now() }); }
  readMeta(name, fallback = null) { return this.readJSON(this.path(`${safeName(name)}.json`), fallback); }
  writeMeta(name, value) { this.writeJSON(this.path(`${safeName(name)}.json`), value); }
  digest(file) {
    try { return sha256(readFileSync(file)); } catch { return null; }
  }
  schemas() { return { ...SCHEMA }; }
}
