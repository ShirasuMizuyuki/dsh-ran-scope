#!/usr/bin/env node
// F14/F15 基准：打印 pre-step、dashboard（缓存未命中/命中）、noteLive 写盘次数指标。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { create } from '../lib/api/index.js';
import { dashboardPayload } from '../lib/ui/web.js';
import { snapshotOfSession } from '../lib/adapters/dsh/host.js';
import { FileStore } from '../lib/stores/file-store.js';

const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0; };
const fmt = (n) => `${n.toFixed(3)}ms`;
const report = [];
const target = (name, value, limit, unit = 'ms') => {
  const status = value <= limit ? 'ok' : 'over';
  report.push(`${name}: ${unit === 'ms' ? fmt(value) : value} (target <= ${limit}${unit === 'ms' ? 'ms' : ''}) ${status}`);
};

// 1) pre-step 快照：2000 事件 / 200 表层节点，预热后增量读取
const events = [];
for (let i = 0; i < 2000; i += 1) {
  if (i === 0) events.push({ seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'system' }] } } });
  else events.push({ seq: i, type: i % 2 ? 'user/message' : 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: `消息${i} ${'内容'.repeat(80)}` }] } } });
}
events.push({ seq: 2000, type: 'request/context', data: { contextWindow: 200000, provider: 'p', model: 'm' } });
const surfaceNodes = Array.from({ length: 200 }, (_, i) => i);
const session = { id: 'bench-session', header: { cwd: '/tmp/bench' }, surface: { nodes: surfaceNodes }, snapshotEvents: () => events };
const snap = snapshotOfSession(session);
snapshotOfSession(session);
const preTimes = [];
for (let i = 0; i < 200; i += 1) { const t0 = performance.now(); snapshotOfSession(session); preTimes.push(performance.now() - t0); }
report.push(`pre-step snapshots: ${snap.nodes.length} nodes / ${events.length} events, avg ${fmt(preTimes.reduce((a, b) => a + b, 0) / preTimes.length)}, p95 ${fmt(pct(preTimes, 0.95))}`);
target('pre-step avg', preTimes.reduce((a, b) => a + b, 0) / preTimes.length, 2);

// 2) dashboard 缓存未命中/命中：含 200 隔间与用量记录
const root = mkdtempSync(join(tmpdir(), 'rs-bench-'));
const sessionsRoot = mkdtempSync(join(tmpdir(), 'rs-bench-sessions-'));
const store = new FileStore(root);
store.ensure();
// 写入 200 个隔间与 500 条用量记录
const lines = [];
for (let i = 0; i < 200; i += 1) {
  const comp = { schemaVersion: 1, id: `rc_${String(i).padStart(4, '0')}`, sessionId: 'bench-session', profile: i % 3 === 0 ? 'writing' : i % 3 === 1 ? 'editing' : 'coding', seqStart: i * 10, seqEnd: i * 10 + 9, summary: { p1: `摘要 ${i}`, p2: '', p3: '', p4: '' }, ledger: {}, importance: 60, coveredTokens: 8000, summaryTokens: 300, originalRef: `orig_${i}`, createdAt: 1700000000000 + i, expanded: false, status: 'committed' };
  lines.push(JSON.stringify({ t: 'compartment', compartment: comp }));
}
store.appendSession('bench-session', { t: 'x' });
writeFileSync(store.sessionFile('bench-session'), lines.join('\n') + '\n');
const api = create({ storage: root, sessionsRoot, logger: { info() {}, warn() {} } });
for (let i = 0; i < 500; i += 1) {
  api._internal.ledger.noteLive('bench-session', { type: 'assistant/message', seq: 10000 + i, time: 1797378000000 + i, data: { turn: i, usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20 }, message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } } } });
}
api.config.update({ engine: { enabled: 'shadow' } });
api.sources.register({ id: 'bench', scope: 'session', priority: 10, read: () => snap });
const core = { api, internal: api._internal };
api._internal.ledger.flush();
const cold = [];
for (let i = 0; i < 100; i += 1) {
  api._internal.emitter.emit('config:changed', {});
  const t0 = performance.now(); await dashboardPayload(core, { sessionId: 'bench-session', now: 1797378000000 + i }); cold.push(performance.now() - t0);
}
const warm = [];
for (let i = 0; i < 200; i += 1) { const t0 = performance.now(); await dashboardPayload(core, { sessionId: 'bench-session', now: 1797378000000 + i }); warm.push(performance.now() - t0); }
report.push(`dashboard cold avg ${fmt(cold.reduce((a, b) => a + b, 0) / cold.length)}, p95 ${fmt(pct(cold, 0.95))}`);
report.push(`dashboard warm/cache-hit avg ${fmt(warm.reduce((a, b) => a + b, 0) / warm.length)}, p95 ${fmt(pct(warm, 0.95))}`);
target('dashboard cache hit avg', warm.reduce((a, b) => a + b, 0) / warm.length, 10);
target('dashboard cold p95', pct(cold, 0.95), 50);

// 3) noteLive 写盘次数：50 次调用后等待 debounce，统计 600ms 内 writeUsageIndex 次数
let writes = 0;
const origWrite = store.writeUsageIndex.bind(store);
store.writeUsageIndex = (...args) => { writes += 1; return origWrite(...args); };
const ledgerApi = create({ storage: store, sessionsRoot, logger: { info() {}, warn() {} } });
for (let i = 0; i < 50; i += 1) ledgerApi._internal.ledger.noteLive('live-bench', { type: 'assistant/message', seq: 20000 + i, time: 1797379000000 + i, data: { usage: { inputTokens: 10, outputTokens: 2 }, message: { source: { provider: 'p', model: 'm' } } } });
await new Promise((r) => setTimeout(r, 600));
const timedWrites = writes; // 计时窗口内的 debounce 写盘次数（dispose flush 另计）
ledgerApi._internal.ledger.dispose();
const writesPerSec = timedWrites / 0.6;
report.push(`noteLive 50 calls -> writeUsageIndex ${timedWrites} timed writes in 600ms (dispose flush total ${writes}) (~${writesPerSec.toFixed(1)}/s)`);
target('noteLive disk writes/sec', Number(writesPerSec.toFixed(2)), 2, 'ops');

console.log(report.join('\n'));
