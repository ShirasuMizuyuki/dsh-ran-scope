#!/usr/bin/env node
// 本地 mock 测试：无需真实 LLM/DSH，覆盖步骤 1–3 与核心契约。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import vm from 'node:vm';
import { create } from '../lib/api/index.js';
import { createProfiles, detectProfile } from '../lib/profiles/index.js';
import { validateSummary } from '../lib/core/validate.js';
import { selectRange } from '../lib/engine/selector.js';
import { FileStore } from '../lib/stores/file-store.js';
import { loadCompartments } from '../lib/engine/recovery.js';
import { buildModel, stripTextOf, usageTotalNumber } from '../lib/ui/model.js';
import { usageView, mainView, contextView, settingsView } from '../lib/ui/native.js';
import { settingsModel, validateSettingsPatch, SETTINGS_FIELDS } from '../lib/settings/index.js';
import { migrateConfig, validateConfig, defaultConfig } from '../lib/stores/schema.js';
import { registerDshGoPanels, createHub } from '../lib/adapters/dsh/panels.js';
import { etagOf, notModified } from '../lib/ui/web.js';
import { renderUsagePNG } from '../lib/ui/export.js';
import { snapshotFromEvents, snapshotOfSession } from '../lib/adapters/dsh/host.js';
import { applyDsh } from '../lib/adapters/dsh/index.js';
import { evaluatePolicy } from '../lib/engine/policy.js';
import { dashboardPayload } from '../lib/ui/web.js';
import { createTagRegistry, registerToolTagging, registerTools } from '../lib/adapters/dsh/tools.js';
import { createEmergency, registerEmergency } from '../lib/adapters/dsh/emergency.js';
import { registerCommands } from '../lib/adapters/dsh/commands.js';
import { applyUsageSource } from '../lib/adapters/dsh/host.js';
import { turnNoteText } from '../lib/ui/model.js';
import { aggregate, dayKey, startOfDay, DEFAULT_TZ } from '../lib/ledger/aggregate.js';
import { costOf, DEFAULT_PRICING } from '../lib/ledger/pricing.js';

const log = (...a) => console.log('•', ...a);
let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; log(`PASS ${name}`); };

await test('profile detection', () => {
  assert.equal(detectProfile({ tools: ['cuigengji-revise', 'bash'], userText: '修复代码' }).profile, 'editing');
  assert.equal(detectProfile({ tools: ['bash', 'apply_patch'], userText: '续写小说' }).profile, 'coding');
  assert.equal(detectProfile({ tools: ['cuigengji-write'], userText: '审稿' }).profile, 'writing');
  assert.equal(detectProfile({ tools: [], userText: '帮我改稿，校对一致性' }).profile, 'editing');
  assert.equal(detectProfile({ tools: [], userText: '修复这个函数的报错并跑测试' }).profile, 'coding');
  assert.equal(detectProfile({ tools: [], userText: '续写下一章正文' }).profile, 'writing');
  assert.equal(detectProfile({ tools: [], userText: '你好', previous: 'coding' }).profile, 'coding');
  assert.equal(detectProfile({ tools: [], userText: '你好' }).profile, 'writing');
});

await test('summary validation fail-closed', () => {
  const ok = validateSummary({ profile: 'writing', summary: { p1: '人物甲在城门', p2: '进度', p3: '决策', p4: '下一拍' }, importance: 70, ledger: { work: '书' }, facts: [{ category: 'PLOT', text: '甲进入城门', importance: 80 }], events: [], userDirectives: [], openQuestions: [] }, 'writing');
  assert.equal(ok.ok, true);
  assert.equal(validateSummary({ profile: 'writing', summary: { p1: '' } }, 'writing').ok, false);
  assert.equal(validateSummary({ profile: 'coding', summary: { p1: 'x' } }, 'writing').ok, false);
  assert.equal(validateSummary({ profile: 'writing', summary: { p1: '甲'.repeat(600) } }, 'writing').ok, false);
  assert.equal(validateSummary(null, 'writing').ok, false);
});

await test('selector protects tail, system, tool pairing and caps input', () => {
  const nodes = [{ seq: 0, role: 'system', text: 'sys', tokens: 100, protected: true }];
  for (let i = 1; i <= 24; i += 1) nodes.push({ seq: i, role: i % 2 ? 'user' : 'assistant', text: 'x', tokens: 600, callIds: [] });
  const sel = selectRange(nodes, { profileDef: { id: 'writing', tailProtect: 16 }, maxInputTokens: 24000 });
  assert.equal(sel.ok, true);
  assert.equal(sel.count, 8); // 24 eligible - 16 protected
  assert.ok(sel.seqs.every((s) => s > 0));
  assert.equal(sel.coveredTokens, 4800);
  // tool pairing: assistant at idx 7 has call, result at idx 8 outside candidate end 8 (0-based eligible)
  const paired = nodes.map((n) => ({ ...n }));
  paired[8] = { ...paired[8], role: 'assistant', callIds: ['c1'] };
  paired[9] = { ...paired[9], role: 'tool', callId: 'c1' };
  const s2 = selectRange(paired, { profileDef: { id: 'writing', tailProtect: 16 }, maxInputTokens: 24000 });
  assert.equal(s2.ok, true);
  assert.ok(s2.count < 8, 'must back off to avoid splitting call/result');
  // too small
  assert.equal(selectRange(nodes.slice(0, 6), { profileDef: { id: 'writing', tailProtect: 16 } }).ok, false);
});

function makeSnapshot(sessionId = 'sess-1', extra = {}) {
  const nodes = [];
  for (let i = 0; i < 30; i += 1) {
    nodes.push({ seq: i, role: i % 2 ? 'user' : 'assistant', type: i % 2 ? 'user/message' : 'assistant/message', text: `第${i}段内容 `.repeat(80), tokens: 800, callIds: [] });
  }
  return { sessionId, window: 10000, usedTokens: 7000, nodes, tools: [], lastUserText: '续写下一章正文', workspace: '/tmp/book', route: { provider: 'mock', model: 'mock-model' }, ...extra };
}
function validOutput(profile = 'writing') {
  return {
    profile,
    summary: { p1: '人物甲在城门等待，状态稳定。', p2: '场景进度：待入城。', p3: '保持原计划。', p4: '下一拍入城。' },
    importance: 70,
    ledger: { work: '测试书', chapter: '第一章', sceneGoal: '入城' },
    facts: [{ category: 'PLOT', text: '甲在城门等待', importance: 80 }],
    events: ['入城前等待'],
    userDirectives: ['保持文风'],
    openQuestions: [],
  };
}
function mockLlm(outputs) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async run(req) {
      calls.push(req);
      const out = outputs[Math.min(i, outputs.length - 1)]; i += 1;
      return { text: typeof out === 'string' ? out : JSON.stringify(out) };
    },
  };
}
function fakeSurface(record) {
  return {
    async commitCompaction(arg) {
      record.push(arg);
      return { startSeq: 100, summarySeq: 101, replaceSeq: 102, endSeq: 103 };
    },
    async expandCompartment() { return { ok: true }; },
  };
}

await test('step 1–2: shadow plans and never writes session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-shadow-'));
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const llm = mockLlm([validOutput()]);
  const api = create({ storage: root, llm, logger });
  const snap = makeSnapshot('shadow-sess');
  api._internal.emitter; // noop
  api.sources.register({ id: 'mock', scope: 'session', read: () => snap });
  const commits = [];
  api._internal.setSurfaceProvider(fakeSurface(commits));
  const res = await api.context.compressNow('shadow-sess');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'shadow');
  assert.equal(res.published, false);
  assert.equal(commits.length, 0);
  assert.equal(llm.calls.length, 0, 'shadow must not call LLM');
  assert.ok(logs.some((m) => m.includes('计划压缩（shadow）')), logs.join('\n'));
  const store = new FileStore(root, logger);
  assert.equal(loadCompartments(store, 'shadow-sess').length, 0);
});

await test('step 3: on publishes, persists, promotes memory, survives restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-on-'));
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const llm = mockLlm([validOutput()]);
  const api = create({ storage: root, llm, logger });
  const upd = api.config.update({ engine: { enabled: 'on', profile: 'auto', executeThreshold: 60, forceThreshold: 85 } });
  assert.equal(upd.ok, true);
  const snap = makeSnapshot('on-sess');
  api.sources.register({ id: 'mock', scope: 'session', read: () => snap });
  const commits = [];
  api._internal.setSurfaceProvider(fakeSurface(commits));
  const events = [];
  api.events.on('compartment:created', (p) => events.push(p));
  const res = await api.context.compressNow('on-sess', { sourceCommandId: 'ctx-wrapup' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'on');
  assert.equal(res.published, true);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].sessionId, 'on-sess');
  assert.equal(commits[0].sourceCommandId, 'ctx-wrapup');
  assert.ok(res.result.compartment.summaryTokens > 0);
  assert.equal(events.length, 1);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].provider, 'mock');
  const store = new FileStore(root, logger);
  const comps = loadCompartments(store, 'on-sess');
  assert.equal(comps.length, 1);
  assert.equal(comps[0].profile, 'writing');
  assert.ok(store.readOriginal(comps[0].originalRef));
  // 重启：新实例读取同一数据目录
  const api2 = create({ storage: root, logger });
  const listed = await api2.context.compartments('on-sess');
  assert.equal(listed.compartments.length, 1);
  const mem = api2.memory.search('城门');
  assert.equal(mem.ok, true);
  assert.ok(mem.records.length >= 1);
});

await test('invalid JSON / over-budget summary fails closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-bad-'));
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const bad = mockLlm(['not-json', JSON.stringify({ ...validOutput(), summary: { p1: '' } })]);
  const api = create({ storage: root, llm: bad, logger });
  api.config.update({ engine: { enabled: 'on', executeThreshold: 60 } });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('bad-sess') });
  const commits = [];
  api._internal.setSurfaceProvider(fakeSurface(commits));
  const fails = [];
  api.events.on('compression:failed', (p) => fails.push(p));
  const res = await api.context.compressNow('bad-sess');
  assert.equal(res.ok, false);
  assert.equal(res.published, false);
  assert.equal(commits.length, 0);
  assert.equal(fails.length, 1);
  assert.equal(bad.calls.length, 2, 'retry at most once');
  assert.equal(loadCompartments(new FileStore(root, logger), 'bad-sess').length, 0);
});

