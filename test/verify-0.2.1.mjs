import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';

import { mainView, usageView, contextView, settingsView } from '../lib/ui/native.js';
import { buildModel, largestRemainderPercent, sourceLabel, buildSessionManageModel, buildResidueModel } from '../lib/ui/model.js';
import { migrateConfig, validateConfig, defaultConfig, SCHEMA } from '../lib/stores/schema.js';
import { FileStore } from '../lib/stores/file-store.js';
import { createSecretStore, redactSecrets, maskApiKey } from '../lib/stores/secret-store.js';
import { createBalanceManager, parseDeepSeekBalance } from '../lib/ledger/balance.js';
import { create } from '../lib/api/v1.js';
import { settingsModel, validateSettingsPatch } from '../lib/settings/index.js';
import { planResidues, cleanResidues } from '../lib/sessions/residue.js';
import { loadTombstones, slotNameOfSession } from '../lib/sessions/tombstones.js';
import { deleteSessions, mapHostDeleteError } from '../lib/sessions/delete.js';

let passed = 0;
const ok = (name) => { passed += 1; console.log(`PASS ${passed}. ${name}`); };

// ---------- U1 / U2 views ----------
{
  const m = mainView();
  const idx = (p) => m.children.findIndex((c) => JSON.stringify(c).includes(p));
  const compressIdx = m.children.findIndex((c) => c.type === 'actions' && c.items?.some((i) => i.action === 'TH-action-compress'));
  assert.ok(idx('main.profileText') < compressIdx && idx('main.stateText') < compressIdx);
  assert.deepEqual(m.children[compressIdx].items.map((i) => i.action), ['TH-action-compress', 'TH-action-recompress']);
  assert.equal(m.children[compressIdx].items[0].style, 'primary');
  const last = m.children[m.children.length - 1];
  assert.equal(last.type, 'actions'); assert.deepEqual(last.items.map((i) => i.action), ['TH-action-settings']);
  assert.equal(m.children.find((c) => c.type === 'chart').kind, 'donut');
  assert.equal(contextView().children.find((c) => c.type === 'chart').kind, 'donut');
  assert.ok(usageView().children.some((c) => c.type === 'actions' && c.items.some((i) => i.action === 'TH-action-balance-refresh')));
  const sv = JSON.stringify(settingsView(settingsModel(defaultConfig(), { secret: { configured: true, masked: 'sk-…abcd' } })));
  for (const id of ['TH-action-session-delete', 'TH-action-session-select', 'TH-action-session-residue-select', 'TH-action-session-residue-scan', 'TH-action-session-residue-clean']) assert.ok(sv.includes(id), id);
  ok('U1/U2 原生视图顺序、同组压缩/设置、donut、余额/会话动作与设置区');
}

// ---------- U2 model ----------
{
  assert.deepEqual(largestRemainderPercent([0, 0, 0, 0, 0]), [0, 0, 0, 0, 0]);
  assert.deepEqual(largestRemainderPercent([1, 1, 1]), [34, 33, 33]);
  assert.equal(largestRemainderPercent([1, 1, 1]).reduce((a, b) => a + b, 0), 100);
  assert.equal(sourceLabel('official'), '官方账号');
  assert.equal(sourceLabel('relay'), '中转账号');
  assert.equal(sourceLabel('other'), '未知来源');
  const mod = buildModel({
    snapshot: { window: 100000, usedTokens: 1000, breakdown: { system: 1200, tools: 2000, dialog: 3000, summary: 1500 }, memoryTokens: 600 },
    config: { engine: { enabled: 'shadow', profile: 'auto', forceThreshold: 85 }, usage: { balance: { enabled: true, keySource: 'auto' } } },
    usage: { bySource: [{ source: 'official', calls: 1, total: 10, cost: 0.1 }, { source: 'relay', calls: 2, total: 20, cost: 0.2 }] },
    balance: { schemaVersion: 1, provider: 'deepseek', keySource: 'auto', status: 'ok', checkedAt: 123, currency: 'CNY', total: 100, granted: 10, toppedUp: 90, available: true, error: null },
  });
  assert.equal(mod.schemaVersion, 3);
  assert.equal(mod.main.breakdown.items.length, 5);
  assert.equal(mod.main.breakdown.items.reduce((n, i) => n + i.percent, 0), 100);
  assert.equal(mod.main.breakdown.chart.values.length, mod.main.breakdown.chart.categories.length);
  assert.ok(mod.usage.sourceRows.every((r) => !['official', 'relay'].includes(r[0])));
  assert.match(mod.usage.balance.valueText, /100\.00 CNY/);
  const bm = buildModel({ config: { engine: { enabled: 'shadow' }, usage: { balance: { enabled: true, keySource: 'auto' } } }, balance: null });
  assert.equal(bm.usage.balance.valueText, '未配置 API Key');
  ok('U2 百分比合计 100 / 全 0 / donut 数据 / 来源中文 / 余额模型');
}

