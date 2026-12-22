import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempEnv, silentLogger } from './helpers.mjs';
import { buildModel } from '../lib/ui/model.js';
import { defaultConfig } from '../lib/stores/schema.js';
import { aggregate } from '../lib/ledger/aggregate.js';
import { classifySource, providerDisplayName, sourceLabel } from '../lib/ledger/classify.js';
import { usageRecordFromEvent } from '../lib/ledger/record.js';
import { parseSessionLog } from '../lib/ledger/scan.js';
import { createBalanceManager, parseKimiBalance, parseDeepSeekBalance } from '../lib/ledger/balance.js';
import { FileStore } from '../lib/stores/file-store.js';
import { UsageLedger } from '../lib/ledger/ledger.js';

const stats = (over = {}) => ({
  input: 100, cached: 300, cacheWrite: 0, output: 10, total: 410, calls: 1, cost: 0, pricedCalls: 0, cacheHitRate: 75,
  ...over,
});

test('U3 本对话缓存命中率模型（75.0% / — / 0.0% / 仅当前会话）', () => {
  const cfg = defaultConfig();
  let m = buildModel({
    sessionId: 's1', now: 1, config: cfg,
    usage: { total: stats(), session: { total: stats() } },
  });
  assert.equal(m.usage.sessionCacheHitText, '75.0%');
  assert.equal(m.usage.totals.find((r) => r[0] === '本对话缓存命中')[1], '75.0%');
  const sessIdx = m.usage.totals.findIndex((r) => r[0] === '本会话');
  assert.equal(m.usage.totals[sessIdx + 1][0], '本对话缓存命中');
  assert.equal(m.usage.sessionCacheHint, '缓存 300 / 输入 100');

  m = buildModel({ sessionId: 's1', now: 1, config: cfg, usage: { total: stats(), session: null } });
  assert.equal(m.usage.sessionCacheHitText, '—');

  m = buildModel({
    sessionId: 's1', now: 1, config: cfg,
    usage: { total: stats({ cached: 0, cacheHitRate: 0 }), session: { total: stats({ cached: 0, total: 110, cacheHitRate: 0 }) } },
  });
  assert.equal(m.usage.sessionCacheHitText, '0.0%');

  const records = [
    { sessionId: 's1', time: 1, input: 100, cached: 300, cacheWrite: 0, output: 10, model: 'm', source: 'official', provider: 'deepseek-account' },
    { sessionId: 's2', time: 2, input: 999, cached: 0, cacheWrite: 0, output: 1, model: 'm', source: 'official', provider: 'deepseek-account' },
  ];
  const agg = aggregate(records, { range: 'session', sessionId: 's1', now: 10, pricing: { currency: 'CNY' } });
  assert.equal(agg.total.cacheHitRate, 75);
  m = buildModel({ sessionId: 's1', now: 1, config: cfg, usage: { total: agg.total, session: agg } });
  assert.equal(m.usage.sessionCacheHitText, '75.0%');
  assert.equal(m.usage.totals.find((r) => r[0] === '本会话')[1], '410');
});

test('U3 统一来源分类、中转站展示名与聚合 byStation', () => {
  assert.equal(classifySource('custom-siliconflow'), 'relay');
  assert.equal(classifySource('siliconflow'), 'relay');
  assert.equal(classifySource('openrouter'), 'relay');
  assert.equal(classifySource('my-relay'), 'relay');
  assert.equal(classifySource('deepseek-account'), 'official');
  assert.equal(classifySource('deepseek-api-key'), 'official');
  assert.equal(classifySource('deepseek-pro'), 'official');
  assert.equal(classifySource('', null), 'unknown');
  assert.equal(classifySource('some-custom', null), 'unknown');
  assert.equal(classifySource('deepseek-account', { kind: 'relay' }), 'relay');
  assert.equal(providerDisplayName('custom-siliconflow'), '硅基流动');
  assert.equal(providerDisplayName('siliconflow'), '硅基流动');
  assert.equal(providerDisplayName('kimi'), 'Kimi（Moonshot）');
  assert.equal(providerDisplayName('302ai'), '302.AI');
  assert.equal(providerDisplayName('ohmygpt'), 'OhMyGPT');
  assert.equal(providerDisplayName('codaapi'), 'CodaAPI');
  assert.equal(providerDisplayName('aihubmix'), 'AIHubMix');
  assert.equal(providerDisplayName('openrouter'), 'OpenRouter');
  assert.equal(providerDisplayName('custom-foo'), 'foo');
  assert.equal(providerDisplayName(''), '未知中转站');
  assert.equal(sourceLabel('official', 'deepseek-account'), '官方账号');
  assert.equal(sourceLabel('relay', 'custom-siliconflow'), '中转站 · 硅基流动');
  assert.equal(sourceLabel('unknown', 'whatever'), '未知来源');

  const event = {
    type: 'assistant/message', seq: 3, time: 5,
    data: { usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 2 }, message: { source: { provider: 'custom-siliconflow', model: 'm' } } },
  };
  const live = usageRecordFromEvent(event, 's', { now: 1 });
  const scanned = parseSessionLog(JSON.stringify(event), 's').records[0];
  assert.equal(live.source, 'relay');
  assert.equal(scanned.source, 'relay');
  assert.equal(live.provider, 'custom-siliconflow');
  assert.equal(scanned.provider, 'custom-siliconflow');
  assert.equal(live.schemaVersion, 2);
  assert.equal(scanned.schemaVersion, 2);

  const agg = aggregate([
    { sessionId: 's', time: 1, input: 1, cached: 0, cacheWrite: 0, output: 1, source: 'relay', provider: 'custom-siliconflow' },
    { sessionId: 's', time: 2, input: 2, cached: 0, cacheWrite: 0, output: 2, source: 'relay', provider: 'custom-siliconflow' },
    { sessionId: 's', time: 3, input: 3, cached: 0, cacheWrite: 0, output: 3, source: 'official', provider: 'deepseek-account' },
  ], { range: 'all', now: 10, pricing: { currency: 'CNY' } });
  assert.equal(agg.byStation.length, 1);
  assert.equal(agg.byStation[0].provider, 'custom-siliconflow');
  assert.equal(agg.byStation[0].calls, 2);
  assert.equal(agg.byStation[0].total, 6);

  const model = buildModel({
    sessionId: 's', now: 1, config: defaultConfig(),
    usage: { total: stats(), bySource: agg.bySource, byStation: agg.byStation },
  });
  assert.ok(model.usage.sourceRows.some((r) => r[0] === '官方账号'));
  assert.ok(model.usage.sourceRows.some((r) => r[0] === '中转站 · 硅基流动'));
});