await test('usage ledger scans jsonl/zstd incrementally, live dedupe and aggregates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-ledger-'));
  const sessionsRoot = mkdtempSync(join(tmpdir(), 'rs-sessions-'));
  const proj = join(sessionsRoot, '--proj--', 'session-a');
  mkdirSync(proj, { recursive: true });
  const now = Date.now();
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: 'session-a' }),
    JSON.stringify({ type: 'assistant/message', seq: 1, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 20 }, message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } } } }),
    JSON.stringify({ type: 'assistant/message', seq: 2, time: now, data: { turn: 2, step: 1, usage: { inputTokens: 200, outputTokens: 30 }, message: { source: { provider: 'relay-x', model: 'deepseek-chat' } } } }),
  ];
  writeFileSync(join(proj, 'session.v4.jsonl'), lines.join('\n') + '\n');
  const proj2 = join(sessionsRoot, '--proj2--', 'session-b');
  mkdirSync(proj2, { recursive: true });
  const zlines = [
    JSON.stringify({ type: 'session', version: 4, id: 'session-b' }),
    JSON.stringify({ type: 'assistant/message', seq: 0, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5 }, message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } } } }),
  ];
  writeFileSync(join(proj2, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(zlines.join('\n') + '\n')));
  const api = create({ storage: root, sessionsRoot });
  await api._internal.refreshUsage();
  const all = api.usage.summary('all');
  assert.equal(all.total.calls, 3);
  assert.equal(all.total.total, 100 + 50 + 10 + 20 + 200 + 30 + 10 + 5);
  assert.equal(all.total.input, 310);
  assert.equal(all.total.cached, 50);
  assert.equal(all.bySource.find((s) => s.source === 'relay').calls, 1);
  assert.equal(api.usage.summary('all', 'session-a').total.calls, 2);
  const recs = api.usage.records('all', { limit: 50 });
  assert.equal(recs.records.length, 3);
  assert.equal(api._internal.ledger.stats().files, 2);
  // live duplicate: 必须与扫描去重，不重复计数
  api._internal.ledger.noteLive('session-a', { type: 'assistant/message', seq: 1, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 20 }, message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } } } });
  assert.equal(api.usage.summary('all').total.calls, 3);
  // 增量：再次扫描不重复
  await api._internal.refreshUsage();
  assert.equal(api.usage.summary('all').total.calls, 3);
  assert.equal(api.usage.summary('today').total.calls >= 0, true);
  assert.ok(String(all.note).length > 0);
});

await test('public API returns pure JSON, capabilities and events contract', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-api-'));
  const api = create({ storage: root });
  const cap = api.capabilities();
  assert.deepEqual(JSON.parse(JSON.stringify(cap)), cap);
  assert.equal(cap.apiVersion, '1');
  assert.equal(cap.engineVersion, '2.4.1');
  assert.deepEqual(cap.profiles, ['writing', 'editing', 'coding']);
  assert.ok(cap.schemas.compartment);
  assert.deepEqual(JSON.parse(JSON.stringify(api.config.get())), api.config.get());
  const status = await api.context.status('missing');
  assert.deepEqual(JSON.parse(JSON.stringify(status)), status);
  assert.equal(status.ok, false);
  const badCfg = api.config.update({ engine: { enabled: 'bogus' } });
  assert.equal(badCfg.ok, false);
  const mem = await api.memory.propose({ scope: 'session', category: 'PLOT', text: '公开 API 记忆', source: 'test' });
  assert.equal(mem.ok, true);
  const search = api.memory.search('记忆');
  assert.equal(search.records.length, 1);
  for (const name of ['profiles', 'sources', 'summarizers', 'embeddings', 'events', 'context', 'memory', 'usage', 'config']) assert.ok(api[name], name);
});

await test('shared model, ETag/304, PNG export, DSH snapshot normalization', async () => {
  const model = buildModel({
    sessionId: 's1', now: 1700000000000, profile: 'coding', profileBasis: 'tool',
    snapshot: { window: 1000, usedTokens: 800, nodes: [], workspace: '/w' },
    compartments: [{ id: 'rc_1', seqStart: 1, seqEnd: 9, profile: 'coding', importance: 70, coveredTokens: 8000, summaryTokens: 400, summary: { p1: '实现了接口' }, ledger: { goal: '重构', files: [{ path: 'a.js' }], errors: [{ text: 'E', resolved: false }], tests: [{ what: 'unit', result: 'pass' }] }, expanded: false }],
    memory: { total: 2, session: 1, project: 1 },
    usage: { total: { total: 1234, calls: 2, cost: 0.01, cacheHitRate: 50 }, byModel: [], bySource: [], byDay: [] },
    ledgerStats: { records: 2, files: 1 }, embedding: { enabled: false, providers: [] },
  });
  assert.equal(model.main.pressureText, '80%');
  assert.equal(model.main.profileText, '编程 · 工具');
  assert.ok(model.main.profileRows.some((r) => r[0] === '当前任务' && r[1] === '重构'));
  assert.ok([...stripTextOf(model)].length <= 24);
  const etag = etagOf(JSON.stringify(model));
  assert.equal(notModified(etag, etag), true);
  assert.equal(notModified('"other"', etag), false);
  assert.equal(notModified(undefined, etag), false);
  const png = renderUsagePNG({ total: { total: 100, calls: 1, input: 10, cached: 5, cacheWrite: 0, output: 20, cost: 0.01, cacheHitRate: 33.3 }, currency: 'CNY' });
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const snap = snapshotFromEvents({
    sessionId: 'dsh-1',
    events: [
      { seq: 0, type: 'system/message', data: { message: { content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' },
      { seq: 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: '帮我续写下一章' }] } }, surfaceOp: 'append' },
      { seq: 2, type: 'tool/call', data: { name: 'bash', callId: 'c1' } },
      { seq: 3, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } }, surfaceOp: 'append' },
      { seq: 4, type: 'request/context', data: { contextWindow: 1048576, provider: 'p', model: 'm' } },
    ],
    surfaceSeqs: [0, 1, 3],
  });
  assert.equal(snap.window, 1048576);
  assert.equal(snap.nodes.length, 3);
  assert.equal(snap.nodes[2].role, 'tool');
  assert.equal(snap.nodes[2].callId, 'c1');
  assert.equal(snap.route.provider, 'p');
  assert.ok(snap.tools.includes('bash'));
});


await test('DSH adapter: pre-step shadow logs only, then switch on writes compaction events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-adapter-'));
  const logs = [];
  const listeners = new Map();
  const appended = [];
  let nextSeq = 200;
  const events = [{ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'system baseline' }] } } }];
  for (let i = 1; i < 30; i += 1) {
    const type = i % 2 ? 'user/message' : 'assistant/message';
    events.push({ seq: i, type, surfaceOp: 'append', data: { message: { role: i % 2 ? 'user' : 'assistant', content: [{ type: 'text', text: `第${i}段 ${'内容'.repeat(500)}` }] } } });
  }
  events.push({ seq: 100, type: 'request/context', data: { contextWindow: 20000, provider: 'mock', model: 'mock-model' } });
  const session = {
    id: 'pre-1', header: { cwd: '/tmp/book' }, surface: { nodes: Array.from({ length: 30 }, (_, i) => i) },
    snapshotEvents: () => events,
    append(type, data, opts) {
      const e = { type, seq: nextSeq++, data, ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) };
      appended.push(e);
      if (type === 'user/message' && opts?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = opts.surfaceOp;
        const nodes = session.surface.nodes; const a = nodes.indexOf(startSeq); const b = nodes.indexOf(endSeq);
        if (a >= 0 && b >= a) nodes.splice(a, b - a + 1, e.seq);
      }
      return e;
    },
  };
  const output = validOutput();
  const fakeCtx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    on(name, fn) { (listeners.get(name) ?? listeners.set(name, new Set()).get(name)).add(fn); return () => {}; },
    inject() { return () => {}; },
    effect(fn) { const d = fn(); return d; },
    provide() {},
    llm: { async *stream() { yield { type: 'text-delta', text: JSON.stringify(output) }; yield { type: 'finish', reason: 'stop' }; } },
  };
  const core = await applyDsh(fakeCtx, { dataRoot: root });
  const preStep = [...listeners.get('agent/pre-step')][0];
  assert.equal(typeof preStep, 'function');
  const decision = await preStep({ agent: { session }, turn: 1, step: 0 }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(decision.kind, 'enter');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(logs.some((m) => m.includes('计划压缩（shadow）')), logs.join('\n'));
  assert.equal(appended.length, 0, 'shadow must not write the session');
  // 切 on
  const upd = core.api.config.update({ engine: { enabled: 'on', profile: 'auto' } });
  assert.equal(upd.ok, true);
  await preStep({ agent: { session }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
  await new Promise((r) => setTimeout(r, 120));
  const types = appended.map((e) => e.type);
  assert.deepEqual(types, ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'], types.join(','));
  const replace = appended.find((e) => e.type === 'user/message');
  assert.equal(replace.surfaceOp.op, 'replace');
  assert.ok(replace.data.content[0].text.startsWith('[compacted rc_'));
  assert.equal(replace.data.source.kind, 'compact-checkpoint');
  assert.ok(logs.some((m) => m.includes('压缩完成')), logs.join('\n'));
  // 重启后隔间仍在
  assert.equal(loadCompartments(new FileStore(root), 'pre-1').length, 1);
  // off 模式不再计划
  core.api.config.update({ engine: { enabled: 'off' } });
  const before = appended.length; const logBefore = logs.length;
  await preStep({ agent: { session }, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(appended.length, before);
  assert.equal(logs.slice(logBefore).some((m) => m.includes('计划压缩')), false);
});


await test('F1 cooldown blocks auto and force, manual ignores cooldown', () => {
  const cfg = { engine: { enabled: 'on', executeThreshold: 65, forceThreshold: 85, cooldownSec: 180 } };
  const now = 1000000;
  for (const used of [7000, 9000]) {
    const blocked = evaluatePolicy({ usedTokens: used, contextWindow: 10000, config: cfg, now, lastCompactionAt: now - 10000 });
    assert.equal(blocked.trigger, false); assert.equal(blocked.level, 'cooldown');
  }
  const after = evaluatePolicy({ usedTokens: 7000, contextWindow: 10000, config: cfg, now, lastCompactionAt: now - 181000 });
  assert.equal(after.trigger, true); assert.equal(after.level, 'auto');
  const forceAfter = evaluatePolicy({ usedTokens: 9000, contextWindow: 10000, config: cfg, now, lastCompactionAt: now - 181000 });
  assert.equal(forceAfter.level, 'force');
  const manual = evaluatePolicy({ usedTokens: 1000, contextWindow: 10000, config: cfg, manual: true, now, lastCompactionAt: now - 1000 });
  assert.equal(manual.trigger, true); assert.equal(manual.level, 'manual');
});

await test('F2 engine.protectTail overrides profile default', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-tail-'));
  const api = create({ storage: root });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('tail-sess') });
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  const def = await api.context.compressNow('tail-sess');
  assert.equal(def.plan.count, 14); // 30 - 16
  assert.equal(def.plan.protectedTail, 16);
  const upd = api.config.update({ engine: { protectTail: { writing: 4 } } });
  assert.equal(upd.ok, true);
  const res = await api.context.compressNow('tail-sess');
  assert.equal(res.plan.count, 26); // 30 - 4
  assert.equal(res.plan.protectedTail, 4);
});

await test('F5 failed publish is hidden/failed, rawOutput is model text, retry works', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f5-'));
  const logger = { info() {}, warn() {}, error() {} };
  const raw = `\n  ${JSON.stringify(validOutput())}  \n`;
  const llm = mockLlm([raw]);
  const api = create({ storage: root, llm, logger });
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('f5-sess') });
  let fail = true; const commits = [];
  api._internal.setSurfaceProvider({
    async commitCompaction(arg) { commits.push(arg); if (fail) throw new Error('host write failed'); return { replaceSeq: 1 }; },
  });
  const first = await api.context.compressNow('f5-sess');
  assert.equal(first.ok, false); assert.equal(first.published, false);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].rawText, raw, 'rawOutput must equal model raw text');
  const store = new FileStore(root, logger);
  assert.equal(loadCompartments(store, 'f5-sess').length, 0, 'failed compartment hidden');
  const all = loadCompartments(store, 'f5-sess', { includeUncommitted: true });
  assert.equal(all.length, 1); assert.equal(all[0].status, 'failed');
  assert.equal((await api.context.compartments('f5-sess')).compartments.length, 0);
  fail = false;
  const second = await api.context.compressNow('f5-sess');
  assert.equal(second.ok, true); assert.equal(second.published, true);
  assert.equal(second.result.compartment.status, 'committed');
  assert.equal((await api.context.compartments('f5-sess')).compartments.length, 1);
  assert.equal(loadCompartments(store, 'f5-sess').length, 1);
});