// ---------- Step 1 config v4 ----------
{
  const v3 = defaultConfig(); v3.version = 3; delete v3.usage; delete v3.sessions;
  const mig = migrateConfig(v3);
  assert.equal(mig.migrated, true); assert.equal(mig.config.version, 4);
  assert.equal(mig.config.usage.balance.keySource, 'auto');
  assert.equal(mig.config.sessions.allowTombstonePurge, false);
  assert.equal(validateConfig(mig.config, { allowUnconfiguredVector: true }).ok, true);
  const bad = migrateConfig({ version: 2 });
  assert.equal(bad.invalid, true); assert.equal(bad.config.version, 4);
  const root = mkdtempSync(join(tmpdir(), 'rs-cfg-'));
  writeFileSync(join(root, 'config.json'), JSON.stringify(v3));
  const store = new FileStore(root, console);
  assert.equal(store.loadConfig().version, 4);
  assert.ok(existsSync(join(root, 'config.v3.backup.json')));
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).version, 4);
  assert.equal(SCHEMA.config, 4); assert.equal(SCHEMA.settings, 4); assert.equal(SCHEMA.dashboard, 3);
  ok('配置 v3→v4 备份迁移、默认补齐、错误版本回默认、schema 4/4/3');
}

// ---------- Step 4 secrets + balance ----------
{
  assert.equal(maskApiKey('sk-test-1234567890abcd'), 'sk-…abcd');
  assert.equal(redactSecrets('key sk-test-1234567890abcd end'), 'key sk-*** end');
  const root = mkdtempSync(join(tmpdir(), 'rs-api-'));
  const store = new FileStore(root, console); store.ensure();
  const api = create({ storage: store, logger: console });
  const up = api.settings.update({ usage: { balance: { apiKey: 'sk-test-1234567890abcd', keySource: 'manual' } } });
  assert.equal(up.ok, true);
  assert.ok(!readFileSync(join(root, 'config.json'), 'utf8').includes('sk-test-1234567890abcd'));
  assert.equal(statSync(join(root, 'secrets.json')).mode & 0o777, 0o600);
  const settingsPayload = api.settings.get();
  assert.ok(!JSON.stringify(settingsPayload).includes('sk-test-1234567890abcd'));
  const field = settingsPayload.model.sections.find((s) => s.id === 'usage').fields.find((f) => f.path === 'usage.balance.apiKey');
  assert.equal(field.secret, true); assert.equal(field.configured, true); assert.equal(field.masked, 'sk-…abcd'); assert.equal(field.value, '');
  assert.equal(validateSettingsPatch(api.config.get(), { usage: { balance: { apiKey: 'x\u0001y' } } }).ok, false);
  assert.equal(api.settings.update({ usage: { balance: { apiKey: '' } } }).ok, true);
  assert.equal(api.settings.get().model.secret.configured, false);
  assert.equal(api.capabilities().engineVersion, '2.4.1');
  assert.ok(api.capabilities().features.includes('usage-balance'));
  assert.equal(api.capabilities().schemas.usageBalance, 1);

  const parsed = parseDeepSeekBalance({ is_available: true, balance_infos: [
    { currency: 'USD', total_balance: '1.00', granted_balance: '0', topped_up_balance: '1.00' },
    { currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' },
  ] });
  assert.equal(parsed.currency, 'CNY'); assert.equal(parsed.total, 12.34);
  let now = 1000000; let calls = 0; let mode = 'ok'; let release;
  const bstore = new FileStore(mkdtempSync(join(tmpdir(), 'rs-bal-')), console); bstore.ensure();
  const cfg = { usage: { balance: { enabled: true, keySource: 'manual', provider: 'deepseek', refreshSec: 300 } } };
  const fetchImpl = async () => {
    calls += 1;
    if (mode === 'slow') await new Promise((r) => { release = r; });
    if (mode === 'fail') throw new Error('HTTP 429');
    return { ok: true, status: 200, async json() { return { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.50', granted_balance: '10.00', topped_up_balance: '90.50' }] }; } };
  };
  const bm = createBalanceManager({ store: bstore, config: () => cfg, readManualKey: () => 'sk-test-abcdef', fetchImpl, now: () => now, logger: console });
  mode = 'slow'; const p1 = bm.get({ force: true }); const p2 = bm.get({ force: true });
  await new Promise((r) => setTimeout(r, 10)); assert.equal(calls, 1);
  release(); const r1 = await p1; const r2 = await p2;
  assert.equal(r1, r2); assert.equal(r1.status, 'ok'); assert.equal(calls, 1);
  await bm.get({}); assert.equal(calls, 1);
  now += 400000; mode = 'fail';
  const r4 = await bm.get({});
  assert.equal(r4.status, 'error'); assert.equal(r4.total, 100.5); assert.equal(r4.checkedAt, r1.checkedAt);
  assert.ok(!JSON.stringify(bstore.readJSON(bstore.path('balance.json'))).includes('sk-test'));
  cfg.usage.balance.keySource = 'off';
  assert.equal((await bm.get({})).keySource, 'off');
  ok('密钥 0600/掩码/不泄漏、余额解析/单飞/TTL/失败保留/关闭');
}

// ---------- Step 5 residue fixtures ----------
{
  const home = mkdtempSync(join(tmpdir(), 'rs-home-'));
  const rsroot = mkdtempSync(join(tmpdir(), 'rs-root-'));
  const ws = '--root-workspace--'; const sessRoot = join(home, 'sessions');
  mkdirSync(join(sessRoot, ws, 'session-live'), { recursive: true });
  mkdirSync(join(sessRoot, ws, 'session-empty'), { recursive: true });
  mkdirSync(join(sessRoot, ws, 'session-busy'), { recursive: true });
  writeFileSync(join(sessRoot, ws, 'session-live', 'session.v4.jsonl'), '{"type":"session"}\n');
  writeFileSync(join(sessRoot, ws, 'session-live', 'session.lock'), '');
  writeFileSync(join(sessRoot, ws, 'session-empty', 'session.lock'), '');
  writeFileSync(join(sessRoot, ws, 'session-busy', 'session.lock'), '');
  writeFileSync(join(sessRoot, ws, 'session-busy', 'session.v4.jsonl'), '{"type":"session"}\n');
  const control = join(sessRoot, '.dsh-go-lifecycle'); mkdirSync(control, { recursive: true });
  const mkTomb = (name, rec) => { const slot = join(control, slotNameOfSession(name)); mkdirSync(slot, { recursive: true }); writeFileSync(join(slot, 'deleted.json'), typeof rec === 'string' ? rec : JSON.stringify(rec)); };
  mkTomb('session-empty', { version: 1, directory: `${ws}/session-empty` });
  mkTomb('session-busy', { version: 1, directory: `${ws}/session-busy` });
  mkTomb('bad-version', { version: 2, directory: `${ws}/x` });
  mkTomb('bad-path', { version: 1, directory: '../x' });
  mkTomb('bad-json', '{bad');
  mkTomb('bad-seg', { version: 1, directory: `${ws}/a/b` });
  const cacheDir = join(home, 'cache', 'dsh-go-token-usage'); mkdirSync(cacheDir, { recursive: true });
  const liveLog = join(sessRoot, ws, 'session-live', 'session.v4.jsonl');
  writeFileSync(join(cacheDir, 'index.json'), JSON.stringify({ files: { [liveLog]: { a: 1 }, '/no/such/log.jsonl': { b: 2 } } }));
  const pdir = join(home, 'storages', 'session_projcache', 'sessions'); mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, 'session-live.json'), '{}'); writeFileSync(join(pdir, 'session-orphan.json'), '{}');
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: { w1: { title: 't', sessionIds: ['session-live', 'session-gone'] } } } }));
  mkdirSync(join(rsroot, 'sessions'), { recursive: true });
  writeFileSync(join(rsroot, 'sessions', 'session-empty.jsonl'), 'x');
  writeFileSync(join(rsroot, 'sessions', 'session-empty.tags.json'), '{}');
  writeFileSync(join(rsroot, 'balance.json'), 'keep');
  mkdirSync(join(rsroot, 'usage'), { recursive: true }); writeFileSync(join(rsroot, 'usage', 'index.json'), '{}');
  const snap = () => { const out = []; const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); const st = statSync(p, { throwIfNoEntry: false }); if (!st) continue; if (st.isDirectory()) { out.push('D:' + relative(home, p)); walk(p); } else out.push('F:' + relative(home, p) + ':' + st.size + ':' + st.mtimeMs); } }; walk(home); walk(rsroot); return out.join('\n'); };
  const before = snap();
  const plan = planResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true });
  assert.equal(before, snap());
  assert.equal(plan.tombstones, 2);
  assert.ok(plan.risky.length >= 5);
  assert.ok(plan.items.some((i) => i.kind === 'empty-dir' && i.level === 'L1'));
  assert.ok(plan.items.some((i) => i.kind === 'tombstone' && i.level === 'L2'));
  assert.ok(plan.items.some((i) => i.kind === 'workspace-id' && i.level === 'L3'));
  assert.ok(plan.items.some((i) => i.kind === 'ranscope-cache' && i.level === 'L1'));
  assert.equal(cleanResidues({ dshHome: home, ranscopeRoot: rsroot }).code, 'RANSCOPE_CONFIRM_REQUIRED');
  const res = cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true, apply: true, confirm: true });
  assert.equal(res.ok, true);
  assert.equal(res.removedDirs, 1); assert.equal(res.tokenStaleRemoved, 1); assert.equal(res.projcacheRemoved, 1);
  assert.equal(res.ranscopeCacheRemoved, 0); assert.equal(res.tombstonesRemoved, 0); assert.equal(res.workspaceFixed, 0);
  assert.ok(existsSync(res.logFile)); assert.ok(existsSync(join(cacheDir, 'index.json.pre-cleanup')));
  assert.ok(!existsSync(join(sessRoot, ws, 'session-empty')));
  assert.ok(existsSync(join(sessRoot, ws, 'session-live', 'session.v4.jsonl')));
  assert.ok(existsSync(join(sessRoot, ws, 'session-busy', 'session.v4.jsonl')));
  const idx = JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf8'));
  assert.ok(liveLog in idx.files); assert.ok(!('/no/such/log.jsonl' in idx.files));
  assert.ok(existsSync(join(pdir, 'session-live.json'))); assert.ok(!existsSync(join(pdir, 'session-orphan.json')));
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')).tables.workspaces.w1.sessionIds, ['session-live', 'session-gone']);
  assert.ok(existsSync(join(rsroot, 'sessions', 'session-empty.jsonl')));
  // second clean for L2/L3 gates (tombstone still present; ranscope cache still present)
  const plan2 = planResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true });
  const tombId = plan2.items.find((i) => i.kind === 'tombstone').id;
  const wsId = plan2.items.find((i) => i.kind === 'workspace-id').id;
  const rsId = plan2.items.find((i) => i.kind === 'ranscope-cache').id;
  assert.equal(cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true, apply: true, confirm: true, itemIds: [tombId] }).code, 'RANSCOPE_FORCE_REQUIRED');
  assert.equal(cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true, apply: true, confirm: true, itemIds: [tombId], allowTombstonePurge: true }).code, 'RANSCOPE_FORCE_REQUIRED');
  const rc = cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true, apply: true, confirm: true, itemIds: [rsId] });
  assert.equal(rc.ranscopeCacheRemoved, 2);
  assert.ok(!existsSync(join(rsroot, 'sessions', 'session-empty.jsonl')));
  assert.ok(existsSync(join(rsroot, 'balance.json')) && existsSync(join(rsroot, 'usage', 'index.json')));
  const tc = cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true, apply: true, confirm: true, itemIds: [tombId], allowTombstonePurge: true, force: true });
  assert.equal(tc.ok, true); assert.equal(tc.tombstonesRemoved, 1);
  const wsRes = cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: true, apply: true, confirm: true, itemIds: [wsId], allowWorkspaceFix: true, force: true });
  assert.equal(wsRes.workspaceFixed, 1);
  assert.ok(existsSync(join(home, 'storages', 'workspace.json.pre-cleanup')));
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')).tables.workspaces.w1.sessionIds, ['session-live']);
  assert.equal(cleanResidues({ dshHome: home, ranscopeRoot: rsroot, dshRunning: false, apply: true, confirm: true, itemIds: ['empty-dir:nope'] }).code, 'RANSCOPE_RESIDUE_UNSAFE');
  ok('U4 残留 dry-run 无写盘、L1 清理/备份/日志、risky 不删、L2/L3 授权+force、蓝镜缓存可选');
}