test('U3 usage index 升 3 强制重扫一次', async () => {
  const env = tempEnv();
  mkdirSync(join(env.legacy, 'usage'), { recursive: true });
  writeFileSync(join(env.legacy, 'usage', 'index.json'), JSON.stringify({ schemaVersion: 2, files: { '/x': { records: [] } }, live: [] }));
  const store = new FileStore(env.legacy, silentLogger, { dshHome: env.dshHome, homeDir: env.homeDir });
  const index = store.readUsageIndex();
  assert.equal(index.schemaVersion, 3);
  assert.equal(index.rescanRequired, true);
  const emptySessions = join(env.base, 'sessions-empty');
  mkdirSync(emptySessions, { recursive: true });
  const ledger = new UsageLedger({ store, clock: { now: () => 1000 }, logger: silentLogger, sessionsRoot: emptySessions });
  await ledger.refresh();
  const raw = JSON.parse(readFileSync(join(env.legacy, 'usage', 'index.json'), 'utf8'));
  assert.equal(raw.schemaVersion, 3);
  assert.equal(raw.files['/x'], undefined);
});

function makeBalanceStore() {
  let saved = null;
  return {
    path: (...parts) => join('/tmp', 'balance-mock', parts.join('_')),
    readJSON: () => saved,
    writeJSON: (_file, value) => { saved = JSON.parse(JSON.stringify(value)); },
    get saved() { return saved; },
  };
}
const okResponse = (data) => ({ ok: true, status: 200, async json() { return data; } });
const settingsProvider = (provider, over = {}) => () => ({
  usage: { balance: { enabled: true, keySource: 'manual', provider, relayName: '', refreshSec: 300, ...over } },
});