await test('F7 context.expand returns persisted original and survives restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f7-'));
  const logger = { info() {}, warn() {} };
  const api = create({ storage: root, llm: mockLlm([validOutput()]), logger });
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('f7-sess') });
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  const res = await api.context.compressNow('f7-sess');
  assert.equal(res.ok, true);
  const id = res.result.compartment.id;
  const exp = await api.context.expand(id);
  assert.equal(exp.ok, true);
  assert.equal(exp.compartment.expanded, true);
  assert.equal(exp.original.compartmentId, id);
  assert.equal(exp.original.nodes.length, res.plan.seqs.length);
  assert.deepEqual(exp.original.nodes.map((n) => n.seq), res.plan.seqs);
  // 重启后仍可展开
  const api2 = create({ storage: root, logger });
  const exp2 = await api2.context.expand(id);
  assert.equal(exp2.ok, true); assert.equal(exp2.original.nodes.length, exp.original.nodes.length);
  const list = await api2.context.compartments('f7-sess');
  assert.equal(list.compartments[0].expanded, true);
  const missing = await api2.context.expand('rc_missing');
  assert.equal(missing.ok, false); assert.equal(missing.code, 'RANSCOPE_NOT_FOUND');
});

await test('F9/F10 unified profile resolver and multi-source context blocks reach prompt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f9-'));
  const logger = { info() {}, warn() {} };
  const llm = mockLlm([validOutput('editing')]);
  const api = create({ storage: root, llm, logger });
  api.config.update({ engine: { enabled: 'on', profile: 'auto', executeThreshold: 60 } });
  const snap = makeSnapshot('f9-sess');
  snap.tools = ['cuigengji-revise']; snap.lastUserText = '看这里';
  api.sources.register({ id: 'dsh', scope: 'session', priority: 10, read: () => snap });
  api.sources.register({ id: 'cuigengji', scope: 'session', priority: 5, timeoutMs: 100, read: () => ({ contextBlocks: [{ kind: 'work', title: '作品', text: '外部作品设定提示：主角怕水' }], work: '测试作品' }) });
  api.sources.register({ id: 'slow', scope: 'session', priority: 1, timeoutMs: 20, read: () => new Promise((r) => setTimeout(() => r({ contextBlocks: [{ text: '超时源不应出现' }] }), 200)) });
  const merged = await api._internal.snapshotOf('f9-sess');
  assert.equal(merged.nodes.length, 30);
  assert.ok(merged.contextBlocks.some((b) => b.text.includes('主角怕水')));
  assert.ok(merged.contextBlocks.some((b) => b.kind === 'work' && b.title === '作品'));
  assert.equal(merged.contextBlocks.some((b) => b.text.includes('超时源')), false);
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  const res = await api.context.compressNow('f9-sess');
  assert.equal(res.ok, true);
  assert.equal(res.plan.profile, 'editing');
  assert.equal(commits.length, 1);
  assert.ok(llm.calls[0].user.includes('外部作品设定提示：主角怕水'), 'external block must enter prompt');
  assert.equal(llm.calls[0].profile, 'editing');
  // dashboard 与压缩计划同档
  const core = { api, internal: api._internal };
  const dash = await dashboardPayload(core, { sessionId: 'f9-sess' });
  assert.equal(dash.main.profileText, '编辑 · 工具');
  assert.equal(dash.profileBasis, undefined);
  // 连续两轮无新信号沿用上一档（previous）
  const snap2 = makeSnapshot('f9-sess2'); snap2.tools = ['cuigengji-revise']; snap2.lastUserText = '看这里';
  api.sources.register({ id: 'dsh2', scope: 'session', priority: 20, read: () => snap2 });
  // dsh 仍优先；改用单独 core 检查 resolveProfile 的 previous 行为
  const r0 = api._internal.resolveProfile('prev-sess', { tools: ['bash'], lastUserText: 'x' });
  assert.equal(r0.profile, 'coding');
  const r1 = api._internal.resolveProfile('prev-sess', { tools: [], lastUserText: '你好' });
  assert.equal(r1.profile, 'coding'); assert.equal(r1.basis, 'previous');
  const st = await api.context.status('f9-sess');
  assert.equal(st.profile, 'editing');
});


await test('F3 tool tagging via tools/post-execute and ctx_reduce by tag/seq/ref', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f3-'));
  const logger = { info() {}, warn() {} };
  const store = new FileStore(root, logger);
  store.ensure();
  const tags = createTagRegistry(store, logger);
  let postListener;
  const tagCtx = { on(name, fn) { if (name === 'tools/post-execute') postListener = fn; return () => {}; } };
  registerToolTagging(tagCtx, { internal: { logger } }, tags, logger);
  const bigText = '大工具输出内容'.repeat(200);
  const exec = { callId: 'call-1', name: 'bash', agent: { session: { id: 'tag-sess' } } };
  const result = { isError: false, content: [{ type: 'text', text: bigText }] };
  const d1 = await postListener(exec, result, async () => ({ kind: 'accept' }));
  assert.equal(d1.kind, 'accept');
  assert.ok(d1.content[0].text.startsWith('[rc#1] '));
  assert.equal(tags.resolveTag('tag-sess', '1').callId, 'call-1');
  assert.equal(tags.resolveTag('tag-sess', '1').seq, null);
  tags.bind('tag-sess', 'call-1', 42);
  assert.equal(tags.resolveTag('tag-sess', '[rc#1]').seq, 42);
  // 小输出不打包
  const d2 = await postListener({ callId: 'call-2', agent: exec.agent }, { isError: false, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }));
  assert.equal(d2.content, undefined);
  // 持久化：新实例仍可解析
  const tags2 = createTagRegistry(store, logger);
  assert.equal(tags2.resolveTag('tag-sess', '1').seq, 42);
  // ctx_reduce 仅传 tag
  const api = create({ storage: root, logger });
  const reduceCalls = [];
  api._internal.setSurfaceProvider({ async reduceToolResult(ref) { reduceCalls.push(ref); return { seq: 99, originalSeq: ref.seq }; } });
  const core = { api, internal: api._internal };
  const toolMap = {};
  const scope = { tools: { register(def) { toolMap[def.name] = def; return () => {}; } } };
  const active = new Map(); active.set('tag-sess', { snapshotEvents: () => [] });
  await registerTools(scope, core, active, null, tags);
  const red = await toolMap.ctx_reduce.execute({ tag: '1' }, { agent: { session: { id: 'tag-sess' } } });
  assert.equal(red.ok, true);
  assert.equal(reduceCalls.length, 1);
  assert.equal(reduceCalls[0].seq, 42);
  const missing = await toolMap.ctx_reduce.execute({ tag: '99' }, { agent: { session: { id: 'tag-sess' } } });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'RANSCOPE_TAG_NOT_FOUND');
  const bySeq = await toolMap.ctx_reduce.execute({ seq: 7 }, { agent: { session: { id: 'tag-sess' } } });
  assert.equal(bySeq.ok, true); assert.equal(reduceCalls[1].seq, 7);
  const byRef = await toolMap.ctx_reduce.execute({ ref: 'tag-sess:8' }, { agent: { session: { id: 'tag-sess' } } });
  assert.equal(byRef.ok, true); assert.equal(reduceCalls[2].seq, 8);
  const bad = await toolMap.ctx_reduce.execute({}, { agent: { session: { id: 'tag-sess' } } });
  assert.equal(bad.ok, false); assert.equal(bad.error.code, 'RANSCOPE_BAD_REF');
});

await test('F4 request-error emergency reclaims oldest unprotected tool results only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f4-'));
  const logger = { info: () => {}, warn: () => {} };
  const api = create({ storage: root, logger });
  const core = { api, internal: api._internal };
  const events = [{ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'sys' }] } } }];
  for (let i = 1; i < 30; i += 1) {
    if (i === 11 || i === 13) events.push({ seq: i, type: 'tool/result', surfaceOp: 'append', data: { message: { role: 'tool', toolCallId: `c${i}`, content: [{ type: 'text', text: `工具结果${i} ${'很长的内容'.repeat(400)}` }] } } });
    else events.push({ seq: i, type: i % 2 ? 'user/message' : 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: `消息${i} ${'内容'.repeat(300)}` }] } } });
  }
  events.push({ seq: 100, type: 'request/context', data: { contextWindow: 10000, provider: 'p', model: 'm' } });
  const session = { id: 'emg-sess', header: { cwd: '/tmp' }, surface: { nodes: Array.from({ length: 30 }, (_, i) => i) }, snapshotEvents: () => events };
  const dropped = [];
  const fakeSurface = { async reduceToolResult(ref) { dropped.push(ref.seq); return { seq: ref.seq }; } };
  api._internal.setSurfaceProvider(fakeSurface);
  const active = new Map();
  const hub = { notified: 0, notify() { this.notified += 1; } };
  const emergency = createEmergency({ core, surface: fakeSurface, activeSessions: active, logger, hub });
  let errListener;
  registerEmergency({ on(name, fn) { if (name === 'agent/request-error') errListener = fn; return () => {}; } }, emergency, logger);
  const payload = { agent: { session }, turn: 1, step: 2, provider: 'p', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } };
  const action = await errListener(payload, async () => undefined);
  assert.deepEqual(action, { kind: 'retry' });
  assert.ok(dropped.length >= 1);
  assert.equal(dropped.includes(11), true);
  assert.equal(dropped.some((seq) => seq >= 14), false, 'protected tail untouched');
  assert.equal(dropped.includes(13) && dropped.length > 1, false, 'stops after enough tokens');
  // 同一 turn/step 不重复触发
  const n = dropped.length;
  const again = await errListener(payload, async () => undefined);
  assert.equal(again, undefined); assert.equal(dropped.length, n);
  // 普通错误不触发
  const before = dropped.length;
  const normal = await errListener({ ...payload, failure: { code: 'RATE_LIMIT' } }, async () => undefined);
  assert.equal(normal, undefined); assert.equal(dropped.length, before);
  assert.equal(hub.notified >= 1, true);
});

await test('F6 recompress updates latest compartment without surface, flush persists pending tasks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f6-'));
  const logger = { info: () => {}, warn: () => {} };
  const out1 = validOutput('writing');
  const out2 = { ...validOutput('writing'), summary: { p1: '重算后的第一段', p2: 'p2', p3: 'p3', p4: 'p4' } };
  const llm = mockLlm([out1, out2, out1]);
  const api = create({ storage: root, llm, logger });
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('f6-sess') });
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  const first = await api.context.compressNow('f6-sess');
  assert.equal(first.ok, true);
  const id = first.result.compartment.id;
  const before = commits.length;
  const re = await api.context.recompress('f6-sess');
  assert.equal(re.ok, true, JSON.stringify(re));
  assert.equal(re.updatedSurface, false);
  assert.equal(commits.length, before, 'recompress must not write surface');
  assert.equal(re.compartment.id, id);
  assert.equal(re.compartment.summary.p1, '重算后的第一段');
  assert.equal(re.compartment.revision, 1);
  const list = await api.context.compartments('f6-sess');
  assert.equal(list.compartments.length, 1);
  assert.equal(list.compartments[0].summary.p1, '重算后的第一段');
  // flush pending 操作
  api._internal.storage.appendSession('f6-sess', { t: 'operation', op: 'compress-pending', taskId: 'task-x', at: 123, profile: 'writing', seqStart: 1, seqEnd: 5 });
  const fl = await api.context.flush('f6-sess');
  assert.equal(fl.ok, true); assert.equal(fl.flushed, 1); assert.equal(fl.tasks[0].taskId, 'task-x');
  const pending = JSON.parse(readFileSync(api._internal.storage.path('pending.json'), 'utf8'));
  assert.equal(pending.schemaVersion, 1); assert.equal(pending.tasks[0].taskId, 'task-x');
  api._internal.storage.appendSession('f6-sess', { t: 'operation', op: 'pending-done', taskId: 'task-x', at: 124 });
  const fl2 = await api.context.flush('f6-sess');
  assert.equal(fl2.flushed, 0);
});