// ---------- Step 5 deletion orchestration + API ----------
{
  assert.equal(mapHostDeleteError({ code: 'session-active' }).code, 'RANSCOPE_SESSION_ACTIVE');
  assert.equal(mapHostDeleteError({ code: 'session-related' }).code, 'RANSCOPE_SESSION_RELATED');
  assert.equal(mapHostDeleteError({ name: 'SessionAlreadyOwnedError' }).code, 'RANSCOPE_SESSION_WRITER_HELD');
  assert.equal(mapHostDeleteError({ code: 'not-found' }).code, 'RANSCOPE_SESSION_NOT_FOUND');
  assert.equal(mapHostDeleteError({ code: 'unavailable' }).code, 'RANSCOPE_SESSION_DELETE_UNAVAILABLE');
  assert.equal(mapHostDeleteError(new Error('x')).code, 'RANSCOPE_SESSION_DELETE_FAILED');
  let calls = [];
  const host = async (id) => { calls.push(id); if (id === 'ok') return { ok: true }; if (id === 'active') throw { code: 'session-active' }; return { ok: false, code: 'RANSCOPE_SESSION_DELETE_FAILED', message: '失败' }; };
  assert.equal((await deleteSessions('ok', { deleteSession: host })).code, 'RANSCOPE_CONFIRM_REQUIRED');
  const batch = await deleteSessions(['ok', 'active', 'bad', 'ok'], { confirm: true, deleteSession: host });
  assert.equal(batch.results.length, 3); assert.deepEqual(calls, ['ok', 'active', 'bad']);
  assert.equal(batch.results[0].ok, true); assert.equal(batch.results[1].code, 'RANSCOPE_SESSION_ACTIVE');
  const store = new FileStore(mkdtempSync(join(tmpdir(), 'rs-sess-')), console); store.ensure();
  const dsh = mkdtempSync(join(tmpdir(), 'rs-dsh-'));
  const liveDir = join(dsh, 'sessions', 'ws', 'session-live'); mkdirSync(liveDir, { recursive: true });
  writeFileSync(join(liveDir, 'session.v4.jsonl'), '{}\n');
  const api = create({ storage: store, logger: console, dshHome: dsh, deleteSession: async () => ({ ok: true }), dshRunning: () => false });
  const list = api.sessions.list({ limit: 10 });
  assert.equal(list.total, 1); assert.equal(list.sessions[0].sessionId, 'session-live');
  let events = 0; api.events.on('session:deleted', () => { events += 1; });
  const del = await api.sessions.delete(['session-live'], { confirm: true });
  assert.equal(del.ok, true); assert.equal(del.results[0].ok, true); assert.equal(events, 1);
  const noSeam = create({ storage: store, logger: console, dshHome: dsh });
  const un = await noSeam.sessions.delete('session-live', { confirm: true });
  assert.equal(un.code, 'RANSCOPE_SESSION_DELETE_UNAVAILABLE');
  assert.equal((await api.sessions.cleanResidues({ apply: false })).code, 'RANSCOPE_CONFIRM_REQUIRED');
  ok('删除错误映射、批量串行去重、不可用不降级、session API 与事件');
}

