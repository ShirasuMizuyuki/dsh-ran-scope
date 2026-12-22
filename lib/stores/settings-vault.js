import * as nodeFs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { migrateConfig, validateConfig, defaultConfig, SCHEMA } from './schema.js';
import { safeParse } from '../core/json.js';
import { RanScopeError } from '../core/errors.js';

export const VAULT_SCHEMA_VERSION = 1;
export const SECRETS_SCHEMA_VERSION = 2;

const CONFIG_BACKUP_RE = /^config-\d{8}-\d{6}-\d+(?:-\d+)?\.json$/;
const SECRETS_BACKUP_RE = /^secrets-\d{8}-\d{6}-\d+(?:-\d+)?\.json$/;
const MIGRATION_BACKUP_RE = /^(?:config\.v\d+\.backup|secrets\.v1\.backup)\.json$/;
const CORRUPT_RE = /^(?:config|secrets)\.corrupt-.*\.json$/;
const LEGACY_CONFIG_ACTIVE = new Set(['config.json']);
const LEGACY_BACKUP_NAMES = new Set(['config.backup.json', 'config.v3.backup.json', 'config.v4.backup.json', 'secrets.v1.backup.json']);
const LEGACY_ALLOW_RE = /^(?:config\.backup\.json|config\.v\d+\.backup\.json|secrets\.v1\.backup\.json|config\.corrupt-.*\.json|secrets\.corrupt-.*\.json|config\.json|secrets\.json|.*\.pre-cleanup)$/;
const PROVIDER_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;