await test('F6 commands wrapup/recomp/flush have distinct behavior', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-cmd-'));
  const logger = { info: () => {}, warn: () => {} };
  const llm = mockLlm([validOutput('writing'), { ...validOutput('writing'), summary: { p1: '命令重算结果', p2: 'b', p3: 'c', p4: 'd' } }, validOutput('writing')]);
  const api = create({ storage: root, llm, logger });
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('cmd-sess') });
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  const core = { api, internal: api._internal };
  const defs = {};
  const scope = { commands: { register(def) { defs[def.name] = def; return () => {}; } } };
  registerCommands(scope, core, {}, new Map(), null, { notify() {} });
  assert.deepEqual(Object.keys(defs).sort(), ['ctx-flush', 'ctx-recomp', 'ctx-status', 'ctx-wrapup']);
  const inv = ({ agent: { session: { id: 'cmd-sess' } } });
  const w = await defs['ctx-wrapup'].handler(inv);
  assert.equal(w.kind, 'success'); assert.ok(w.text.includes('已压缩'), w.text);
  const n = commits.length;
  const r = await defs['ctx-recomp'].handler(inv);
  assert.equal(r.kind, 'success'); assert.ok(r.text.includes('已重算'), r.text);
  assert.equal(commits.length, n, 'recomp must not call surface');
  api._internal.storage.appendSession('cmd-sess', { t: 'operation', op: 'compress-pending', taskId: 'task-cmd', at: 1 });
  const f = await defs['ctx-flush'].handler(inv);
  assert.equal(f.kind, 'success'); assert.ok(f.text.includes('已落盘待处理压缩任务 1'), f.text);
});

await test('F8 usage priority: ledger record > host reported > estimate', () => {
  const ledgerWith = { records() { return { records: [{ time: 1, seq: 1, input: 30, cached: 40, cacheWrite: 5, output: 10 }, { time: 2, seq: 2, input: 100, cached: 200, cacheWrite: 50, output: 20 }] }; } };
  const snap = { usedTokens: 999, usedTokensEstimate: 999, reportedTokens: 555, nodes: [] };
  const a = applyUsageSource(snap, ledgerWith, 's');
  assert.equal(a.usedTokens, 350); assert.equal(a.usageSource, 'ledger');
  const b = applyUsageSource(snap, { records() { return { records: [] }; } }, 's');
  assert.equal(b.usedTokens, 555); assert.equal(b.usageSource, 'ledger');
  const c = applyUsageSource({ usedTokens: 999, usedTokensEstimate: 999, reportedTokens: 0, nodes: [] }, { records() { return { records: [] }; } }, 's');
  assert.equal(c.usedTokens, 999); assert.equal(c.usageSource, 'estimate');
  const hostSnap = snapshotFromEvents({
    sessionId: 'hs',
    events: [
      { seq: 0, type: 'assistant/message', time: 10, data: { usage: { inputTokens: 11, cacheReadTokens: 22, cacheWriteTokens: 3, outputTokens: 4 }, message: { source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'x' }] } } },
    ],
    surfaceSeqs: [],
  });
  assert.equal(hostSnap.reportedTokens, 36);
  assert.equal(hostSnap.usedTokens, 36);
  assert.equal(hostSnap.usageSource, 'ledger');
});


await test('F11 API contract: protected profiles, summarizer routing, embeddings, config rejection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f11-'));
  const logger = { info: () => {}, warn: () => {} };
  const llm = mockLlm([validOutput('writing')]);
  const api = create({ storage: root, llm, logger });
  const cap = api.capabilities();
  assert.equal(cap.features.includes('provenance'), false);
  assert.equal(api.events.emit, undefined, 'public events.emit removed');
  const prot = api.profiles.register({ id: 'writing', label: '覆盖' });
  assert.equal(prot.ok, false); assert.equal(prot.code, 'RANSCOPE_PROFILE_PROTECTED');
  const badTail = api.config.update({ engine: { protectTail: { writing: -1 } } });
  assert.equal(badTail.ok, false); assert.equal(badTail.code, 'RANSCOPE_CONFIG_INVALID');
  const badCmd = api.config.update({ commands: { canonical: { wrapup: 'Bad Name' } } });
  assert.equal(badCmd.ok, false); assert.equal(badCmd.code, 'RANSCOPE_CONFIG_INVALID');
  // embeddings 注册与 dashboard 展示（v3：vector.enabled/provider）
  const er = api.embeddings.register({ id: 'vec-test', async run() { return [0.1]; } });
  assert.equal(er.ok, true);
  const vecUpd = api.config.update({ vector: { enabled: 'auto', provider: 'vec-test' } });
  assert.equal(vecUpd.ok, true, JSON.stringify(vecUpd));
  const core = { api, internal: api._internal };
  const dash = await dashboardPayload(core, {});
  assert.equal(dash.embedding.statusText, '已启用');
  assert.ok(dash.embedding.providerText.includes('vec-test'));
  assert.equal(dash.embedding.providerText.includes('无外部 Provider'), false);
  // summarizer 按配置路由
  let customCalls = 0;
  api.summarizers.register({ id: 'custom', async run() { customCalls += 1; return JSON.stringify(validOutput('writing')); } });
  const list = api.summarizers.list();
  assert.ok(list.some((x) => x.id === 'custom'));
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60, summarizer: 'custom' } });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('f11-sess') });
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  const r1 = await api.context.compressNow('f11-sess');
  assert.equal(r1.ok, true); assert.equal(customCalls, 1); assert.equal(llm.calls.length, 0);
  const badSum = api.config.update({ engine: { summarizer: 'missing-one' } });
  assert.equal(badSum.ok, false); assert.equal(badSum.code, 'RANSCOPE_CONFIG_INVALID');
  const r2 = await api.context.compressNow('f11-sess');
  assert.equal(r2.ok, true); assert.equal(customCalls, 2); assert.equal(llm.calls.length, 0);
  assert.equal(api.config.update({ engine: { summarizer: 'default' } }).ok, true);
});

await test('F11 command re-register after canonical config change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f11c-'));
  const logger = { info: () => {}, warn: () => {} };
  const api = create({ storage: root, logger });
  const core = { api, internal: api._internal };
  const defs = {};
  const commands = { register(def) { defs[def.name] = def; return () => { delete defs[def.name]; }; } };
  const cleanup = registerCommands({ commands }, core, {}, new Map(), null, { notify() {} });
  assert.ok(defs['ctx-wrapup']);
  const upd = api.config.update({ commands: { canonical: { wrapup: 'ctx-new-wrapup' } } });
  assert.equal(upd.ok, true);
  assert.equal(defs['ctx-wrapup'], undefined);
  assert.ok(defs['ctx-new-wrapup']);
  cleanup();
  assert.equal(Object.keys(defs).length, 0);
});

await test('F13 turn note includes cache hit/miss and stays within 16 chars', () => {
  const t = turnNoteText({ total: 12345, input: 40, cached: 60, cacheWrite: 0 });
  assert.ok(t.includes('命中'), t); assert.ok(t.includes('未命中'), t);
  assert.ok([...t].length <= 16, t);
  const t2 = turnNoteText({ total: 100, input: 100, cached: 0, cacheWrite: 0 });
  assert.ok(t2.includes('命中0%')); assert.ok([...t2].length <= 16);
  const t3 = turnNoteText({ total: 5000, input: 0, cached: 0, cacheWrite: 0 });
  assert.ok(t3.includes('本轮')); assert.ok([...t3].length <= 16);
});

await test('F12 web client module loads with TH-web ids and registers nav/main slots', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  const sandbox = { window: { __ModuleLoader__: { load(opts) { loaded = opts; } } }, console, URLSearchParams, EventSource: undefined };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  assert.ok(loaded); assert.equal(loaded.id, 'TH-web-root');
  const fakeReact = { createElement: (type, props, ...children) => ({ type, props, children }), useCallback: (fn) => fn, useEffect() {}, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), useState: (v) => [typeof v === 'function' ? v() : v, () => {}] };
  const mod = loaded.factory((name) => name === 'react' ? fakeReact : {});
  const calls = [];
  mod.apply({ slots: { inject(name, fn) { calls.push(name); fn(); }, register(spec) { calls.push(spec.id || spec.key); return () => {}; } }, sidebarRight: { mounted: () => null } });
  assert.ok(calls.includes('TH-web-root'));
  assert.ok(calls.includes('TH-web-nav'));
  assert.ok(source.includes('TH-web-'));
  assert.equal(/\.ran-scope-|dsh-ran-scope-/.test(source.replace(/\/api\/dsh-ran-scope\/v2\//g, '')), false);
  assert.ok(source.includes('If-None-Match')); assert.ok(source.includes('/api/dsh-ran-scope/v2/action')); assert.ok(source.includes('export?range=all'));
});


await test('F14 dashboard cache/version invalidation, debounced ledger writes, incremental snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-f14-'));
  const logger = { info: () => {}, warn: () => {} };
  const api = create({ storage: root, logger });
  let reads = 0;
  api.sources.register({ id: 's', scope: 'session', read: () => { reads += 1; return makeSnapshot('cache-sess'); } });
  const core = { api, internal: api._internal };
  const a = await dashboardPayload(core, { sessionId: 'cache-sess' });
  const b = await dashboardPayload(core, { sessionId: 'cache-sess' });
  assert.equal(reads, 1, 'cache hit must not read snapshot again');
  assert.equal(a, b);
  api.config.update({ engine: { enabled: 'shadow' } });
  const c = await dashboardPayload(core, { sessionId: 'cache-sess' });
  assert.equal(reads, 2, 'config:changed must invalidate cache');
  assert.notEqual(a, c);
  // noteLive debounce 写盘
  let writes = 0;
  const store = api._internal.storage;
  const orig = store.writeUsageIndex.bind(store);
  store.writeUsageIndex = (...args) => { writes += 1; return orig(...args); };
  for (let i = 0; i < 30; i += 1) api._internal.ledger.noteLive('deb-sess', { type: 'assistant/message', seq: i, time: 1000 + i, data: { usage: { inputTokens: 1, outputTokens: 1 }, message: { source: { provider: 'p', model: 'm' } } } });
  assert.equal(writes, 0, 'noteLive must not write synchronously');
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(writes, 1, '30 live events coalesce into one write');
  // 增量快照：追加新事件后只更新新 seq 且反映到节点
  const events = [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '第一条' }] } } }];
  const s = { id: 'inc-sess', header: { cwd: '/tmp' }, surface: { nodes: [0] }, snapshotEvents: () => events };
  const s1 = snapshotOfSession(s);
  assert.equal(s1.nodes.length, 1);
  events.push({ seq: 1, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '第二条回复'.repeat(50) }] } } });
  s.surface.nodes.push(1);
  const s2 = snapshotOfSession(s);
  assert.equal(s2.nodes.length, 2); assert.equal(s2.nodes[1].seq, 1);
  assert.equal(s2.nodes[0].tokens, s1.nodes[0].tokens);
});

