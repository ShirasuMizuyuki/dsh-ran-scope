import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { defaultConfig, SCHEMA, defaultDshHome } from './schema.js';
import { SettingsVault } from './settings-vault.js';
import { safeParse, sha256 } from '../core/json.js';
import { RanScopeError } from '../core/errors.js';

const safeName = (id, fallback = 'default') => {
  const text = String(id ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
  return text === '' || text === '.' || text === '..' ? fallback : text;
};

function inferDshHome(root) {
  const match = /^(.*?)[\\/]cache[\\/]dsh-ran-scope[\\/]v2$/.exec(String(root));
  return match ? match[1] : null;
}

/** v2 运行数据目录：sessions / usage / memory / tmp / originals；配置与密钥在持久设置保险库。 */
export class FileStore {
  constructor(root, logger, options = {}) {
    if (!root) throw new RanScopeError('RANSCOPE_STORAGE', 'storage root is required');
    this.root = root;
    this.logger = logger;
    this.locks = new Map();
    this.ready = false;
    this.sessionVersions = new Map();
    this.memoryVersions = new Map();
    this.configWarnings = [];
    this.vault = null;
    if (options.vault !== false) {
      const dshHome = options.dshHome ?? inferDshHome(root) ?? defaultDshHome();
      const homeDir = options.homeDir ?? process.env.HOME ?? homedir();
      try {
        this.vault = new SettingsVault({ dshHome, homeDir, logger, now: options.now, fsOps: options.fsOps });
      } catch (error) {
        logger?.warn?.(`ranscope settings vault init failed: ${error?.message ?? error}`);
        this.vault = null;
      }
    }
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
    if (this.vault) {
      try {
        const res = this.vault.backupNow();
        const created = res.created?.find((x) => x.kind === 'config');
        return created ? join(this.vault.backupDir, created.name) : null;
      } catch (error) { this.logger?.warn?.(`ranscope config backup failed: ${error.message}`); return null; }
    }
    try {
      const file = this.path('config.json');
      if (!existsSync(file)) return null;
      const target = this.path(name);
      this.atomicWrite(target, readFileSync(file, 'utf8'));
      return target;
    } catch (error) { this.logger?.warn?.(`ranscope config backup failed: ${error.message}`); return null; }
  }
  loadConfig() {
    if (this.vault) {
      try {
        const cfg = this.vault.loadConfig();
        this.configWarnings = [...this.vault.warnings];
        return cfg;
      } catch (error) {
        this.logger?.warn?.(`ranscope vault load failed, using defaults: ${error?.message ?? error}`);
        return defaultConfig();
      }
    }
    const file = this.path('config.json');
    if (!existsSync(file)) {
      const cfg = defaultConfig();
      try { this.writeJSON(file, cfg); } catch (error) { this.logger?.warn?.(`ranscope config write failed: ${error.message}`); }
      return cfg;
    }
    this.logger?.warn?.('ranscope settings vault unavailable; using defaults');
    return defaultConfig();
  }
  saveConfig(cfg, validationOptions = {}) {
    if (this.vault) {
      const saved = this.vault.saveConfig(cfg);
      this.configWarnings = [...this.vault.warnings];
      return saved;
    }
    throw new RanScopeError('RANSCOPE_STORAGE', 'settings vault is unavailable');
  }
  configMeta() {
    if (this.vault) {
      try {
        const status = this.vault.status();
        return {
          lastSavedAt: status.lastSavedAt ?? 0,
          vault: {
            settingsVault: status.settingsVault, mirrorStatus: status.mirrorStatus,
            backupCount: status.backupCount, backupBytes: status.backupBytes,
            legacyBackupCount: status.legacyBackupCount, revision: status.revision,
            warnings: status.warnings,
          },
        };
      } catch { /* fall through */ }
    }
    return this.readMeta('config-meta', {}) || {};
  }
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
  /** 用量索引读写（schemaVersion 3 顶层契约；旧索引强制重扫一次）。 */
  readUsageIndex() {
    const idx = this.readJSON(this.path('usage', 'index.json'), null);
    if (!idx || idx.schemaVersion !== 3 || typeof idx.files !== 'object') {
      return { schemaVersion: 3, files: {}, live: [], rescanRequired: true };
    }
    return { schemaVersion: 3, files: idx.files, live: Array.isArray(idx.live) ? idx.live : [], rescanRequired: false };
  }
  writeUsageIndex(index) {
    if (index?.rescanRequired) return;
    this.writeJSON(this.path('usage', 'index.json'), { schemaVersion: 3, files: index.files ?? {}, live: index.live ?? [], updatedAt: Date.now() });
  }
  readMeta(name, fallback = null) { return this.readJSON(this.path(`${safeName(name)}.json`), fallback); }
  writeMeta(name, value) { this.writeJSON(this.path(`${safeName(name)}.json`), value); }
  digest(file) {
    try { return sha256(readFileSync(file)); } catch { return null; }
  }
  schemas() { return { ...SCHEMA }; }
}