test('U3 多 Provider 余额：ok / no-key / unsupported / TTL / 单飞 / 失败保留 / 隔离', async () => {
  // DeepSeek ok + TTL
  let now = 1000;
  let calls = 0;
  const urls = [];
  const store = makeBalanceStore();
  const mgr = createBalanceManager({
    store, config: settingsProvider('deepseek'), now: () => now, timeoutMs: 1000,
    readManualKey: (p) => (p === 'deepseek' ? 'sk-ds-secret' : ''),
    fetchImpl: async (url, opts) => {
      calls += 1; urls.push(url);
      assert.equal(opts.headers.authorization, 'Bearer sk-ds-secret');
      return okResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00', granted_balance: '10', topped_up_balance: '90' }] });
    },
  });
  let st = await mgr.get();
  assert.equal(st.status, 'ok');
  assert.equal(st.total, 100);
  assert.equal(st.currency, 'CNY');
  assert.equal(calls, 1);
  await mgr.get();
  assert.equal(calls, 1, 'TTL 内不重复联网');
  now += 301000;
  await mgr.get();
  assert.equal(calls, 2, '超过 TTL 重新查询');
  const persisted = store.saved;
  assert.equal(persisted.schemaVersion, 2);
  assert.ok(persisted.entries.deepseek);
  assert.equal(JSON.stringify(persisted).includes('sk-ds-secret'), false);

  // no-key 不联网
  let noKeyCalls = 0;
  const noKey = createBalanceManager({
    store: makeBalanceStore(), config: settingsProvider('deepseek'), now: () => 1, timeoutMs: 100,
    readManualKey: () => '', fetchImpl: async () => { noKeyCalls += 1; return okResponse({}); },
  });
  st = await noKey.get();
  assert.equal(st.status, 'no-key');
  assert.equal(noKeyCalls, 0);

  // single flight
  let flightCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const flight = createBalanceManager({
    store: makeBalanceStore(), config: settingsProvider('deepseek'), now: () => 1, timeoutMs: 1000,
    readManualKey: () => 'sk-x',
    fetchImpl: async () => {
      flightCalls += 1;
      await gate;
      return okResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1', granted_balance: '0', topped_up_balance: '1' }] });
    },
  });
  const p1 = flight.get(); const p2 = flight.get();
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(flightCalls, 1);
  assert.equal(r1.status, 'ok'); assert.equal(r2.status, 'ok');

  // 失败保留上次成功值
  let failNow = 5000;
  let failCalls = 0;
  const failStore = makeBalanceStore();
  const failMgr = createBalanceManager({
    store: failStore, config: settingsProvider('deepseek'), now: () => failNow, timeoutMs: 1000,
    readManualKey: () => 'sk-fail',
    fetchImpl: async () => {
      failCalls += 1;
      if (failCalls === 1) return okResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88', granted_balance: '0', topped_up_balance: '88' }] });
      return { ok: false, status: 500, async json() { return {}; } };
    },
  });
  await failMgr.get();
  failNow += 400000;
  st = await failMgr.get();
  assert.equal(st.status, 'error');
  assert.equal(st.total, 88);
  assert.ok(st.error);
  assert.equal(JSON.stringify(st).includes('sk-fail'), false);

  // 不支持 Provider 不联网
  let unsupportedCalls = 0;
  const unsupported = createBalanceManager({
    store: makeBalanceStore(), config: settingsProvider('deepseek'), now: () => 1, timeoutMs: 100,
    readManualKey: () => 'sk-x', fetchImpl: async () => { unsupportedCalls += 1; return okResponse({}); },
  });
  st = await unsupported.get({ provider: 'mystery' });
  assert.equal(st.status, 'unsupported');
  assert.equal(st.error, '该来源不支持余额查询');
  assert.equal(unsupportedCalls, 0);
  st = await unsupported.get({ provider: 'siliconflow' });
  assert.equal(st.status, 'unsupported');
  assert.equal(unsupportedCalls, 0);

  // 仅保留官方 Provider：Kimi 解析与端点；中转站不再有余额查询路径
  const kimi = createBalanceManager({
    store: makeBalanceStore(), config: settingsProvider('kimi'), now: () => 1, timeoutMs: 1000,
    readManualKey: (p) => (p === 'kimi' ? 'sk-kimi' : ''),
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.moonshot.cn/v1/users/me/balance');
      return okResponse({ data: { available_balance: '12.34', voucher_balance: '2.34', cash_balance: '10' } });
    },
  });
  st = await kimi.get();
  assert.equal(st.status, 'ok');
  assert.equal(st.total, 12.34);
  assert.equal(st.granted, 2.34);
  assert.equal(st.toppedUp, 10);
  assert.equal(st.currency, 'CNY');
  assert.equal(parseKimiBalance({ available_balance: 1 }).total, 1);
  assert.throws(() => parseKimiBalance({ data: { voucher_balance: 2 } }), /未找到可用余额字段/);
  assert.equal(parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '5', granted_balance: '1', topped_up_balance: '4' }] }).total, 5);
  for (const removed of ['302ai', 'ohmygpt', 'codaapi', 'aihubmix', 'openrouter']) {
    const removedCalls = [];
    const removedMgr = createBalanceManager({
      store: makeBalanceStore(), config: settingsProvider('deepseek'), now: () => 1, timeoutMs: 100,
      readManualKey: () => 'sk-x',
      fetchImpl: async (url) => { removedCalls.push(url); throw new Error(`should not fetch ${url}`); },
    });
    const removedState = await removedMgr.get({ provider: removed });
    assert.equal(removedState.status, 'unsupported');
    assert.equal(removedCalls.length, 0);
  }

  // Provider 切换不串数据
  let currentProvider = 'deepseek';
  const sharedStore = makeBalanceStore();
  const shared = createBalanceManager({
    store: sharedStore, config: () => ({ usage: { balance: { enabled: true, keySource: 'manual', provider: currentProvider, relayName: '', refreshSec: 300 } } }),
    now: () => 1, timeoutMs: 1000,
    readManualKey: (p) => `sk-${p}`,
    fetchImpl: async () => okResponse({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1', granted_balance: '0', topped_up_balance: '1' }] }),
  });
  await shared.get();
  currentProvider = 'kimi';
  const peeked = shared.peek();
  assert.equal(peeked.provider, 'kimi');
  assert.equal(peeked.total, null);
  assert.ok(sharedStore.saved.entries.deepseek);
  assert.ok(sharedStore.saved.entries.kimi);
});