await test('F17 timezone-consistent byDay/today and unknown model not priced', () => {
  const t = Date.UTC(2026, 11, 15, 16, 30, 0); // Asia/Shanghai 2026-12-16 00:30
  assert.equal(dayKey(t, DEFAULT_TZ), '2026-12-16');
  const now = Date.UTC(2026, 11, 15, 17, 0, 0); // 01:00 Shanghai
  assert.equal(startOfDay(now, DEFAULT_TZ), Date.UTC(2026, 11, 15, 16, 0, 0));
  const rec = { schemaVersion: 1, sessionId: 's', turn: '1', model: 'deepseek-flash', source: 'official', input: 100, cached: 50, cacheWrite: 0, output: 10, cost: 0, seq: 1, time: t };
  const agg = aggregate([rec], { range: 'today', now, pricing: DEFAULT_PRICING });
  assert.equal(agg.total.calls, 1);
  assert.equal(agg.byDay[0].day, '2026-12-16');
  const unknown = { ...rec, model: 'unknown-model-x' };
  const priced = costOf(unknown, DEFAULT_PRICING);
  assert.equal(priced.known, false); assert.equal(priced.total, 0);
  const aggU = aggregate([unknown], { range: 'all', now, pricing: DEFAULT_PRICING });
  assert.equal(aggU.total.pricedCalls, 0);
  assert.equal(aggU.byModel[0].pricedCalls, 0);
});

await test('F15 HTTP routes/action end-to-end with fake DSH connection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-http-'));
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  const routes = new Map();
  const events = [{ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'sys' }] } } }];
  for (let i = 1; i < 30; i += 1) {
    const type = i % 2 ? 'user/message' : 'assistant/message';
    events.push({ seq: i, type, surfaceOp: 'append', data: { message: { role: i % 2 ? 'user' : 'assistant', content: [{ type: 'text', text: `第${i}段 ${'内容'.repeat(400)}` }] } } });
  }
  events.push({ seq: 100, type: 'request/context', data: { contextWindow: 20000, provider: 'mock', model: 'mock-model' } });
  let seq = 200;
  const session = {
    id: 'route-sess', header: { cwd: '/tmp/book' },
    surface: { nodes: Array.from({ length: 30 }, (_, i) => i) },
    snapshotEvents: () => events,
    append(type, data, opts) {
      const e = { type, seq: seq++, data, ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) };
      events.push(e);
      if (type === 'user/message' && opts?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = opts.surfaceOp; const nodes = session.surface.nodes;
        const a = nodes.indexOf(startSeq); const b = nodes.indexOf(endSeq);
        if (a >= 0 && b >= a) nodes.splice(a, b - a + 1, e.seq);
      }
      return e;
    },
  };
  const fakeCtx = {
    logger,
    on() { return () => {}; },
    inject(deps, cb) {
      if (deps.includes('connection')) cb({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } } });
      return () => {};
    },
    effect(fn) { return fn(); },
    provide() {},
    get(name) { return this[name]; },
    sessions: { get: (id) => id === 'route-sess' ? session : undefined },
    llm: { async *stream() { yield { type: 'text-delta', text: JSON.stringify(validOutput('writing')) }; yield { type: 'finish', reason: 'stop' }; } },
  };
  const core = await applyDsh(fakeCtx, { dataRoot: root });
  assert.ok(routes.has('/api/dsh-ran-scope/v2/dashboard'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/context'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/usage'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/events'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/export'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/action'));
  core.api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  const actionRoute = routes.get('/api/dsh-ran-scope/v2/action');
  const callAction = async (payload, method = 'POST') => {
    const req = new Request('http://localhost/api/dsh-ran-scope/v2/action', { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify(payload) : undefined });
    const res = await actionRoute.fetch(req);
    return { status: res.status, body: await res.json() };
  };
  const comp = await callAction({ action: 'compress', sessionId: 'route-sess' });
  assert.equal(comp.status, 200, JSON.stringify(comp.body));
  assert.equal(comp.body.ok, true); assert.equal(comp.body.published, true);
  const id = comp.body.result.compartment.id;
  const exp = await callAction({ action: 'expand', compartmentId: id });
  assert.equal(exp.status, 200); assert.equal(exp.body.ok, true);
  assert.ok(Array.isArray(exp.body.original.nodes) && exp.body.original.nodes.length > 0);
  const bad = await callAction({ action: 'nope' });
  assert.equal(bad.status, 400); assert.equal(bad.body.error?.code ?? bad.body.code, 'RANSCOPE_BAD_ACTION');
  const badMethod = await callAction({}, 'GET');
  assert.equal(badMethod.status, 405);
  const dashRoute = routes.get('/api/dsh-ran-scope/v2/dashboard');
  const r1 = await dashRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/dashboard?sessionId=route-sess'));
  assert.equal(r1.status, 200); const etag = r1.headers.get('etag'); const body = await r1.json();
  assert.equal(body.ok, true); assert.equal(body.sessionId, 'route-sess');
  const r2 = await dashRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/dashboard?sessionId=route-sess', { headers: { 'if-none-match': etag } }));
  assert.equal(r2.status, 304);
  const usageRoute = routes.get('/api/dsh-ran-scope/v2/usage');
  const u = await usageRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/usage?range=all'));
  assert.equal(u.status, 200); assert.equal((await u.json()).ok, true);
  const exportRoute = routes.get('/api/dsh-ran-scope/v2/export');
  const ex = await exportRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/export?range=all'));
  assert.equal(ex.status, 200); assert.equal(ex.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await ex.arrayBuffer()); assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const ex2 = await exportRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/export?range=all', { headers: { 'if-none-match': ex.headers.get('etag') } }));
  assert.equal(ex2.status, 304);
});


await test('B1 usage session/today/week/month display numbers for aggregate objects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-b1-'));
  const sessionsRoot = mkdtempSync(join(tmpdir(), 'rs-b1-sessions-'));
  const NOW = Date.UTC(2026, 11, 16, 4, 0, 0);
  const api = create({ storage: root, clock: { now: () => NOW }, sessionsRoot });
  api.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('u-sess') });
  const add = (sid, seq, time, input, cached, output) => api._internal.ledger.noteLive(sid, { type: 'assistant/message', seq, time, data: { turn: seq, usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output }, message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } } } });
  add('u-sess', 1, NOW - 3600000, 1000, 0, 500);
  add('other', 2, NOW - 3600000, 2000, 0, 1000);
  add('other', 3, NOW - 10 * 86400000, 4000, 0, 1000);
  add('other', 4, NOW - 40 * 86400000, 6000, 0, 2000);
  const core = { api, internal: api._internal };
  const model = await dashboardPayload(core, { sessionId: 'u-sess', now: NOW });
  const map = Object.fromEntries(model.usage.totals.map(([k, v]) => [k, v]));
  assert.equal(map['累计'], '17.5K');
  assert.equal(map['本会话'], '1.5K');
  assert.equal(map['今日'], '4.5K');
  assert.equal(map['近 7 天'], '4.5K');
  assert.equal(map['近 30 天'], '9.5K');
  for (const r of model.usage.totals.slice(0, 5)) { assert.notEqual(r[1], '—', r[0]); assert.ok(String(r[1]).length > 0); }
  assert.equal(usageTotalNumber(123), 123);
  assert.equal(usageTotalNumber({ total: 5 }), 5);
  assert.equal(usageTotalNumber({ total: { total: 7 } }), 7);
  assert.equal(usageTotalNumber(undefined), 0);
  const direct = buildModel({ now: NOW, usage: { total: 100, session: { total: { total: 10 } }, today: 20, week: { total: 30 }, month: { total: { total: 40 } }, currency: 'CNY' } });
  assert.deepEqual(direct.usage.totals.slice(0, 5).map((r) => r[1]), ['100', '10', '20', '30', '40']);
  // 无记录统一为 0
  const emptyRoot = mkdtempSync(join(tmpdir(), 'rs-b1-empty-'));
  const api2 = create({ storage: emptyRoot, clock: { now: () => NOW }, sessionsRoot });
  api2.sources.register({ id: 'mock', scope: 'session', read: () => makeSnapshot('u-sess') });
  const empty = await dashboardPayload({ api: api2, internal: api2._internal }, { sessionId: 'u-sess', now: NOW });
  assert.deepEqual(empty.usage.totals.slice(0, 5).map((r) => r[1]), ['0', '0', '0', '0', '0']);
  // 原生 TH-usage 视图绑定到同一 usage.totals；PNG 兼容两种形状
  const kv = usageView().children.find((c) => c.type === 'keyValue');
  assert.deepEqual(kv.items, { $: 'data.usage.totals' });
  assert.equal(renderUsagePNG({ total: { total: 123, calls: 1 } }).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(renderUsagePNG({ total: 123 }).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

await test('B2 native TH panel actions give visible feedback in every branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-b2-'));
  const logger = { info: () => {}, warn: () => {} };
  const llm = mockLlm([validOutput('writing'), validOutput('writing')]);
  const api = create({ storage: root, llm, logger });
  let currentSnap = makeSnapshot('p-sess');
  api.sources.register({ id: 'mock', scope: 'session', read: () => currentSnap });
  const commits = []; let fail = false;
  api._internal.setSurfaceProvider({
    async commitCompaction(arg) { if (fail) throw new Error('host write failed'); commits.push(arg); return { replaceSeq: 1 }; },
    async expandCompartment() { return { ok: true }; },
  });
  const core = { api, internal: api._internal };
  core.internal.isSessionLive = async () => true;
  const panels = new Map();
  const dshGo = { panel(id, def) { panels.set(id, def); return () => {}; }, strip() { return () => {}; }, turnNote() { return () => {}; } };
  registerDshGoPanels({ sessionId: 'p-sess', dshGo }, core, createHub());
  assert.deepEqual([...panels.keys()].sort(), ['TH-context', 'TH-main', 'TH-settings', 'TH-usage']);
  assert.equal(panels.has('TH-embedding'), false, 'TH-embedding replaced by TH-settings');
  const main = panels.get('TH-main');
  const contextPanel = panels.get('TH-context');
  const settingsPanel = panels.get('TH-settings');
  assert.deepEqual(Object.keys(main.actions).sort(), ['TH-action-compress', 'TH-action-recompress', 'TH-action-settings']);
  assert.equal(contextPanel.actions, undefined, 'TH-context has no actions');
  assert.ok(settingsPanel.actions['TH-action-settings-save']);
  assert.ok(settingsPanel.actions['TH-action-settings-reset']);
  assert.ok(settingsPanel.actions['TH-action-vector-test']);
  assert.ok(settingsPanel.actions['TH-action-vector-rebuild']);
  const mainFlat = JSON.stringify(main.view());
  assert.ok(mainFlat.includes('TH-action-compress'));
  assert.ok(mainFlat.includes('TH-action-settings'));
  assert.equal(mainFlat.includes('TH-action-settings-save'), false);
  assert.equal(mainFlat.includes('data.settings'), false, 'no embedded settings form in TH-main');
  const contextFlat = JSON.stringify(contextPanel.view());
  assert.equal(contextFlat.includes('TH-action-settings'), false, 'no settings entry in TH-context');
  const settingsFlat = JSON.stringify(settingsPanel.view());
  assert.ok(settingsFlat.includes('TH-action-settings-save'));
  assert.ok(settingsFlat.includes('TH-action-settings-reset'));
  assert.ok(settingsFlat.includes('data.settings.engine.enabled'));
  assert.ok(settingsFlat.includes('data.settings.memory.searchLimit'));
  assert.ok(settingsFlat.includes('data.settings.vector.topK'));
  const runOn = async (def, id, scope, event) => {
    const r = def.actions[id](scope, event);
    if (r && r.pending) return r.result(new AbortController().signal);
    return r;
  };
  const run = async (id, scope, event) => runOn(main, id, scope, event);
  const noSess = await run('TH-action-compress', { sessionId: '' });
  assert.equal(noSess.toast, '请先打开会话');
  assert.ok([...noSess.toast].length <= 40);
  // shadow：不写会话
  const shadow = await run('TH-action-compress', { sessionId: 'p-sess' });
  assert.ok(shadow.toast.includes('影子模式'), shadow.toast);
  assert.ok([...shadow.toast].length <= 40);
  assert.equal(commits.length, 0);
  // on：发布成功
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  const ok = await run('TH-action-compress', { sessionId: 'p-sess' });
  assert.ok(ok.toast.includes('已压缩') || ok.toast.includes('压缩完成'), ok.toast);
  assert.ok([...ok.toast].length <= 40);
  assert.equal(commits.length, 1);
  assert.equal("refresh" in ok, false, "deferred result must not carry refresh");
  // 无可压段
  currentSnap = { ...currentSnap, nodes: currentSnap.nodes.slice(0, 3).map((n) => ({ ...n, tokens: 10 })) };
  const small = await run('TH-action-compress', { sessionId: 'p-sess' });
  assert.ok(small.toast.includes('没有可压缩') || small.toast.includes('暂无可压'), small.toast);
  assert.ok([...small.toast].length <= 40);
  // 错误
  currentSnap = makeSnapshot('p-sess'); fail = true;
  const err = await run('TH-action-compress', { sessionId: 'p-sess' });
  assert.ok(err.toast.includes('压缩失败'), err.toast);
  assert.ok([...err.toast].length <= 40);
  // 唯一设置按钮打开 TH-settings
  const open = await run('TH-action-settings', {});
  assert.deepEqual(open, { open: 'panel:TH-settings' });
  // TH-settings 保存
  const saved = await runOn(settingsPanel, 'TH-action-settings-save', {}, { value: {
    'data.settings.engine.enabled': 'shadow', 'data.settings.engine.profile': 'editing',
    'data.settings.engine.executeThreshold': '70', 'data.settings.engine.forceThreshold': '90',
    'data.settings.engine.cooldownSec': '45', 'data.settings.memory.searchLimit': '12',
    'data.settings.vector.topK': '8', 'data.settings.ui.exportImage': true,
  } });
  assert.equal(saved.toast, '设置已保存');
  assert.equal(saved.refresh, true);
  const cfg = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.equal(cfg.version, 4);
  assert.equal(cfg.engine.enabled, 'shadow'); assert.equal(cfg.engine.profile, 'editing');
  assert.equal(cfg.engine.executeThreshold, 70); assert.equal(cfg.engine.forceThreshold, 90); assert.equal(cfg.engine.cooldownSec, 45);
  assert.equal(cfg.memory.searchLimit, 12); assert.equal(cfg.vector.topK, 8);
  assert.equal('embedding' in cfg, false);
  const bad = await runOn(settingsPanel, 'TH-action-settings-save', {}, { value: { 'data.settings.engine.enabled': 'on', 'data.settings.engine.executeThreshold': 90, 'data.settings.engine.forceThreshold': 50 } });
  assert.ok(bad.toast.startsWith('保存失败'), bad.toast);
  assert.ok([...bad.toast].length <= 40);
  // 向量测试无 Provider：可读提示，不假装可用
  const vec = await runOn(settingsPanel, 'TH-action-vector-test', {}, {});
  assert.ok(vec.toast.includes('Provider') || vec.toast.includes('不可用'), vec.toast);
  assert.ok([...vec.toast].length <= 40);
  assert.equal(vec.refresh, undefined);
  // 重置：未确认不执行；确认后备份当前配置并恢复默认
  const cancelReset = await runOn(settingsPanel, 'TH-action-settings-reset', {}, { value: { confirmed: false } });
  assert.equal(cancelReset.toast, '已取消重置');
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).engine.enabled, 'shadow');
  const reset = await runOn(settingsPanel, 'TH-action-settings-reset', {}, { value: { confirmed: true } });
  assert.equal(reset.toast, '已恢复默认设置');
  assert.equal(reset.refresh, true);
  const afterReset = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.equal(afterReset.engine.executeThreshold, 65); assert.equal(afterReset.memory.searchLimit, 10);
  assert.ok(existsSync(join(root, 'config.backup.json')));
});

