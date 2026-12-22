import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { existsSync, readFileSync, statSync, writeFileSync, rmSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tempEnv, seedLegacy, silentLogger } from './helpers.mjs';
import { SettingsVault } from '../lib/stores/settings-vault.js';
import { create } from '../lib/api/v1.js';
import { FileStore } from '../lib/stores/file-store.js';
import { applyDsh } from '../lib/adapters/dsh/index.js';

function listFiles(dir) {
  const out = [];
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const full = join(dir, name);
    const st = nodeFs.lstatSync(full);
    out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size, link: st.isSymbolicLink() });
    if (st.isDirectory()) out.push(...listFiles(full));
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

test('U2 旧路径 v4/v1 迁移、权限、镜像与删除 cache 后恢复', () => {
  const env = tempEnv();
  seedLegacy(env);
  const now = () => 1700000000000;
  const vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  const cfg = vault.loadConfig();
  assert.equal(cfg.version, 5);
  assert.equal(cfg.storage.backupKeep, 5);
  assert.equal(cfg.storage.mirrorBackup, true);
  assert.equal(cfg.usage.balance.relayName, '');
  const secrets = vault.loadSecrets();
  assert.equal(secrets.schemaVersion, 2);
  assert.equal(secrets.keys.deepseek, 'sk-legacy-1234567890');
  assert.ok(existsSync(join(env.vault, 'config.json')));
  assert.ok(existsSync(join(env.vault, 'secrets.json')));
  assert.ok(existsSync(join(env.vault, 'manifest.json')));
  assert.ok(existsSync(join(env.vault, 'backups', 'config.v4.backup.json')));
  assert.ok(existsSync(join(env.vault, 'backups', 'secrets.v1.backup.json')));
  assert.ok(existsSync(join(env.mirror, 'config.json')));
  assert.ok(existsSync(join(env.mirror, 'secrets.json')));
  assert.equal(statSync(env.vault).mode & 0o777, 0o700);
  assert.equal(statSync(join(env.vault, 'config.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.vault, 'secrets.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.mirror, 'secrets.json')).mode & 0o777, 0o600);
  // 旧路径文件保留，供盘点/清理
  assert.ok(existsSync(join(env.legacy, 'config.json')));
  assert.ok(existsSync(join(env.legacy, 'secrets.json')));

  rmSync(join(env.dshHome, 'cache'), { recursive: true, force: true });
  const reopened = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  assert.equal(reopened.loadConfig().version, 5);
  assert.equal(reopened.loadSecrets().keys.deepseek, 'sk-legacy-1234567890');
});

test('U2 保险库缺失从镜像恢复；保险库与镜像缺失从旧路径迁移', () => {
  const env = tempEnv();
  seedLegacy(env);
  const now = () => 1700000000001;
  let vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  vault.loadConfig();
  vault.loadSecrets();
  // 设置一个非默认值确认恢复的是镜像里的当前值
  const changed = { ...vault.loadConfig(), memory: { autoPromote: true, promoteThreshold: 60, searchLimit: 17 } };
  vault.saveConfig(changed);

  rmSync(env.vault, { recursive: true, force: true });
  vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  assert.equal(vault.loadConfig().memory.searchLimit, 17);
  assert.equal(vault.loadSecrets().keys.deepseek, 'sk-legacy-1234567890');
  assert.ok(existsSync(join(env.vault, 'config.json')));
  assert.ok(vault.warnings.some((w) => w.includes('镜像')));

  rmSync(env.vault, { recursive: true, force: true });
  rmSync(env.mirror, { recursive: true, force: true });
  vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  assert.equal(vault.loadConfig().version, 5);
  assert.equal(vault.loadSecrets().keys.deepseek, 'sk-legacy-1234567890');
});

test('U2 配置损坏 / manifest hash 不符自动回退备份并留证', () => {
  const env = tempEnv();
  seedLegacy(env);
  const now = () => 1700000000002;
  let vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  const base = vault.loadConfig();
  vault.saveConfig({ ...base, memory: { ...base.memory, searchLimit: 15 } });
  // 损坏 config.json
  writeFileSync(join(env.vault, 'config.json'), '{ broken json');
  vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  const recovered = vault.loadConfig();
  assert.equal(recovered.version, 5);
  assert.equal(recovered.memory.searchLimit, 10);
  assert.ok(vault.warnings.length > 0);
  const corrupts = readdirSync(env.vault).filter((n) => n.startsWith('config.corrupt-'));
  assert.ok(corrupts.length >= 1);

  // manifest hash 不符
  vault.saveConfig({ ...vault.loadConfig(), memory: { ...vault.loadConfig().memory, searchLimit: 16 } });
  const valid = { ...vault.loadConfig(), memory: { ...vault.loadConfig().memory, searchLimit: 44 } };
  writeFileSync(join(env.vault, 'config.json'), JSON.stringify(valid, null, 2));
  vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  const hashRecovered = vault.loadConfig();
  assert.notEqual(hashRecovered.memory.searchLimit, 44);
  assert.ok(vault.warnings.some((w) => w.includes('hash')));
});