// ---------- Step 6 adapter routes ----------
{
  const tmp = mkdtempSync(join(tmpdir(), 'rs-adapter-'));
  const prevHome = process.env.DSH_HOME; process.env.DSH_HOME = tmp;
  try {
    const { applyDsh } = await import('../lib/adapters/dsh/index.js');
    const routes = new Map(); const panels = {};
    const dshGo = { panel(id, def) { panels[id] = def; }, strip() {}, turnNote() {} };
    const ctx = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      on() { return () => {}; }, effect(fn) { try { return fn(); } catch { return () => {}; } }, provide() {},
      get(name) { if (name === 'dshGo') return dshGo; return undefined; },
      connection: { fetch: { register(reg) { routes.set(reg.path, reg); return () => {}; } } },
    };
    await applyDsh(ctx, { dataRoot: join(tmp, 'cache', 'dsh-ran-scope', 'v2') });
    assert.deepEqual(Object.keys(panels), ['TH-main', 'TH-usage', 'TH-context', 'TH-settings']);
    for (const r of ['usage/balance', 'usage/balance/refresh', 'sessions', 'sessions/delete', 'sessions/residues', 'sessions/residues/clean']) {
      assert.ok(routes.has('/api/dsh-ran-scope/v2/' + r), r);
    }
    const liveDir = join(tmp, 'sessions', 'ws', 'session-live'); mkdirSync(liveDir, { recursive: true });
    writeFileSync(join(liveDir, 'session.v4.jsonl'), '{}\n');
    const call = async (path, method = 'GET', body, headers = {}) => {
      const reg = routes.get('/api/dsh-ran-scope/v2/' + path.split('?')[0]);
      const req = new Request('http://localhost/api/dsh-ran-scope/v2/' + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const res = await reg.fetch(req); const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* png/empty */ }
      return { status: res.status, etag: res.headers.get('etag'), json };
    };
    const b1 = await call('usage/balance');
    assert.equal(b1.status, 200); assert.equal(b1.json.status, 'no-key');
    assert.equal((await call('usage/balance', 'GET', undefined, { 'if-none-match': b1.etag })).status, 304);
    assert.equal((await call('usage/balance/refresh', 'POST', {})).json.code, 'RANSCOPE_BALANCE_NO_KEY');
    const sl = await call('sessions?offset=0&limit=10');
    assert.equal(sl.status, 200); assert.equal(sl.json.total, 1); assert.ok(sl.etag);
    assert.equal((await call('sessions/delete', 'POST', { sessionIds: ['session-live'], confirm: false })).status, 400);
    const del = await call('sessions/delete', 'POST', { sessionIds: ['session-live'], confirm: true });
    assert.equal(del.json.results[0].code, 'RANSCOPE_SESSION_DELETE_UNAVAILABLE');
    const rp = await call('sessions/residues');
    assert.equal(rp.status, 200); assert.equal(rp.json.liveSessions, 1);
    assert.equal((await call('sessions/residues/clean', 'POST', { apply: false })).json.code, 'RANSCOPE_CONFIRM_REQUIRED');
    const emitted = []; const off = panels['TH-settings'].data({ sessionId: '' }, (p) => emitted.push(p));
    await new Promise((r) => setTimeout(r, 80)); off();
    assert.ok(emitted.length > 0); assert.ok(emitted[0].sessions && emitted[0].residues);
    const refresh = await panels['TH-usage'].actions['TH-action-balance-refresh']().result();
    assert.match(refresh.toast, /未配置|余额/);
    assert.equal('refresh' in refresh, false, 'deferred result must not carry refresh');
    // 延后 result 只允许 insert / copy / toast / patch；复核所有 result 块没有 refresh 字段。
    const panelsSrc = readFileSync(new URL('../lib/adapters/dsh/panels.js', import.meta.url), 'utf8');
    let cursor = 0; let deferredBlocks = 0;
    for (;;) {
      const at = panelsSrc.indexOf('result: async', cursor);
      if (at === -1) break;
      const arrow = panelsSrc.indexOf('=>', at);
      const open = panelsSrc.indexOf('{', arrow);
      let depth = 0; let i = open;
      for (; i < panelsSrc.length; i += 1) {
        if (panelsSrc[i] === '{') depth += 1;
        else if (panelsSrc[i] === '}') { depth -= 1; if (depth === 0) break; }
      }
      const body = panelsSrc.slice(open, i + 1);
      assert.equal(/refresh\s*:/.test(body), false, 'deferred result block must not carry refresh');
      deferredBlocks += 1; cursor = i + 1;
    }
    assert.ok(deferredBlocks >= 5, `checked deferred result blocks: ${deferredBlocks}`);
    ok('适配器 4 面板 + 6 新路由 + ETag/304 + 确认门槛 + 不可用提示 + 设置数据 feed');
  } finally { if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome; }
}

console.log(`\nALL ${passed} GROUPS PASSED`);