await test('B2 web action payload four states and session-not-live validation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-b2r-'));
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  const events = [{ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'sys' }] } } }];
  for (let i = 1; i < 30; i += 1) {
    const type = i % 2 ? 'user/message' : 'assistant/message';
    events.push({ seq: i, type, surfaceOp: 'append', data: { message: { role: i % 2 ? 'user' : 'assistant', content: [{ type: 'text', text: `第${i}段 ${'内容'.repeat(400)}` }] } } });
  }
  events.push({ seq: 100, type: 'request/context', data: { contextWindow: 20000, provider: 'mock', model: 'mock-model' } });
  let seq = 200;
  const session = {
    id: 'b2-sess', header: { cwd: '/tmp/book' }, surface: { nodes: Array.from({ length: 30 }, (_, i) => i) },
    snapshotEvents: () => events,
    append(type, data, opts) { const e = { type, seq: seq++, data, ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) }; events.push(e); return e; },
  };
  const routes = new Map();
  const fakeCtx = {
    logger, on() { return () => {}; }, provide() {}, get(name) { return this[name]; }, effect(fn) { return fn(); },
    inject(deps, cb) { if (deps.includes('connection')) cb({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } } }); return () => {}; },
    sessions: { get: (id) => id === 'b2-sess' ? session : undefined },
    llm: { async *stream() { yield { type: 'text-delta', text: JSON.stringify(validOutput('writing')) }; yield { type: 'finish', reason: 'stop' }; } },
  };
  const core = await applyDsh(fakeCtx, { dataRoot: root });
  const actionRoute = routes.get('/api/dsh-ran-scope/v2/action');
  const call = async (payload) => { const res = await actionRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })); return { status: res.status, body: await res.json() }; };
  // 非实时会话
  const dead = await call({ action: 'compress', sessionId: 'missing-session' });
  assert.equal(dead.status, 409); assert.equal(dead.body.ok, false); assert.equal(dead.body.status, 'error');
  assert.equal(dead.body.code, 'RANSCOPE_SESSION_NOT_LIVE'); assert.equal(dead.body.published, false); assert.ok('plan' in dead.body && 'result' in dead.body);
  // 缺 sessionId
  const noSid = await call({ action: 'compress' });
  assert.equal(noSid.status, 400); assert.equal(noSid.body.status, 'error'); assert.equal(noSid.body.code, 'RANSCOPE_BAD_SESSION');
  // shadow（默认）
  const sh = await call({ action: 'compress', sessionId: 'b2-sess' });
  assert.equal(sh.status, 200); assert.equal(sh.body.ok, true); assert.equal(sh.body.mode, 'shadow'); assert.equal(sh.body.published, false); assert.equal(sh.body.status, 'shadow'); assert.ok(sh.body.plan);
  // on 成功
  core.api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  const on = await call({ action: 'compress', sessionId: 'b2-sess' });
  assert.equal(on.status, 200); assert.equal(on.body.ok, true); assert.equal(on.body.status, 'compressed'); assert.equal(on.body.published, true);
  assert.ok(on.body.result?.compartment?.id); assert.ok(on.body.plan?.startSeq !== undefined);
  // 可写但无 eligible（新会话小快照）直接测试 route 用 on + 已压缩后冷却? 使用 reload 同会话已压缩后 surface 变短，下一次可能 skipped/其他；用 shadow 切回测试 status 字段已覆盖
});


await test('v2.4 config v3→v4 migration preserves values, adds usage/sessions defaults, backs up and writes v4', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-v24-mig-'));
  const v3 = {
    version: 3,
    engine: { enabled: 'shadow', profile: 'coding', executeThreshold: 70, forceThreshold: 90, protectTail: { writing: 4, editing: 5, coding: 6 }, cooldownSec: 33, maxInputTokens: 12000, maxOutputTokens: 2048, deadlineMs: 9000, summaryBudget: { p1: 400, p2: 150, p3: 60, p4: 20 }, summarizer: 'default' },
    memory: { autoPromote: false, promoteThreshold: 40, searchLimit: 7 },
    vector: { enabled: 'auto', provider: 'stub-vec', model: 'm', dimensions: 8, topK: 9, minScore: 0.3, batchSize: 4, apiKeyEnv: 'STUB_KEY' },
    commands: { canonical: { status: 's1', wrapup: 's2', flush: 's3', recomp: 's4' } },
    ui: { exportImage: false }, unknownLegacyKey: { keep: false },
  };
  writeFileSync(join(root, 'config.json'), JSON.stringify(v3, null, 2));
  const logger = { info: () => {}, warn: () => {} };
  const api = create({ storage: root, logger });
  const cfg = api.config.get();
  assert.equal(cfg.version, 4);
  assert.equal(cfg.engine.profile, 'coding'); assert.equal(cfg.engine.executeThreshold, 70); assert.equal(cfg.engine.forceThreshold, 90);
  assert.equal(cfg.engine.protectTail.coding, 6); assert.equal(cfg.engine.cooldownSec, 33); assert.equal(cfg.engine.maxInputTokens, 12000);
  assert.equal(cfg.commands.canonical.wrapup, 's2'); assert.equal(cfg.ui.exportImage, false);
  assert.equal(cfg.vector.enabled, 'auto'); assert.equal(cfg.vector.provider, 'stub-vec'); assert.equal(cfg.vector.topK, 9); assert.equal(cfg.vector.minScore, 0.3);
  assert.deepEqual(cfg.memory, { autoPromote: false, promoteThreshold: 40, searchLimit: 7 });
  assert.deepEqual(cfg.usage, { balance: { enabled: true, keySource: 'auto', provider: 'deepseek', refreshSec: 300 } });
  assert.deepEqual(cfg.sessions, { manage: true, allowTombstonePurge: false, allowWorkspaceFix: false });
  assert.equal('unknownLegacyKey' in cfg, false);
  const backupFile = join(root, 'config.v3.backup.json');
  assert.ok(existsSync(backupFile), 'v3 backup exists');
  const backup = JSON.parse(readFileSync(backupFile, 'utf8'));
  assert.equal(backup.version, 3);
  const disk = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.equal(disk.version, 4); assert.equal(disk.vector.provider, 'stub-vec');
  // 无配置生成 v4 默认
  const root2 = mkdtempSync(join(tmpdir(), 'rs-v24-default-'));
  const api2 = create({ storage: root2, logger });
  const def = api2.config.get();
  assert.equal(def.version, 4); assert.equal(def.memory.autoPromote, true); assert.equal(def.vector.enabled, 'off');
  // v4 往返读写稳定
  assert.equal(api2.config.update({ memory: { searchLimit: 7 }, vector: { topK: 9 } }).ok, true);
  const api3 = create({ storage: root2, logger });
  const reread = api3.config.get();
  assert.equal(reread.memory.searchLimit, 7); assert.equal(reread.vector.topK, 9); assert.equal(reread.version, 4);
});