test('U2 原子写失败保留旧文件且无半截 JSON', () => {
  const env = tempEnv();
  seedLegacy(env);
  const now = () => 1700000000003;
  let fail = false;
  const fsOps = {
    renameSync(src, dst) {
      if (fail && String(dst).endsWith('config.json')) throw new Error('mock rename failure');
      return nodeFs.renameSync(src, dst);
    },
  };
  const vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger, fsOps });
  const base = vault.loadConfig();
  const before = readFileSync(join(env.vault, 'config.json'), 'utf8');
  fail = true;
  assert.throws(() => vault.saveConfig({ ...base, memory: { ...base.memory, searchLimit: 25 } }), /mock rename failure/);
  fail = false;
  assert.equal(readFileSync(join(env.vault, 'config.json'), 'utf8'), before);
  assert.doesNotThrow(() => JSON.parse(readFileSync(join(env.vault, 'config.json'), 'utf8')));
  const leftovers = readdirSync(env.vault).filter((n) => n.endsWith('.tmp'));
  assert.equal(leftovers.length, 0);
});

test('U2 备份盘点 dry-run 不改盘；清理需确认并保留最新/活跃文件；日志无密钥', () => {
  const env = tempEnv();
  seedLegacy(env, { secret: 'sk-secret-cleanup-check' });
  let clock = 1700000000004;
  const now = () => { clock += 1000; return clock; };
  const vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  let cfg = vault.loadConfig();
  vault.loadSecrets();
  // 生成多份轮换备份
  for (let i = 0; i < 4; i += 1) {
    cfg = { ...cfg, memory: { ...cfg.memory, searchLimit: 10 + i } };
    vault.saveConfig(cfg);
  }
  const before = listFiles(env.base);
  const dry = vault.cleanBackups({ keep: 1, apply: false });
  assert.equal(dry.applied, false);
  assert.ok(dry.items.every((i) => !(i.scope === 'vault' && i.name === 'config.json')));
  assert.deepEqual(listFiles(env.base), before);

  // 符号链接跳过
  const linkName = 'config-20200101-000000-1.json';
  symlinkSync(join(env.legacy, 'config.json'), join(env.vault, 'backups', linkName));
  const inv = vault.inventoryBackups({ keep: 1 });
  assert.ok(inv.risky.some((r) => r.target === linkName));
  assert.equal(inv.items.find((i) => i.name === linkName).deletable, false);

  assert.throws(() => vault.cleanBackups({ keep: 1, apply: true, confirm: false }), /confirm/);
  const res = vault.cleanBackups({ keep: 1, apply: true, confirm: true });
  assert.equal(res.applied, true);
  assert.ok(res.removed.length > 0);
  assert.ok(existsSync(join(env.vault, 'config.json')));
  assert.ok(existsSync(join(env.vault, 'secrets.json')));
  assert.ok(existsSync(join(env.vault, 'manifest.json')));
  assert.ok(nodeFs.lstatSync(join(env.vault, 'backups', linkName)).isSymbolicLink(), 'symlink preserved');
  const remaining = vault.inventoryBackups({ keep: 1 });
  const vaultConfigBackups = remaining.items.filter((i) => i.kind === 'config-backup' && i.scope === 'vault' && !i.symlink);
  assert.ok(vaultConfigBackups.length <= 1);
  assert.ok(res.logFile && existsSync(res.logFile));
  assert.equal(readFileSync(res.logFile, 'utf8').includes('sk-secret-cleanup-check'), false);
});

test('U2 从备份恢复配置；恢复密钥需 includeSecrets 确认', () => {
  const env = tempEnv();
  seedLegacy(env, { secret: 'sk-restore-secret-123' });
  let clock = 1700000000005;
  const now = () => { clock += 1000; return clock; };
  const vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  let cfg = vault.loadConfig();
  vault.loadSecrets();
  cfg = { ...cfg, memory: { ...cfg.memory, searchLimit: 21 } };
  vault.saveConfig(cfg); // 备份旧配置（searchLimit 10）
  cfg = { ...cfg, memory: { ...cfg.memory, searchLimit: 22 } };
  vault.saveConfig(cfg); // 备份 searchLimit 21
  const inv = vault.inventoryBackups();
  const backup = inv.items.find((i) => i.kind === 'config-backup' && i.scope === 'vault');
  assert.ok(backup);
  assert.throws(() => vault.restoreBackup(backup.id, { confirm: false }), /confirm/);
  const restored = vault.restoreBackup(backup.id, { confirm: true });
  assert.equal(restored.ok, true);
  assert.equal(vault.loadConfig().memory.searchLimit, 21);

  const createdSecrets = vault.backupNow();
  assert.ok(createdSecrets.created.some((c) => c.kind === 'secrets'));
  const secretsBackup = vault.inventoryBackups().items.find((i) => i.kind === 'secrets-backup');
  assert.ok(secretsBackup, 'secrets backup exists after writes');
  assert.throws(() => vault.restoreBackup(secretsBackup.id, { confirm: true }), /includeSecrets/);
});

