import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { tempEnv, silentLogger } from './helpers.mjs';
import { scanLiveSessions } from '../lib/sessions/list.js';
import { buildSessionManageModel, buildResidueModel, buildModel } from '../lib/ui/model.js';
import { defaultConfig } from '../lib/stores/schema.js';
import { settingsModel, validateSettingsPatch, patchFromFlatValues } from '../lib/settings/index.js';
import { settingsView } from '../lib/ui/native.js';
import { create } from '../lib/api/v1.js';
import { registerTools } from '../lib/adapters/dsh/tools.js';
import { UsageLedger } from '../lib/ledger/ledger.js';
import { applyUsageSource } from '../lib/adapters/dsh/host.js';

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
  }
  if (Array.isArray(node.items)) {
    for (const item of node.items) {
      const hit = findNode(item, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

test('F1 标题优先 projcache，回退 zstd 日志且不限制前 8 行', () => {
  const env = tempEnv();
  const sessDir = join(env.dshHome, 'sessions', 'ws', 'session-abc');
  mkdirSync(sessDir, { recursive: true });
  const lines = [];
  for (let i = 0; i < 19; i += 1) lines.push(JSON.stringify({ type: 'assistant/message', seq: i }));
  lines.push(JSON.stringify({ type: 'session/title', data: { title: '真实标题' } }));
  for (let i = 21; i < 25; i += 1) lines.push(JSON.stringify({ type: 'user/message', seq: i }));
  writeFileSync(join(sessDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8')));
  let sessions = scanLiveSessions(env.dshHome);
  assert.equal(sessions[0].title, '真实标题');

  const projDir = join(env.dshHome, 'storages', 'session_projcache', 'sessions');
  mkdirSync(projDir, { recursive: true });
  const projFile = join(projDir, 'session-abc.json');
  writeFileSync(projFile, JSON.stringify({ record: { rows: { title: { val: '投影标题' } } } }));
  sessions = scanLiveSessions(env.dshHome);
  assert.equal(sessions[0].title, '投影标题');
  // 修改 projcache 标题并改变大小，缓存自动失效。
  writeFileSync(projFile, JSON.stringify({ record: { rows: { title: { val: '改名后的标题更长了' } } } }));
  const future = new Date(Date.now() + 5000);
  utimesSync(projFile, future, future);
  sessions = scanLiveSessions(env.dshHome);
  assert.equal(sessions[0].title, '改名后的标题更长了');

  const ui = buildSessionManageModel({
    sessions: [{ sessionId: 'session-1234567890', title: '', workspace: 'ws', updatedAt: 1, sizeBytes: 10, deletable: true }],
    total: 1, offset: 0, limit: 20,
  });
  assert.equal(ui.rows[0][0], '无标题');
  assert.equal(ui.rows[0][1], '34567890');
  assert.equal(ui.options[0].label, '无标题 · 34567890');
});

test('F2 原生残留清理使用 confirm 节点', () => {
  const model = settingsModel(defaultConfig(), { embeddings: [], summarizers: [], maintenance: {}, secret: { configured: false, masked: '' } });
  const view = settingsView(model);
  const confirm = findNode(view, (n) => n.type === 'confirm' && n.id === 'TH-action-session-residue-clean');
  assert.ok(confirm, 'confirm node exists');
  assert.equal(confirm.confirmLabel, '确认清理所选');
  const plainButton = findNode(view, (n) => n.type === 'actions' && Array.isArray(n.items) && n.items.some((i) => i.action === 'TH-action-session-residue-clean'));
  assert.equal(plainButton, null);
});

test('F3 patchFromFlatValues 支持嵌套/扁平/包装/JSON 字符串', () => {
  const nested = patchFromFlatValues({ data: { settings: { engine: { enabled: 'on' }, memory: { searchLimit: '12' } } } });
  assert.equal(nested.engine.enabled, 'on');
  assert.equal(nested.memory.searchLimit, 12);
  const flat = patchFromFlatValues({ 'data.settings.engine.enabled': 'shadow', 'settings.memory.searchLimit': '8', 'ui.exportImage': false });
  assert.equal(flat.engine.enabled, 'shadow');
  assert.equal(flat.memory.searchLimit, 8);
  assert.equal(flat.ui.exportImage, false);
  const wrapped = patchFromFlatValues({ value: { fields: { 'engine.cooldownSec': '90', 'maintenance.version': 'x', 'unknown.path': 1 } } });
  assert.equal(wrapped.engine.cooldownSec, 90);
  assert.equal(wrapped.maintenance, undefined);
  assert.equal(wrapped.unknown, undefined);
  const json = patchFromFlatValues('{"settings":{"engine":{"profile":"coding"},"vector":{"provider":""}}}');
  assert.equal(json.engine.profile, 'coding');
  assert.equal(json.vector.provider, '');
});

test('F4 空向量 Provider 合法、未注册非空 Provider 仍拒绝', () => {
  const cfg = defaultConfig();
  const ok = validateSettingsPatch(cfg, { vector: { provider: '' } }, { embeddings: [] });
  assert.equal(ok.ok, true);
  assert.equal(ok.config.vector.provider, '');
  const bad = validateSettingsPatch(cfg, { vector: { provider: 'nope' } }, { embeddings: ['known'] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('vector.provider')));
});

test('F5/F6/F7 密钥隔离、版本读取、开关与设置模型', () => {
  const env = tempEnv();
  const api = create({ storage: env.legacy, dshHome: env.dshHome, homeDir: env.homeDir, logger: silentLogger });
  const first = api.settings.update({ usage: { balance: { keySource: 'manual', apiKey: 'sk-test-1234567890' } } });
  assert.equal(first.ok, true);
  const cfgFile = join(env.vault, 'config.json');
  const secFile = join(env.vault, 'secrets.json');
  assert.ok(existsSync(cfgFile));
  assert.ok(existsSync(secFile));
  assert.equal(statSync(secFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.vault)).mode & 0o777, 0o700);
  assert.equal(readFileSync(cfgFile, 'utf8').includes('sk-test'), false);
  assert.equal(readFileSync(secFile, 'utf8').includes('sk-test'), true);
  const meta = api.settings.get();
  const secretField = meta.model.sections.find((s) => s.id === 'usage').fields.find((f) => f.path === 'usage.balance.apiKey');
  assert.equal(secretField.value, '');
  assert.equal(secretField.configured, true);
  assert.equal(secretField.masked.includes('sk-'), true);
  // 保存其它字段不触碰密钥
  const second = api.settings.update({ memory: { searchLimit: 12 } });
  assert.equal(second.ok, true);
  assert.equal(JSON.parse(readFileSync(secFile, 'utf8')).keys.deepseek, 'sk-test-1234567890');
  // 留空清除当前 Provider 密钥
  const cleared = api.settings.update({ usage: { balance: { apiKey: '' } } });
  assert.equal(cleared.ok, true);
  assert.equal(JSON.parse(readFileSync(secFile, 'utf8')).keys.deepseek, undefined);

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const maintenance = meta.model.sections.find((s) => s.id === 'maintenance');
  const mv = maintenance.fields.find((f) => f.path === 'maintenance.version').value;
  assert.equal(mv, pkg.version);
  assert.equal(api.capabilities().engineVersion, '2.4.2');

  const off = api.settings.update({ ui: { exportImage: false }, sessions: { manage: false } });
  assert.equal(off.ok, true);
  const offModel = api.settings.get().model;
  assert.equal(offModel.sessionsManage, false);
  assert.equal(findNode(settingsView(offModel), (n) => n.type === 'confirm' && n.id === 'TH-action-session-delete'), null);
  const uiModel = buildModel({ sessionId: 's', now: 1, config: api.config.get() });
  assert.equal(uiModel.config.exportImage, false);

  // 原生主表单不含 secret 字段，secret 独立表单
  const defModel = settingsModel(defaultConfig(), { embeddings: [], summarizers: [], maintenance: {}, secret: { configured: false, masked: '' } });
  const view = settingsView(defModel);
  const mainForm = findNode(view, (n) => n.type === 'form' && n.label === '总体设置');
  const secretForm = findNode(view, (n) => n.type === 'form' && n.label === '余额 API Key');
  assert.ok(mainForm && secretForm);
  assert.equal(JSON.stringify(mainForm).includes('usage.balance.apiKey'), false);
  assert.equal(JSON.stringify(secretForm).includes('usage.balance.apiKey'), true);
});

test('F8 ctx_reduce ref sessionId 优先级高于当前会话', async () => {
  const calls = [];
  const defs = [];
  const ctx = { tools: { register(def) { defs.push(def); return () => {}; } } };
  const core = {
    api: {
      config: { get() { return { memory: { searchLimit: 10 } }; } },
      context: { reduce: async (ref) => { calls.push(ref); return { ok: true, result: {} }; } },
      memory: { search: () => ({ ok: true, records: [] }), propose: async () => ({ ok: true }) },
    },
    internal: { logger: silentLogger },
  };
  await registerTools(ctx, core, new Map(), {}, { resolveTag: () => null, resolveSeq: () => null, bind() {} });
  const reduceTool = defs.find((d) => d.name === 'ctx_reduce');
  assert.ok(reduceTool);
  await reduceTool.execute({ ref: 'B:12' }, { agent: { session: { id: 'A' } } });
  assert.deepEqual(calls.at(-1), { sessionId: 'B', seq: 12, tag: undefined });
  await reduceTool.execute({ sessionId: 'C', ref: 'B:12' }, { agent: { session: { id: 'A' } } });
  assert.equal(calls.at(-1).sessionId, 'C');
  assert.equal(calls.at(-1).seq, 12);
  await reduceTool.execute({ seq: 7 }, { agent: { session: { id: 'A' } } });
  assert.equal(calls.at(-1).sessionId, 'A');
});

test('F9 latestRecord 绕过 1000 条分页取最新记录且时间相同取更大 seq', () => {
  let saved = null;
  const store = {
    path: (...p) => join('/tmp', ...p),
    readJSON: () => null,
    writeJSON: () => {},
    readUsageIndex: () => ({ schemaVersion: 3, files: {}, live: [], rescanRequired: false }),
    writeUsageIndex: (idx) => { saved = idx; },
  };
  const ledger = new UsageLedger({ store, clock: { now: () => 1000 }, logger: silentLogger, sessionsRoot: '/tmp/no-sessions' });
  for (let i = 1; i <= 1001; i += 1) {
    ledger.noteLive('long', {
      type: 'assistant/message', seq: i, time: 1000 + i,
      data: { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, message: { source: { provider: 'deepseek-account', model: 'm' } } },
    });
  }
  const latest = ledger.latestRecord('long');
  assert.equal(latest.seq, 1001);
  ledger.live.set('long:9999:t', { schemaVersion: 2, sessionId: 'long', seq: 9999, time: 2001, input: 1, cached: 0, cacheWrite: 0, output: 1 });
  assert.equal(ledger.latestRecord('long').seq, 9999);
  ledger.dispose();
  assert.ok(saved === null || saved.schemaVersion === 3);

  const snapshot = { usedTokens: 5, usedTokensEstimate: 50, nodes: [] };
  const source = applyUsageSource(snapshot, { latestRecord: () => ({ input: 10, cached: 40, cacheWrite: 0, time: 1, seq: 2, model: 'm' }) }, 's');
  assert.equal(source.usedTokens, 50);
  assert.equal(source.usageSource, 'ledger');
});

test('F10 残留模型分页裁剪、无 32KiB 超限', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    schemaVersion: 1, id: `empty-dir:${i}`, kind: 'empty-dir', level: 'L1', bytes: 1024, count: 1, safe: true,
    target: `/very/long/path/${'x'.repeat(120)}/${i}`, detail: `说明${'y'.repeat(80)}`,
  }));
  const risky = Array.from({ length: 12 }, (_, i) => ({ id: `risky:${i}`, target: `/risk/${'z'.repeat(80)}/${i}`, reason: '目录不止空锁文件' }));
  const model = buildResidueModel({ plan: { dshRunning: false, liveSessions: 1, tombstones: 2, totals: { bytes: 20480 }, items, risky }, selected: [], page: 1, limit: 20, total: 80 });
  assert.ok(model.itemRows.length <= 28);
  assert.ok(model.pageText.includes('共 80 项'));
  assert.ok(Buffer.byteLength(JSON.stringify(model)) < 32768);
  const payload = { main: buildModel({ sessionId: 's', now: 1, config: defaultConfig() }).main };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 32768);
});