await test('v2.3 settings validation rejects invalid/unknown patches and reset requires confirm+backup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-v23-val-'));
  const logger = { info: () => {}, warn: () => {} };
  const api = create({ storage: root, logger });
  const file = join(root, 'config.json');
  const before = readFileSync(file, 'utf8');
  const bads = [
    { engine: { executeThreshold: 90, forceThreshold: 80 } },
    { engine: { executeThreshold: 101 } },
    { engine: { cooldownSec: -1 } },
    { engine: { protectTail: { writing: 1.5 } } },
    { engine: { summaryBudget: { p1: 0 } } },
    { engine: { summarizer: 'not-registered' } },
    { vector: { topK: 0 } }, { vector: { minScore: 2 } }, { vector: { batchSize: 0 } },
    { vector: { apiKeyEnv: 'bad-key' } }, { vector: { enabled: 'auto', provider: '' } }, { vector: { provider: 'ghost' } },
    { commands: { canonical: { wrapup: 'Bad Name' } } },
    { commands: { canonical: { status: 'same', wrapup: 'same' } } },
    { unknown: { x: 1 } }, { maintenance: { version: '9' } },
    { engine: { maxOutputTokens: 10 } }, { memory: { promoteThreshold: 1.5 } }, { ui: { exportImage: 'yes' } },
  ];
  for (const bad of bads) {
    const r = api.config.update(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.code, 'RANSCOPE_CONFIG_INVALID', JSON.stringify(bad));
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0, JSON.stringify(bad));
  }
  assert.equal(readFileSync(file, 'utf8'), before, 'invalid patches must not write');
  let events = 0; api._internal.emitter.on('config:changed', () => { events += 1; });
  const upd = api.config.update({ engine: { enabled: 'on', executeThreshold: 70, forceThreshold: 85, protectTail: { writing: 4 } }, memory: { autoPromote: false, promoteThreshold: 40, searchLimit: 7 }, vector: { model: 'm', dimensions: 128, topK: 9, minScore: 0.5, batchSize: 4, apiKeyEnv: 'MY_KEY' }, ui: { exportImage: false } });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(events, 1);
  let saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.engine.enabled, 'on'); assert.equal(saved.memory.searchLimit, 7); assert.equal(saved.vector.topK, 9); assert.equal(saved.ui.exportImage, false);
  const badReset = api.config.reset(false);
  assert.equal(badReset.ok, false); assert.equal(badReset.code, 'RANSCOPE_CONFIRM_REQUIRED');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).engine.enabled, 'on');
  const reset = api.config.reset(true);
  assert.equal(reset.ok, true); assert.equal(events, 2);
  assert.equal(reset.config.version, 4); assert.equal(reset.config.engine.executeThreshold, 65); assert.equal(reset.config.memory.searchLimit, 10);
  assert.ok(existsSync(join(root, 'config.backup.json')));
  const backup = JSON.parse(readFileSync(join(root, 'config.backup.json'), 'utf8'));
  assert.equal(backup.engine.enabled, 'on');
  saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.engine.enabled, 'shadow'); assert.equal(saved.memory.searchLimit, 10);
});

await test('v2.3 settings API routes: GET/POST /settings, reset, cache invalidation and command re-register', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-v23-route-'));
  const logger = { info: () => {}, warn: () => {} };
  const defs = {}; const routes = new Map();
  const fakeCtx = {
    logger, on() { return () => {}; }, provide() {}, get(name) { return this[name]; }, effect(fn) { return fn(); },
    inject(deps, cb) {
      if (deps.includes('connection')) cb({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } } });
      if (deps.includes('commands')) cb({ commands: { register(def) { defs[def.name] = def; return () => { delete defs[def.name]; }; } } });
      return () => {};
    },
    llm: { async *stream() { yield { type: 'finish', reason: 'stop' }; } },
  };
  const core = await applyDsh(fakeCtx, { dataRoot: root });
  assert.ok(routes.has('/api/dsh-ran-scope/v2/settings'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/settings/reset'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/settings/test'));
  assert.ok(routes.has('/api/dsh-ran-scope/v2/settings/rebuild'));
  assert.equal([...routes.keys()].some((p) => p.endsWith('/config') && !p.endsWith('/settings')), false, 'old /config route removed');
  const settingsRoute = routes.get('/api/dsh-ran-scope/v2/settings');
  const resetRoute = routes.get('/api/dsh-ran-scope/v2/settings/reset');
  const testRoute = routes.get('/api/dsh-ran-scope/v2/settings/test');
  const rebuildRoute = routes.get('/api/dsh-ran-scope/v2/settings/rebuild');
  const dashRoute = routes.get('/api/dsh-ran-scope/v2/dashboard');
  const getRes = await settingsRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings'));
  assert.equal(getRes.status, 200); const getBody = await getRes.json();
  assert.equal(getBody.ok, true); assert.equal(getBody.schemaVersion, 4); assert.equal(getBody.config.version, 4);
  assert.deepEqual(getBody.model.sections.map((x) => x.id), ['compression', 'memory', 'vector', 'commands', 'usage', 'sessions', 'maintenance']);
  const modelPaths = new Set(getBody.model.sections.flatMap((s) => s.fields.map((f) => f.path)));
  for (const f of SETTINGS_FIELDS) assert.ok(modelPaths.has(f.path), `missing field ${f.path}`);
  const etag = getRes.headers.get('etag');
  const g304 = await settingsRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings', { headers: { 'if-none-match': etag } }));
  assert.equal(g304.status, 304);
  let changeEvents = 0; core.internal.emitter.on('config:changed', () => { changeEvents += 1; });
  const dash1 = await dashRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/dashboard'));
  const etag1 = dash1.headers.get('etag');
  const post = await settingsRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: { enabled: 'on', cooldownSec: 30 }, memory: { searchLimit: 8 }, commands: { canonical: { wrapup: 'ctx-route-wrap' } } }) }));
  assert.equal(post.status, 200); const postBody = await post.json();
  assert.equal(postBody.ok, true); assert.equal(postBody.config.engine.enabled, 'on'); assert.equal(postBody.config.engine.cooldownSec, 30);
  assert.equal(postBody.config.memory.searchLimit, 8); assert.equal(changeEvents, 1);
  assert.ok(defs['ctx-route-wrap']); assert.equal(defs['ctx-wrapup'], undefined, 'command re-registered');
  const disk = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.equal(disk.version, 4); assert.equal(disk.engine.enabled, 'on'); assert.equal(disk.commands.canonical.wrapup, 'ctx-route-wrap');
  const dash2 = await dashRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/dashboard'));
  assert.notEqual(etag1, dash2.headers.get('etag'), 'dashboard cache invalidated');
  const beforeInvalid = readFileSync(join(root, 'config.json'), 'utf8');
  const badPost = await settingsRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: { executeThreshold: 90, forceThreshold: 40 } }) }));
  assert.equal(badPost.status, 400); const badBody = await badPost.json();
  assert.equal(badBody.ok, false); assert.equal(badBody.code, 'RANSCOPE_CONFIG_INVALID'); assert.ok(Array.isArray(badBody.errors) && badBody.errors.length > 0);
  assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), beforeInvalid);
  const resetNo = await resetRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) }));
  assert.equal(resetNo.status, 400); const resetNoBody = await resetNo.json(); assert.equal(resetNoBody.code, 'RANSCOPE_CONFIRM_REQUIRED');
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).engine.enabled, 'on');
  const resetYes = await resetRoute.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) }));
  assert.equal(resetYes.status, 200); const resetBody = await resetYes.json();
  assert.equal(resetBody.ok, true); assert.equal(resetBody.config.engine.enabled, 'shadow'); assert.equal(resetBody.config.commands.canonical.wrapup, 'ctx-wrapup');
  assert.ok(defs['ctx-wrapup']); assert.ok(existsSync(join(root, 'config.backup.json')));
  assert.equal(changeEvents, 2);
  // 无 Provider 时测试/重建返回可读错误
  for (const route of [testRoute, rebuildRoute]) {
    const res = await route.fetch(new Request('http://localhost/api/dsh-ran-scope/v2/settings/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    assert.equal(res.status, 400); const body = await res.json(); assert.equal(body.ok, false);
    assert.equal(body.code, 'RANSCOPE_VECTOR_UNAVAILABLE'); assert.ok(String(body.message).includes('Provider'));
  }
});