test('U2 API 备份方法、HTTP 载荷不含密钥明文', async () => {
  const env = tempEnv();
  seedLegacy(env, { secret: 'sk-api-secret-abcdef' });
  const api = create({ storage: env.legacy, dshHome: env.dshHome, homeDir: env.homeDir, logger: silentLogger });
  const inv = api.settings.backups();
  assert.equal(inv.ok, true);
  assert.equal(JSON.stringify(inv).includes('sk-api-secret-abcdef'), false);
  const created = await api.settings.backupNow();
  assert.equal(created.ok, true);
  assert.ok(created.createdCount >= 1);
  const settings = api.settings.get();
  assert.equal(JSON.stringify(settings).includes('sk-api-secret-abcdef'), false);
  assert.ok(settings.model.sections.find((s) => s.id === 'maintenance').fields.find((f) => f.path === 'maintenance.settingsVault'));
  const cleanDry = await api.settings.cleanBackups({ apply: false });
  assert.equal(cleanDry.ok, true);
  assert.equal(cleanDry.applied, false);
});

test('U2 适配器 HTTP 路由：备份 GET/POST、确认门槛与导出开关 403', async () => {
  const env = tempEnv();
  const routes = new Map();
  const ctx = {
    logger: silentLogger, get() { return undefined; }, provide() {},
    on() { return () => {}; },
    inject(names, cb) {
      if (Array.isArray(names) && names.includes('connection')) {
        cb({ connection: { fetch: { register(opts) { routes.set(opts.path, opts.fetch); return () => {}; } } } });
      }
    },
    effect() { return () => {}; },
    waterfall() { return Promise.resolve([]); },
    sessions: { get() { return undefined; } },
  };
  const store = new FileStore(env.legacy, silentLogger, { dshHome: env.dshHome, homeDir: env.homeDir });
  const core = await applyDsh(ctx, { store, dshHome: env.dshHome, homeDir: env.homeDir });
  const call = async (path, method = 'GET', body) => {
    const routePath = path.split('?')[0];
    const handler = routes.get(`/api/dsh-ran-scope/v2/${routePath}`);
    assert.ok(handler, `route ${path} registered`);
    return handler(new Request(`http://x/api/dsh-ran-scope/v2/${path}`, {
      method, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }));
  };
  let res = await call('settings/backups');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('etag'));
  let body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(JSON.stringify(body).includes('sk-'), false);
  res = await call('settings/backups/create', 'POST', {});
  body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  res = await call('settings/backups/clean', 'POST', { apply: true, confirm: false });
  body = await res.json();
  assert.equal(res.status, 409);
  assert.equal(body.code, 'RANSCOPE_CONFIRM_REQUIRED');
  res = await call('settings/backups/restore', 'POST', { backupId: 'x', confirm: false });
  body = await res.json();
  assert.equal(res.status, 409);
  assert.equal(body.code, 'RANSCOPE_CONFIRM_REQUIRED');
  core.api.settings.update({ ui: { exportImage: false } });
  res = await call('export?range=all');
  body = await res.json();
  assert.equal(res.status, 403);
  assert.equal(body.code, 'RANSCOPE_EXPORT_DISABLED');
});

test('U2 旧路径 secrets 在迁移前不可被清理', () => {
  const env = tempEnv();
  seedLegacy(env, { secret: 'sk-guard-secret-123' });
  const now = () => 1700000000006;
  const vault = new SettingsVault({ dshHome: env.dshHome, homeDir: env.homeDir, now, logger: silentLogger });
  vault.loadConfig();
  let inv = vault.inventoryBackups();
  let legacySecrets = inv.items.find((i) => i.scope === 'legacy' && i.name === 'secrets.json');
  assert.ok(legacySecrets);
  assert.equal(legacySecrets.deletable, false);
  assert.match(legacySecrets.reason, /尚未迁移/);
  vault.loadSecrets();
  inv = vault.inventoryBackups();
  legacySecrets = inv.items.find((i) => i.scope === 'legacy' && i.name === 'secrets.json');
  assert.equal(legacySecrets.deletable, true);
});