const pad = (n, len = 2) => String(n).padStart(len, '0');
export const fileStamp = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};
const logStamp = (ms) => `${fileStamp(ms)}-${pad(new Date(ms).getMilliseconds(), 3)}`;
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function validateConfigText(text) {
  const raw = safeParse(text, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const migrated = migrateConfig(raw);
  if (migrated.invalid) return null;
  const checked = validateConfig(migrated.config, { allowUnconfiguredVector: true });
  if (!checked.ok) return null;
  return { config: migrated.config, raw, from: migrated.from, migrated: migrated.migrated };
}

function normalizeSecrets(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = {};
  if (raw.schemaVersion === 2 && raw.keys && typeof raw.keys === 'object' && !Array.isArray(raw.keys)) {
    for (const [provider, value] of Object.entries(raw.keys)) {
      if (!PROVIDER_KEY_RE.test(provider) || typeof value !== 'string' || value.trim() === '') continue;
      keys[provider] = value.trim();
    }
    return { schemaVersion: SECRETS_SCHEMA_VERSION, keys };
  }
  if (raw.schemaVersion === 1 && typeof raw.deepseekApiKey === 'string') {
    const key = raw.deepseekApiKey.trim();
    if (key !== '') keys.deepseek = key;
    return { schemaVersion: SECRETS_SCHEMA_VERSION, keys, migratedFromV1: true };
  }
  return null;
}

function defaultFsOps() {
  return {
    mkdirSync: nodeFs.mkdirSync, existsSync: nodeFs.existsSync, readFileSync: nodeFs.readFileSync,
    writeFileSync: nodeFs.writeFileSync, openSync: nodeFs.openSync, closeSync: nodeFs.closeSync,
    fsyncSync: nodeFs.fsyncSync, renameSync: nodeFs.renameSync, chmodSync: nodeFs.chmodSync,
    statSync: nodeFs.statSync, lstatSync: nodeFs.lstatSync, readdirSync: nodeFs.readdirSync,
    unlinkSync: nodeFs.unlinkSync,
  };
}

/**
 * 设置保险库：持久配置/密钥 + 轮换备份 + 外部镜像 + 旧路径迁移 + 损坏恢复。
 * 目录严格由注入的 dshHome / homeDir 派生，便于隔离测试。
 */
export class SettingsVault {
  constructor({ dshHome, homeDir = homedir(), logger, now = () => Date.now(), fsOps } = {}) {
    if (!dshHome) throw new Error('settings vault requires dshHome');
    this.fs = { ...defaultFsOps(), ...(fsOps ?? {}) };
    this.dshHome = String(dshHome);
    this.homeDir = String(homeDir);
    this.logger = logger;
    this.now = now;
    this.vaultDir = join(this.dshHome, 'storages', 'dsh-ran-scope', 'settings');
    this.backupDir = join(this.vaultDir, 'backups');
    this.mirrorDir = join(this.homeDir, '.dsh-ran-scope-backup', 'settings');
    this.mirrorBackupDir = join(this.mirrorDir, 'backups');
    this.legacyDir = join(this.dshHome, 'cache', 'dsh-ran-scope', 'v2');
    this.warnings = [];
    this.lastSource = 'default';
    this.lastRecovered = false;
  }

  configFile(dir = this.vaultDir) { return join(dir, 'config.json'); }
  secretsFile(dir = this.vaultDir) { return join(dir, 'secrets.json'); }
  manifestFile(dir = this.vaultDir) { return join(dir, 'manifest.json'); }

  warn(message) {
    const text = String(message);
    if (!this.warnings.includes(text)) {
      this.warnings.push(text);
      this.logger?.warn?.(`ranscope vault: ${text}`);
    }
  }

  chmodSafe(path, mode) { try { this.fs.chmodSync(path, mode); } catch { /* Windows 无 mode */ } }

  ensureDir(dir) {
    this.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.chmodSafe(dir, 0o700);
  }

  ensure() {
    this.ensureDir(this.vaultDir);
    this.ensureDir(this.backupDir);
  }

  fsyncDir(dir) {
    let fd;
    try {
      fd = this.fs.openSync(dir, 'r');
      this.fs.fsyncSync(fd);
    } catch { /* 目录 fsync 在部分平台不可用 */ } finally {
      if (fd !== undefined) { try { this.fs.closeSync(fd); } catch { /* ignore */ } }
    }
  }

  atomicWrite(file, text, mode = 0o600) {
    const dir = dirname(file);
    this.ensureDir(dir);
    const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    let fd;
    try {
      fd = this.fs.openSync(tmp, 'w', mode);
      this.fs.writeFileSync(fd, text);
      this.fs.fsyncSync(fd);
      this.fs.closeSync(fd);
      fd = undefined;
      this.chmodSafe(tmp, mode);
      this.fs.renameSync(tmp, file);
      this.chmodSafe(file, mode);
      this.fsyncDir(dir);
    } catch (error) {
      if (fd !== undefined) { try { this.fs.closeSync(fd); } catch { /* ignore */ } }
      try { this.fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw error;
    }
  }

  readText(file) {
    try { return this.fs.readFileSync(file, 'utf8'); } catch { return null; }
  }

  readManifest(dir = this.vaultDir) {
    const text = this.readText(this.manifestFile(dir));
    const raw = text ? safeParse(text, null) : null;
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== VAULT_SCHEMA_VERSION) return null;
    return {
      schemaVersion: VAULT_SCHEMA_VERSION,
      revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
      configHash: typeof raw.configHash === 'string' ? raw.configHash : '',
      secretsHash: typeof raw.secretsHash === 'string' ? raw.secretsHash : '',
      lastSavedAt: Number.isFinite(raw.lastSavedAt) ? raw.lastSavedAt : 0,
    };
  }

  writeManifest(manifest, dir = this.vaultDir) {
    this.atomicWrite(this.manifestFile(dir), JSON.stringify(manifest, null, 2), 0o600);
  }

  renameCorrupt(dir, name, prefix) {
    const file = join(dir, name);
    const target = join(dir, `${prefix}.corrupt-${fileStamp(this.now())}-${randomBytes(2).toString('hex')}.json`);
    try {
      if (this.fs.existsSync(file)) this.fs.renameSync(file, target);
      return target;
    } catch (error) {
      this.warn(`损坏文件留证失败：${error?.message ?? error}`);
      return null;
    }
  }

  legacyCandidates() {
    return ['config.json', 'config.backup.json', 'config.v4.backup.json', 'config.v3.backup.json']
      .map((name) => join(this.legacyDir, name));
  }

  parseAndValidateSecretsText(text) {
    const raw = text ? safeParse(text, null) : null;
    const normalized = normalizeSecrets(raw);
    if (!normalized) return null;
    return normalized;
  }

  /** 按顺序尝试最近合法备份、镜像、旧路径。返回 { config, source, text } 或 null。 */
  recoverConfig() {
    const candidates = [];
    const pushDir = (kind, dir) => {
      let names = [];
      try { names = this.fs.readdirSync(dir); } catch { return; }
      const backups = names.filter((n) => CONFIG_BACKUP_RE.test(n))
        .map((n) => {
          const file = join(dir, n);
          let st = null;
          try { st = this.fs.lstatSync(file); } catch { /* ignore */ }
          return { file, name: n, mtimeMs: st?.mtimeMs ?? 0, link: Boolean(st?.isSymbolicLink?.()) };
        })
        .filter((x) => !x.link)
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      for (const b of backups) candidates.push({ source: `${kind}-backup`, file: b.file, kind });
    };
    pushDir('vault', this.backupDir);
    candidates.push({ source: 'mirror', file: this.configFile(this.mirrorDir), kind: 'mirror' });
    pushDir('mirror', this.mirrorBackupDir);
    for (const file of this.legacyCandidates()) candidates.push({ source: 'legacy', file, kind: 'legacy' });
    for (const candidate of candidates) {
      const text = this.readText(candidate.file);
      if (!text) continue;
      const parsed = validateConfigText(text);
      if (!parsed) continue;
      return { config: parsed.config, text: JSON.stringify(parsed.config, null, 2), source: candidate.source, file: candidate.file, migrated: parsed.migrated };
    }
    return null;
  }

  /** 用给定配置文本写主保险库 + manifest + 镜像，不生成备份（用于首次迁移/恢复）。 */
  adoptConfig(config, { revision = 1, source = 'migrate' } = {}) {
    this.ensure();
    const text = JSON.stringify(config, null, 2);
    this.atomicWrite(this.configFile(), text, 0o600);
    const existingSecrets = this.readText(this.secretsFile());
    const manifest = {
      schemaVersion: VAULT_SCHEMA_VERSION, revision, updatedAt: this.now(),
      configHash: sha256(text), secretsHash: existingSecrets ? sha256(existingSecrets) : '',
      lastSavedAt: this.now(),
    };
    this.writeManifest(manifest);
    this.syncMirror(config, manifest, { allowOlderMirror: true });
    this.lastSource = source;
    return { config, manifest };
  }

  /** 启动加载配置：合法主文件 → 最近合法备份 → 镜像 → 旧路径 → 默认（带警告）。 */
  loadConfig() {
    this.ensure();
    const primaryText = this.readText(this.configFile());
    const manifest = this.readManifest();
    if (primaryText !== null) {
      const parsed = validateConfigText(primaryText);
      if (parsed && manifest && manifest.configHash && manifest.configHash !== sha256(primaryText)) {
        this.warn('主配置 hash 与 manifest 不符，已回退到最近合法备份');
        this.renameCorrupt(this.vaultDir, 'config.json', 'config');
      } else if (parsed) {
        const cfg = parsed.config;
        if (parsed.migrated) {
          const backupFile = this.writeMigrationBackup('config', primaryText, parsed.from ?? '4');
          this.adoptConfig(cfg, { revision: (manifest?.revision ?? 0) + 1, source: 'migrate-config' });
          if (backupFile) this.lastSource = `migrate-v${parsed.from}`;
        } else if (!manifest) {
          const m = { schemaVersion: VAULT_SCHEMA_VERSION, revision: 1, updatedAt: this.now(), configHash: sha256(primaryText), secretsHash: '', lastSavedAt: 0 };
          this.writeManifest(m);
          this.syncMirror(cfg, m, { allowOlderMirror: true });
        } else {
          this.checkMirrorFreshness(manifest, cfg);
        }
        this.lastRecovered = false;
        return cfg;
      } else {
        this.warn('主配置损坏，已保留损坏文件并尝试恢复');
        if (primaryText !== null) this.renameCorrupt(this.vaultDir, 'config.json', 'config');
      }
    }
    if (!primaryText && manifest) this.warn('主配置文件缺失，尝试从备份恢复');

    const recovered = this.recoverConfig();
    if (recovered) {
      const cfg = recovered.config;
      const revision = (this.readManifest()?.revision ?? 0) + 1;
      if (recovered.source === 'legacy') {
        const legacyRaw = safeParse(this.readText(recovered.file), null);
        if (legacyRaw && (legacyRaw.version === 4 || legacyRaw.version === 3)) {
          const b = this.writeMigrationBackup('config', JSON.stringify(legacyRaw, null, 2), String(legacyRaw.version));
          if (b) this.lastSource = `migrate-v${legacyRaw.version}`;
        }
      }
      this.adoptConfig(cfg, { revision, source: recovered.source });
      this.lastRecovered = true;
      this.warn(`配置已从${recovered.source === 'legacy' ? '旧路径' : (recovered.source === 'mirror' ? '镜像' : '备份')}恢复`);
      return cfg;
    }

    // 旧 cache/config.json 可能存在但损坏：留证，再使用默认配置。
    const legacyFile = this.configFile(this.legacyDir);
    if (this.readText(legacyFile) !== null) this.renameCorrupt(this.legacyDir, 'config.json', 'config');
    const cfg = defaultConfig();
    if (primaryText === null && !manifest) this.warn('未找到合法配置，已生成默认配置');
    this.adoptConfig(cfg, { revision: (this.readManifest()?.revision ?? 0) + 1, source: 'default' });
    this.lastRecovered = true;
    return cfg;
  }

  checkMirrorFreshness(manifest, cfg) {
    const mirrorManifest = this.readManifest(this.mirrorDir);
    if (mirrorManifest && mirrorManifest.revision > manifest.revision) {
      this.warn('镜像备份比主保险库更新，已保留主保险库（不自动反向覆盖）');
      return;
    }
    const mirrorText = this.readText(this.configFile(this.mirrorDir));
    const mirrorValid = mirrorText !== null && validateConfigText(mirrorText) !== null
      && (!mirrorManifest || !mirrorManifest.configHash || mirrorManifest.configHash === sha256(mirrorText));
    if (!mirrorValid && cfg?.storage?.mirrorBackup !== false) {
      try {
        this.atomicWrite(this.configFile(this.mirrorDir), JSON.stringify(cfg, null, 2), 0o600);
        this.writeManifest({ ...manifest, secretsHash: this.readText(this.secretsFile(this.mirrorDir)) ? this.readManifest(this.mirrorDir)?.secretsHash ?? manifest.secretsHash : manifest.secretsHash }, this.mirrorDir);
      } catch (error) { this.warn(`镜像缺失补写失败：${error?.message ?? error}`); }
    }
  }

  writeMigrationBackup(kind, text, fromVersion) {
    try {
      this.ensure();
      const name = kind === 'config' ? `config.v${fromVersion}.backup.json` : `secrets.v${fromVersion}.backup.json`;
      const file = join(this.backupDir, name);
      if (!this.fs.existsSync(file)) this.atomicWrite(file, text, 0o600);
      // 镜像目录中保留同名迁移备份，便于外部恢复。
      try {
        const currentCfg = validateConfigText(this.readText(this.configFile()) ?? '')?.config;
        if (currentCfg?.storage?.mirrorBackup !== false) {
          this.ensureDir(this.mirrorBackupDir);
          const mirrorFile = join(this.mirrorBackupDir, name);
          if (!this.fs.existsSync(mirrorFile)) this.atomicWrite(mirrorFile, text, 0o600);
        }
      } catch { /* non-critical */ }
      return file;
    } catch (error) { this.warn(`迁移备份写入失败：${error?.message ?? error}`); return null; }
  }

  backupName(kind, revision, at = this.now()) {
    this.ensure();
    const base = `${kind}-${fileStamp(at)}-${revision}`;
    let name = `${base}.json`;
    let n = 2;
    while (this.fs.existsSync(join(this.backupDir, name))) { name = `${base}-${n}.json`; n += 1; }
    return join(this.backupDir, name);
  }

  writeBackup(kind, text, revision) {
    if (typeof text !== 'string' || text === '') return null;
    const target = this.backupName(kind, revision);
    this.atomicWrite(target, text, 0o600);
    return target;
  }

  rotateBackups(keep, dir = this.backupDir) {
    const keepN = Math.max(1, Number.isInteger(keep) ? keep : 5);
    let names = [];
    try { names = this.fs.readdirSync(dir); } catch { return; }
    for (const [kind, re] of [['config', CONFIG_BACKUP_RE], ['secrets', SECRETS_BACKUP_RE]]) {
      const entries = names.filter((n) => re.test(n)).map((n) => {
        const file = join(dir, n);
        let st = null;
        try { st = this.fs.lstatSync(file); } catch { /* ignore */ }
        return { file, name: n, mtimeMs: st?.mtimeMs ?? 0, link: Boolean(st?.isSymbolicLink?.()), dir: Boolean(st?.isDirectory?.()) };
      }).filter((e) => !e.link && !e.dir).sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      for (const entry of entries.slice(keepN)) {
        try { this.fs.unlinkSync(entry.file); } catch (error) { this.warn(`旧备份轮换失败：${error?.message ?? error}`); }
      }
    }
  }

  syncMirror(config, manifest, { allowOlderMirror = false } = {}) {
    if (config?.storage?.mirrorBackup === false) return { status: 'disabled' };
    try {
      this.ensureDir(this.mirrorDir);
      this.ensureDir(this.mirrorBackupDir);
      const mirrorManifest = this.readManifest(this.mirrorDir);
      if (!allowOlderMirror && mirrorManifest && mirrorManifest.revision > manifest.revision) return { status: 'stale' };
      const configText = this.readText(this.configFile()) ?? JSON.stringify(config, null, 2);
      this.atomicWrite(this.configFile(this.mirrorDir), configText, 0o600);
      const secretsText = this.readText(this.secretsFile());
      if (secretsText !== null) this.atomicWrite(this.secretsFile(this.mirrorDir), secretsText, 0o600);
      this.writeManifest(manifest, this.mirrorDir);
      // 同步现有轮换备份（只复制合法普通文件）。
      let names = [];
      try { names = this.fs.readdirSync(this.backupDir); } catch { /* ignore */ }
      for (const name of names) {
        if (!(CONFIG_BACKUP_RE.test(name) || SECRETS_BACKUP_RE.test(name) || MIGRATION_BACKUP_RE.test(name))) continue;
        const src = join(this.backupDir, name); const dst = join(this.mirrorBackupDir, name);
        try {
          const st = this.fs.lstatSync(src);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (!this.fs.existsSync(dst)) this.atomicWrite(dst, this.fs.readFileSync(src, 'utf8'), 0o600);
        } catch { /* ignore */ }
      }
      this.rotateBackups(config?.storage?.backupKeep ?? 5, this.mirrorBackupDir);
      return { status: 'ok' };
    } catch (error) {
      this.warn(`镜像写入失败（主保险库已保存）：${error?.message ?? error}`);
      return { status: 'error' };
    }
  }

  /** 保存配置：校验 → 备份旧文件 → 原子写 → manifest → 轮换 → 镜像。 */
  saveConfig(config, { revisionBump = true } = {}) {
    const checked = validateConfig(config, { allowUnconfiguredVector: true });
    if (!checked.ok) throw new RanScopeError('RANSCOPE_CONFIG_INVALID', checked.errors.join('; '), { errors: checked.errors });
    this.ensure();
    const next = clone(config);
    next.version = SCHEMA.config;
    const text = JSON.stringify(next, null, 2);
    const oldText = this.readText(this.configFile());
    const oldManifest = this.readManifest();
    const oldRevision = oldManifest?.revision ?? 0;
    const revision = revisionBump ? oldRevision + 1 : Math.max(1, oldRevision);
    let backupFile = null;
    if (oldText !== null) {
      const oldValid = validateConfigText(oldText);
      if (oldValid) backupFile = this.writeBackup('config', oldText, oldRevision || revision);
    }
    try {
      this.atomicWrite(this.configFile(), text, 0o600);
      const secretsText = this.readText(this.secretsFile());
      const manifest = {
        schemaVersion: VAULT_SCHEMA_VERSION, revision, updatedAt: this.now(),
        configHash: sha256(text), secretsHash: secretsText ? sha256(secretsText) : '',
        lastSavedAt: this.now(),
      };
      this.writeManifest(manifest);
      this.rotateBackups(next.storage?.backupKeep ?? 5);
      this.syncMirror(next, manifest);
      this.lastRecovered = false;
      return { config: next, manifest, backupFile };
    } catch (error) {
      // 回滚主配置，保留旧 manifest，避免半截状态。
      try {
        if (oldText !== null) this.atomicWrite(this.configFile(), oldText, 0o600);
        else { try { this.fs.unlinkSync(this.configFile()); } catch { /* ignore */ } }
      } catch { /* ignore */ }
      throw error;
    }
  }

  /** 立即生成配置 + 密钥备份（不含任何明文到日志）。 */
  backupNow() {
    this.ensure();
    const created = [];
    const configText = this.readText(this.configFile());
    const secretsText = this.readText(this.secretsFile());
    const manifest = this.readManifest();
    const rev = manifest?.revision ?? 0;
    if (configText !== null) {
      const file = this.writeBackup('config', configText, rev);
      if (file) created.push({ kind: 'config', name: basename(file), bytes: Buffer.byteLength(configText) });
    }
    if (secretsText !== null) {
      const file = this.writeBackup('secrets', secretsText, rev);
      if (file) created.push({ kind: 'secrets', name: basename(file), bytes: Buffer.byteLength(secretsText) });
    }
    const cfgText = this.readText(this.configFile());
    const cfg = cfgText !== null ? validateConfigText(cfgText)?.config : null;
    const keep = cfg?.storage?.backupKeep ?? 5;
    this.rotateBackups(keep);
    try {
      this.syncMirror(cfg ?? defaultConfig(), manifest ?? {
        schemaVersion: 1, revision: rev, updatedAt: this.now(), configHash: configText ? sha256(configText) : '',
        secretsHash: secretsText ? sha256(secretsText) : '', lastSavedAt: this.now(),
      }, { allowOlderMirror: true });
    } catch { /* mirror best-effort */ }
    return { ok: true, created, createdCount: created.length };
  }

  // ---------- secrets v2 ----------

  recoverSecrets() {
    const candidates = [];
    const pushDir = (kind, dir) => {
      let names = [];
      try { names = this.fs.readdirSync(dir); } catch { return; }
      const list = names.filter((n) => SECRETS_BACKUP_RE.test(n) || n === 'secrets.v1.backup.json')
        .map((n) => {
          const file = join(dir, n); let st = null;
          try { st = this.fs.lstatSync(file); } catch { /* ignore */ }
          return { file, name: n, mtimeMs: st?.mtimeMs ?? 0, link: Boolean(st?.isSymbolicLink?.()) };
        }).filter((x) => !x.link)
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      for (const b of list) candidates.push({ source: `${kind}-backup`, file: b.file });
    };
    pushDir('vault', this.backupDir);
    candidates.push({ source: 'mirror', file: this.secretsFile(this.mirrorDir) });
    pushDir('mirror', this.mirrorBackupDir);
    candidates.push({ source: 'legacy', file: this.secretsFile(this.legacyDir) });
    for (const candidate of candidates) {
      const text = this.readText(candidate.file);
      if (!text) continue;
      const parsed = this.parseAndValidateSecretsText(text);
      if (!parsed) continue;
      return { secrets: parsed, source: candidate.source, file: candidate.file, migratedFromV1: parsed.migratedFromV1 === true, text };
    }
    return null;
  }

  adoptSecrets(secrets, { source = 'migrate', revision } = {}) {
    this.ensure();
    const clean = { schemaVersion: SECRETS_SCHEMA_VERSION, keys: { ...(secrets?.keys ?? {}) } };
    const text = JSON.stringify(clean, null, 2);
    this.atomicWrite(this.secretsFile(), text, 0o600);
    const manifest = this.readManifest() ?? { schemaVersion: VAULT_SCHEMA_VERSION, revision: revision ?? 1, updatedAt: this.now(), configHash: '', secretsHash: '', lastSavedAt: this.now() };
    manifest.secretsHash = sha256(text);
    manifest.updatedAt = this.now();
    if (revision !== undefined) manifest.revision = Math.max(manifest.revision, revision);
    this.writeManifest(manifest);
    const configText = this.readText(this.configFile());
    let config = null;
    try { config = JSON.parse(configText ?? 'null'); } catch { /* ignore */ }
    if (config) this.syncMirror(config, manifest, { allowOlderMirror: true });
    else { try { this.ensureDir(this.mirrorDir); this.atomicWrite(this.secretsFile(this.mirrorDir), text, 0o600); this.writeManifest(manifest, this.mirrorDir); } catch { /* ignore */ } }
    return clean;
  }

  loadSecrets() {
    this.ensure();
    const primaryText = this.readText(this.secretsFile());
    const manifest = this.readManifest();
    if (primaryText !== null) {
      const parsed = this.parseAndValidateSecretsText(primaryText);
      const hashMismatch = parsed && manifest && manifest.secretsHash && manifest.secretsHash !== sha256(primaryText);
      if (parsed && !hashMismatch) {
        if (parsed.migratedFromV1) {
          try { this.writeMigrationBackup('secrets', primaryText, '1'); } catch { /* ignore */ }
          this.adoptSecrets(parsed, { source: 'migrate-secrets', revision: (manifest?.revision ?? 0) + 1 });
        }
        return parsed;
      }
      this.warn(hashMismatch ? '密钥文件 hash 与 manifest 不符，尝试从备份恢复' : '密钥文件损坏，已留证并尝试恢复');
      if (primaryText !== null) this.renameCorrupt(this.vaultDir, 'secrets.json', 'secrets');
    }
    const recovered = this.recoverSecrets();
    if (recovered) {
      if (recovered.migratedFromV1) {
        const parsedRaw = safeParse(recovered.text, null);
        if (parsedRaw?.schemaVersion === 1) this.writeMigrationBackup('secrets', recovered.text, '1');
      }
      const rev = (this.readManifest()?.revision ?? 0) + 1;
      const clean = this.adoptSecrets(recovered.secrets, { source: recovered.source, revision: rev });
      this.warn(`密钥已从${recovered.source === 'legacy' ? '旧路径' : (recovered.source === 'mirror' ? '镜像' : '备份')}恢复`);
      return clean;
    }
    const empty = { schemaVersion: SECRETS_SCHEMA_VERSION, keys: {} };
    if (primaryText === null && this.readText(this.secretsFile(this.mirrorDir)) === null) {
      // 首次运行不主动写空 secrets 文件；返回空结构即可。
      return empty;
    }
    return this.adoptSecrets(empty, { source: 'default', revision: (this.readManifest()?.revision ?? 0) + 1 });
  }

  saveSecrets(secrets) {
    this.ensure();
    const clean = { schemaVersion: SECRETS_SCHEMA_VERSION, keys: {} };
    for (const [provider, value] of Object.entries(secrets?.keys ?? {})) {
      if (!PROVIDER_KEY_RE.test(provider) || typeof value !== 'string' || value.trim() === '') continue;
      clean.keys[provider] = value.trim();
    }
    const text = JSON.stringify(clean, null, 2);
    const oldText = this.readText(this.secretsFile());
    const oldManifest = this.readManifest();
    const oldRevision = oldManifest?.revision ?? 0;
    const revision = oldRevision + 1;
    if (oldText !== null && this.parseAndValidateSecretsText(oldText)) this.writeBackup('secrets', oldText, oldRevision || revision);
    try {
      this.atomicWrite(this.secretsFile(), text, 0o600);
      const configText = this.readText(this.configFile());
      const manifest = {
        schemaVersion: VAULT_SCHEMA_VERSION, revision, updatedAt: this.now(),
        configHash: configText ? sha256(configText) : (oldManifest?.configHash ?? ''),
        secretsHash: sha256(text), lastSavedAt: this.now(),
      };
      this.writeManifest(manifest);
      const cfg = validateConfigText(configText ?? '')?.config ?? defaultConfig();
      this.rotateBackups(cfg.storage?.backupKeep ?? 5);
      this.syncMirror(cfg, manifest);
      return { secrets: clean, manifest };
    } catch (error) {
      try {
        if (oldText !== null) this.atomicWrite(this.secretsFile(), oldText, 0o600);
        else { try { this.fs.unlinkSync(this.secretsFile()); } catch { /* ignore */ } }
      } catch { /* ignore */ }
      throw error;
    }
  }

  // ---------- 备份盘点 / 清理 / 恢复 ----------

  entriesIn(dir, { pattern, scope, kind }) {
    let names = [];
    try { names = this.fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names) {
      if (pattern && !pattern.test(name)) continue;
      const file = join(dir, name);
      let st = null;
      try { st = this.fs.lstatSync(file); } catch { continue; }
      out.push({
        id: `${kind}:${scope}:${name}`, kind, scope, name, path: file,
        bytes: st.isSymbolicLink() ? 0 : (Number(st.size) || 0),
        mtimeMs: Number(st.mtimeMs) || 0,
        symlink: Boolean(st.isSymbolicLink()), directory: Boolean(st.isDirectory()),
      });
    }
    return out;
  }

  inventoryBackups({ keep } = {}) {
    const cfgText = this.readText(this.configFile());
    const cfg = validateConfigText(cfgText ?? '')?.config ?? null;
    const backupKeep = Math.max(1, Math.min(20, Number.isInteger(keep) ? keep : (cfg?.storage?.backupKeep ?? 5)));
    const items = [];
    const risky = [];
    const consider = (entry, isKept, reason) => {
      if (entry.symlink || entry.directory) {
        risky.push({ id: entry.id, target: entry.name, reason: entry.symlink ? '符号链接，跳过' : '目录，跳过' });
        items.push({ ...entry, keep: true, deletable: false, reason: entry.symlink ? '符号链接，跳过' : '目录，跳过' });
        return;
      }
      items.push({ ...entry, keep: isKept, deletable: !isKept, reason });
    };
    // 保险库轮换备份
    for (const [kind, re] of [['config-backup', CONFIG_BACKUP_RE], ['secrets-backup', SECRETS_BACKUP_RE]]) {
      const list = this.entriesIn(this.backupDir, { pattern: re, scope: 'vault', kind })
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      list.forEach((entry, idx) => consider(entry, idx < backupKeep, idx < backupKeep ? '最新备份保留' : '超过保留数量'));
    }
    // 迁移备份（默认保留，用于回滚）
    for (const entry of this.entriesIn(this.backupDir, { pattern: MIGRATION_BACKUP_RE, scope: 'vault', kind: 'migration-backup' })) {
      consider(entry, true, '迁移备份保留（回滚用）');
    }
    // 镜像轮换备份
    for (const [kind, re] of [['config-backup', CONFIG_BACKUP_RE], ['secrets-backup', SECRETS_BACKUP_RE]]) {
      const list = this.entriesIn(this.mirrorBackupDir, { pattern: re, scope: 'mirror', kind })
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      list.forEach((entry, idx) => consider(entry, idx < backupKeep, idx < backupKeep ? '镜像最新备份保留' : '镜像超过保留数量'));
    }
    for (const entry of this.entriesIn(this.mirrorBackupDir, { pattern: MIGRATION_BACKUP_RE, scope: 'mirror', kind: 'migration-backup' })) {
      consider(entry, true, '镜像迁移备份保留');
    }
    // 旧路径遗留：仅在保险库主配置合法时允许清理旧 active 文件
    const vaultReady = cfg !== null;
    const vaultSecretsText = this.readText(this.secretsFile());
    const vaultSecretsReady = vaultSecretsText !== null && this.parseAndValidateSecretsText(vaultSecretsText) !== null;
    const legacyList = this.entriesIn(this.legacyDir, { pattern: LEGACY_ALLOW_RE, scope: 'legacy', kind: 'legacy' });
    for (const entry of legacyList) {
      const kind = LEGACY_CONFIG_ACTIVE.has(entry.name) || entry.name === 'secrets.json' ? 'legacy-active' : (entry.name.includes('pre-cleanup') ? 'legacy-pre-cleanup' : 'legacy-backup');
      const item = { ...entry, kind };
      if (!vaultReady && (entry.name === 'config.json' || entry.name === 'secrets.json')) consider(item, true, '保险库尚未就绪，保留旧路径');
      else if (/^secrets/.test(entry.name) && !vaultSecretsReady) consider(item, true, '密钥尚未迁移到保险库，保留旧路径');
      else consider(item, false, '旧路径遗留');
    }
    // 损坏留证文件：每个位置保留最新 1 个
    for (const dir of [this.vaultDir, this.mirrorDir, this.legacyDir]) {
      const scope = dir === this.vaultDir ? 'vault' : (dir === this.mirrorDir ? 'mirror' : 'legacy');
      const list = this.entriesIn(dir, { pattern: CORRUPT_RE, scope, kind: 'corrupt' })
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      list.forEach((entry, idx) => consider(entry, idx === 0, idx === 0 ? '最新损坏留证保留' : '旧损坏留证'));
    }
    const deletableItems = items.filter((i) => i.deletable);
    const activeNames = new Set(['config.json', 'secrets.json', 'manifest.json']);
    const safeItems = items.filter((i) => !(i.scope === 'vault' && activeNames.has(i.name)));
    return {
      schemaVersion: VAULT_SCHEMA_VERSION, generatedAt: this.now(), keep: backupKeep,
      dryRun: true,
      items: safeItems,
      risky,
      totals: {
        count: safeItems.length, bytes: safeItems.reduce((n, i) => n + i.bytes, 0),
        deletableCount: deletableItems.length, deletableBytes: deletableItems.reduce((n, i) => n + i.bytes, 0),
        legacyCount: safeItems.filter((i) => i.scope === 'legacy').length,
        backupCount: safeItems.filter((i) => i.kind === 'config-backup' || i.kind === 'secrets-backup' || i.kind === 'migration-backup').length,
        backupBytes: safeItems.filter((i) => i.kind === 'config-backup' || i.kind === 'secrets-backup' || i.kind === 'migration-backup').reduce((n, i) => n + i.bytes, 0),
      },
    };
  }

  cleanBackups({ keep, apply = false, confirm = false } = {}) {
    const inventory = this.inventoryBackups({ keep });
    if (apply !== true) return { ok: true, applied: false, dryRun: true, ...inventory };
    if (confirm !== true) throw new RanScopeError('RANSCOPE_CONFIRM_REQUIRED', '清理旧备份需要 confirm:true');
    const removed = [];
    let freedBytes = 0;
    const errors = [];
    for (const item of inventory.items) {
      if (!item.deletable || item.keep) continue;
      // 只删白名单目录 + 白名单文件名内的普通文件。
      const allowedDir = item.kind === 'corrupt'
        ? (item.scope === 'vault' ? this.vaultDir : (item.scope === 'mirror' ? this.mirrorDir : this.legacyDir))
        : (item.scope === 'legacy' ? this.legacyDir : (item.scope === 'vault' ? this.backupDir : this.mirrorBackupDir));
      if (!item.path.startsWith(`${allowedDir}/`) && dirname(item.path) !== allowedDir) continue;
      if (item.symlink) continue;
      try {
        const st = this.fs.lstatSync(item.path);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        this.fs.unlinkSync(item.path);
        removed.push({ id: item.id, kind: item.kind, scope: item.scope, name: item.name, bytes: item.bytes });
        freedBytes += item.bytes;
      } catch (error) { errors.push({ id: item.id, message: error?.message ?? String(error) }); }
    }
    const at = this.now();
    let logFile = '';
    try {
      const cacheDir = join(this.dshHome, 'cache');
      this.ensureDir(cacheDir);
      const base = `dsh-ran-scope-backup-cleanup-${logStamp(at)}`;
      let name = `${base}.log`; let n = 2;
      while (this.fs.existsSync(join(cacheDir, name))) { name = `${base}-${n}.log`; n += 1; }
      logFile = join(cacheDir, name);
      const summary = {
        schemaVersion: 1, time: at, keep: inventory.keep, applied: true,
        removed: removed.map((r) => ({ kind: r.kind, scope: r.scope, name: r.name, bytes: r.bytes })),
        freedBytes, errors, risky: inventory.risky.map((r) => ({ target: r.target, reason: r.reason })),
      };
      this.atomicWrite(logFile, JSON.stringify(summary, null, 2), 0o600);
    } catch (error) {
      this.warn(`备份清理日志写入失败：${error?.message ?? error}`);
      logFile = '';
    }
    return { ok: true, applied: true, dryRun: false, keep: inventory.keep, removed, freedBytes, errors, risky: inventory.risky, logFile };
  }

  restoreBackup(backupId, { confirm = false, includeSecrets = false } = {}) {
    if (confirm !== true) throw new RanScopeError('RANSCOPE_CONFIRM_REQUIRED', '恢复备份需要 confirm:true');
    if (typeof backupId !== 'string' || backupId === '') throw new RanScopeError('RANSCOPE_BAD_BACKUP', 'backupId is required');
    const inventory = this.inventoryBackups();
    const item = inventory.items.find((i) => i.id === backupId);
    if (!item) throw new RanScopeError('RANSCOPE_NOT_FOUND', 'backup not found');
    if (item.symlink) throw new RanScopeError('RANSCOPE_RESIDUE_UNSAFE', '符号链接备份不可恢复');
    const text = this.readText(item.path);
    if (text === null) throw new RanScopeError('RANSCOPE_NOT_FOUND', 'backup file is unreadable');
    const isSecrets = item.kind === 'secrets-backup' || /^secrets/.test(item.name);
    if (isSecrets) {
      if (includeSecrets !== true) throw new RanScopeError('RANSCOPE_CONFIRM_REQUIRED', '恢复密钥备份需要 includeSecrets:true');
      const parsed = this.parseAndValidateSecretsText(text);
      if (!parsed) throw new RanScopeError('RANSCOPE_BACKUP_INVALID', '密钥备份内容无效');
      const saved = this.saveSecrets(parsed);
      return { ok: true, restored: { kind: 'secrets', name: item.name, source: item.scope }, manifest: saved.manifest };
    }
    const parsed = validateConfigText(text);
    if (!parsed) throw new RanScopeError('RANSCOPE_BACKUP_INVALID', '配置备份内容无效');
    const saved = this.saveConfig(parsed.config);
    return { ok: true, restored: { kind: 'config', name: item.name, source: item.scope }, manifest: saved.manifest };
  }

  mirrorStatus(config = null) {
    const cfg = config ?? validateConfigText(this.readText(this.configFile()) ?? '')?.config;
    if (cfg?.storage?.mirrorBackup === false) return 'disabled';
    const text = this.readText(this.configFile(this.mirrorDir));
    if (text === null) return 'missing';
    const parsed = validateConfigText(text);
    if (!parsed) return 'error';
    const manifest = this.readManifest(this.mirrorDir);
    if (manifest?.configHash && manifest.configHash !== sha256(text)) return 'error';
    return 'ok';
  }

  status(config = null) {
    const inventory = this.inventoryBackups();
    return {
      schemaVersion: VAULT_SCHEMA_VERSION,
      revision: this.readManifest()?.revision ?? 0,
      lastSavedAt: this.readManifest()?.lastSavedAt ?? 0,
      vaultDir: this.vaultDir,
      mirrorDir: this.mirrorDir,
      settingsVault: this.lastRecovered ? 'recovered' : (this.warnings.length ? 'warning' : 'ok'),
      mirrorStatus: this.mirrorStatus(config),
      backupCount: inventory.totals.backupCount,
      backupBytes: inventory.totals.backupBytes,
      legacyBackupCount: inventory.totals.legacyCount,
      legacyBackupBytes: inventory.items.filter((i) => i.scope === 'legacy').reduce((n, i) => n + i.bytes, 0),
      warnings: [...this.warnings],
    };
  }
}

export function createSettingsVault(options) { return new SettingsVault(options); }

export const VAULT_PATHS = {
  vaultDir: (dshHome) => join(dshHome, 'storages', 'dsh-ran-scope', 'settings'),
  mirrorDir: (homeDir) => join(homeDir, '.dsh-ran-scope-backup', 'settings'),
  legacyDir: (dshHome) => join(dshHome, 'cache', 'dsh-ran-scope', 'v2'),
};