await test('v2.3 runtime: memory settings, vector provider config/test/rebuild, native views unified', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rs-v23-rt-'));
  const logger = { info: () => {}, warn: () => {} };
  const outLow = { ...validOutput('writing'), importance: 50, facts: [{ category: 'PLOT', text: '低阈值记忆事件', importance: 50 }], userDirectives: [] };
  const llm = mockLlm([outLow, outLow, outLow]);
  const api = create({ storage: root, llm, logger });
  api.config.update({ engine: { enabled: 'on', profile: 'writing', executeThreshold: 60 } });
  let currentSnap = makeSnapshot('mem-off');
  api.sources.register({ id: 'mock', scope: 'session', read: () => currentSnap });
  const commits = []; api._internal.setSurfaceProvider(fakeSurface(commits));
  // autoPromote=false：压缩发布但不提升记忆
  api.config.update({ memory: { autoPromote: false } });
  assert.equal((await api.context.compressNow('mem-off')).ok, true);
  assert.equal(api.memory.search('低阈值记忆').records.length, 0);
  // autoPromote=true 但阈值 60 > 50：不提升
  currentSnap = makeSnapshot('mem-50');
  api.config.update({ memory: { autoPromote: true, promoteThreshold: 60 } });
  assert.equal((await api.context.compressNow('mem-50')).ok, true);
  assert.equal(api.memory.search('低阈值记忆').records.length, 0);
  // 阈值降到 40：提升
  currentSnap = makeSnapshot('mem-40');
  api.config.update({ memory: { promoteThreshold: 40 } });
  assert.equal((await api.context.compressNow('mem-40')).ok, true);
  assert.ok(api.memory.search('低阈值记忆').records.length >= 1);
  // searchLimit 生效（api 与 ctx_memory 默认）
  await api.memory.propose({ scope: 'session', sessionId: 'x', category: 'PLOT', text: '限额记忆一', source: 'test' });
  await api.memory.propose({ scope: 'session', sessionId: 'x', category: 'PLOT', text: '限额记忆二', source: 'test' });
  await api.memory.propose({ scope: 'session', sessionId: 'x', category: 'PLOT', text: '限额记忆三', source: 'test' });
  api.config.update({ memory: { searchLimit: 2 } });
  const found = api.memory.search('限额记忆');
  assert.equal(found.limit, 2); assert.equal(found.records.length, 2);
  // 向量 provider：注册不受 enabled 限制、配置传递、状态、测试/重建
  const configureCalls = []; const testCalls = []; const rebuildCalls = [];
  const stub = {
    id: 'stub-vec', async run() { return [0.1, 0.2]; },
    configure(cfg) { configureCalls.push(cfg); },
    status() { return { ready: true }; },
    async test(cfg) { testCalls.push(cfg); return { ok: true, vectors: 2 }; },
    async rebuild(cfg) { rebuildCalls.push(cfg); return { ok: true, indexed: 5 }; },
  };
  const reg = api.embeddings.register(stub);
  assert.equal(reg.ok, true);
  assert.equal(configureCalls.length, 1); assert.equal(configureCalls[0].enabled, 'off');
  assert.equal(api.embeddings.status().enabled, false);
  assert.ok(api.embeddings.list().some((p) => p.id === 'stub-vec' && p.configured === true));
  const vecUpd = api.config.update({ vector: { enabled: 'auto', provider: 'stub-vec', model: 'embed-x', dimensions: 256, topK: 7, minScore: 0.35, batchSize: 8, apiKeyEnv: 'VEC_KEY' } });
  assert.equal(vecUpd.ok, true, JSON.stringify(vecUpd));
  const lastCfg = configureCalls[configureCalls.length - 1];
  assert.equal(lastCfg.enabled, 'auto'); assert.equal(lastCfg.provider, 'stub-vec'); assert.equal(lastCfg.model, 'embed-x'); assert.equal(lastCfg.topK, 7); assert.equal(lastCfg.apiKeyEnv, 'VEC_KEY');
  const st = api.embeddings.status();
  assert.equal(st.enabled, true); assert.equal(st.active, true); assert.ok(st.providers.some((p) => p.id === 'stub-vec'));
  const vt = await api.settings.vectorTest(); assert.equal(vt.ok, true); assert.equal(vt.result.vectors, 2);
  const vr = await api.settings.vectorRebuild(); assert.equal(vr.ok, true); assert.equal(vr.result.indexed, 5);
  assert.equal(testCalls[0].model, 'embed-x'); assert.equal(rebuildCalls[0].batchSize, 8);
  const sm = api.settings.get();
  assert.equal(sm.schemaVersion, 4); assert.ok(sm.model.status.vector.text.includes('stub-vec'));
  // 无 provider 的可读提示
  const root2 = mkdtempSync(join(tmpdir(), 'rs-v23-novec-'));
  const api2 = create({ storage: root2, logger });
  const noVec = await api2.settings.vectorTest();
  assert.equal(noVec.ok, false); assert.equal(noVec.code, 'RANSCOPE_VECTOR_UNAVAILABLE'); assert.ok(String(noVec.message).includes('Provider'));
  assert.ok(api2.settings.get().model.status.vector.text.includes('未配置'));
  // 原生视图：只有 TH-main 有设置动作；TH-context 无动作/设置控件；TH-settings 用同源字段绑定
  const modelView = settingsModel(api2.config.get(), { embeddings: [], summarizers: [] });
  const sv = settingsView(modelView);
  const svText = JSON.stringify(sv);
  assert.ok(svText.includes('data.settings.memory.autoPromote'));
  assert.ok(svText.includes('data.settings.vector.provider'));
  assert.ok(svText.includes('TH-action-settings-save'));
  assert.ok(svText.includes('TH-action-settings-reset'));
  assert.ok(svText.includes('data.settings.commands.canonical.wrapup'));
  const mv = JSON.stringify(mainView()); const cv = JSON.stringify(contextView());
  assert.ok(mv.includes('TH-action-settings')); assert.equal(cv.includes('TH-action-settings'), false);
  assert.equal(mv.includes('data.settings'), false); assert.equal(cv.includes('data.settings'), false);
});

await test('v2.3 web client renders dynamic settings sections, save/reset/vector feedback', async () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let loaded; const fetchCalls = [];
  let actionResponse = null; let actionStatus = 200; let settingsResponse = null; let settingsStatus = 200; let settingsPostStatus = 200; let resetStatus = 200; let vectorStatus = 200; let model;
  const baseConfig = defaultConfig();
  let currentConfig = JSON.parse(JSON.stringify(baseConfig));
  const makeSettingsBody = (cfg) => ({ ok: true, schemaVersion: 4, config: cfg, model: settingsModel(cfg, { embeddings: [], summarizers: [] }) });
  const sandbox = {
    window: { __ModuleLoader__: { load(opts) { loaded = opts; } } }, console, setTimeout, clearTimeout, URLSearchParams, AbortController, Response, EventSource: undefined,
    confirm: () => true,
    fetch: async (url, opts = {}) => {
      const u = String(url); fetchCalls.push({ url: u, opts });
      if (u.includes('/action')) return new Response(JSON.stringify(actionResponse), { status: actionStatus, headers: { 'content-type': 'application/json' } });
      if (u.includes('/settings/reset')) return new Response(JSON.stringify(resetStatus === 200 ? makeSettingsBody(baseConfig) : { ok: false, code: 'RANSCOPE_CONFIG_INVALID', message: '重置失败测试' }), { status: resetStatus, headers: { 'content-type': 'application/json' } });
      if (u.includes('/settings/test') || u.includes('/settings/rebuild')) return new Response(JSON.stringify(vectorStatus === 200 ? { ok: true, result: { ok: true } } : { ok: false, code: 'RANSCOPE_VECTOR_UNAVAILABLE', message: '未配置可用的向量 Provider，请先注册并选择 Provider' }), { status: vectorStatus, headers: { 'content-type': 'application/json' } });
      if (u.includes('/settings')) {
        if (opts.method === 'POST') {
          if (settingsPostStatus !== 200) return new Response(JSON.stringify({ ok: false, code: 'RANSCOPE_CONFIG_INVALID', errors: ['forceThreshold 不能低于执行阈值'], message: 'forceThreshold 不能低于执行阈值' }), { status: settingsPostStatus, headers: { 'content-type': 'application/json' } });
          const patch = JSON.parse(opts.body); currentConfig = JSON.parse(JSON.stringify(patch)); currentConfig.version = 4;
          return new Response(JSON.stringify(makeSettingsBody(currentConfig)), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify(settingsResponse || makeSettingsBody(currentConfig)), { status: 200, headers: { 'content-type': 'application/json', etag: '"set"' } });
      }
      return new Response(JSON.stringify(model), { status: 200, headers: { 'content-type': 'application/json', etag: '"dash3"' } });
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  const baseModel = buildModel({ now: 1, config: currentConfig, usage: { total: { total: 100, calls: 1, cost: 0.01, cacheHitRate: 50 }, session: { total: { total: 10 } }, today: { total: { total: 10 } }, week: { total: { total: 10 } }, month: { total: { total: 10 } }, byDay: [], byModel: [], bySource: [], sessions: [] } });
  baseModel.sessions = []; baseModel.compartments = []; model = baseModel;
  const reactState = { hooks: [], cursor: 0 };
  const fakeReact = {
    createElement: (type, p, ...children) => ({ type, props: p || {}, children }), Fragment: 'Fragment',
    useState(init) { const i = reactState.cursor++; if (!(i in reactState.hooks)) reactState.hooks[i] = typeof init === 'function' ? init() : init; return [reactState.hooks[i], (v) => { reactState.hooks[i] = typeof v === 'function' ? v(reactState.hooks[i]) : v; }]; },
    useRef(init) { const i = reactState.cursor++; if (!(i in reactState.hooks)) reactState.hooks[i] = { current: init }; return reactState.hooks[i]; },
    useCallback(fn) { return fn; }, useMemo(fn) { return fn(); }, useEffect() {},
  };
  const mod = loaded.factory((name) => name === 'react' ? fakeReact : {});
  function treeText(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(treeText).join(' ');
    return treeText(node.children || []);
  }
  function find(node, pred) {
    if (!node || typeof node !== 'object') return null;
    if (!Array.isArray(node) && pred(node)) return node;
    const kids = Array.isArray(node) ? node : (node.children || []);
    for (const k of kids) { const r = find(k, pred); if (r) return r; }
    return null;
  }
  reactState.hooks = []; reactState.cursor = 0;
  const render = () => { reactState.cursor = 0; return mod.Page({ initialData: baseModel, sessionId: 's1' }); };
  let tree = render();
  const settingBtns = []; (function collect(n){ if(!n||typeof n!=='object')return; if(Array.isArray(n)){n.forEach(collect);return;} if(n.type==='button'&&treeText(n).includes('设置'))settingBtns.push(n); (n.children||[]).forEach(collect); })(tree);
  assert.equal(settingBtns.length, 1, 'exactly one settings button');
  const settingsBtn = find(tree, (n) => n.props?.id === 'TH-web-settings-btn');
  assert.ok(settingsBtn);
  settingsBtn.props.onClick(); await new Promise((r) => setTimeout(r, 25)); tree = render();
  const text = treeText(tree);
  assert.ok(text.includes('蓝镜设置'));
  for (const label of ['压缩设置', '记忆设置', '向量检索', '命令与界面', '维护']) assert.ok(text.includes(label), `missing section ${label}`);
  for (const label of ['自动压缩阈值', '记忆检索条数', '向量 Provider', 'TopK', '状态命令']) assert.ok(text.includes(label), `missing field ${label}`);
  assert.ok(text.includes('未配置 Provider'));
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/api/dsh-ran-scope/v2/settings') && (!c.opts.method || c.opts.method === 'GET')));
  // 修改 enabled=on 并保存
  const enabledSelect = find(tree, (n) => n.props?.id === 'TH-web-field-engine-enabled');
  assert.ok(enabledSelect); enabledSelect.props.onChange({ target: { value: 'on' } });
  tree = render();
  const saveBtn = find(tree, (n) => n.props?.id === 'TH-web-settings-save-btn');
  assert.ok(saveBtn); saveBtn.props.onClick(); await new Promise((r) => setTimeout(r, 25)); tree = render();
  const post = fetchCalls.find((c) => c.url.endsWith('/settings') && c.opts.method === 'POST');
  assert.ok(post); const sent = JSON.parse(post.opts.body);
  assert.equal(sent.engine.enabled, 'on'); assert.equal(sent.memory.searchLimit, 10); assert.equal(sent.vector.topK, 5); assert.equal('embedding' in sent, false);
  assert.ok(treeText(tree).includes('设置已保存'));
  // 保存失败提示并保留原值
  settingsPostStatus = 400;
  const saveBtn2 = find(tree, (n) => n.props?.id === 'TH-web-settings-save-btn'); saveBtn2.props.onClick(); await new Promise((r) => setTimeout(r, 25)); tree = render();
  assert.ok(treeText(tree).includes('forceThreshold 不能低于执行阈值'));
  settingsPostStatus = 200;
  // 向量无 Provider 测试提示
  vectorStatus = 400;
  const testBtn = find(tree, (n) => n.props?.id === 'TH-web-vector-test-btn'); assert.ok(testBtn); testBtn.props.onClick(); await new Promise((r) => setTimeout(r, 25)); tree = render();
  assert.ok(treeText(tree).includes('未配置可用的向量 Provider'));
  // 重置
  const resetBtn = find(tree, (n) => n.props?.id === 'TH-web-settings-reset-btn'); assert.ok(resetBtn); resetBtn.props.onClick(); await new Promise((r) => setTimeout(r, 25)); tree = render();
  const resetCall = fetchCalls.find((c) => c.url.includes('/settings/reset'));
  assert.ok(resetCall); assert.equal(JSON.parse(resetCall.opts.body).confirm, true);
  assert.ok(treeText(tree).includes('已恢复默认设置'));
  assert.ok(!source.includes('/v2/config'), 'client no longer calls old /config');
});

console.log(`\n全部通过：${passed} 组测试`);
