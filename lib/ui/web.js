import { buildModel } from './model.js';
import { sha256 } from '../core/json.js';

const dashboardCaches = new WeakMap();
const CACHE_EVENTS = ['usage:recorded', 'usage:refreshed', 'compartment:created', 'compartment:expanded', 'memory:promoted', 'config:changed', 'emergency:reclaimed', 'balance:updated', 'session:deleted', 'sessions:residues-cleaned'];
function cacheFor(internal) {
  let state = dashboardCaches.get(internal);
  if (!state) {
    state = { entries: new Map(), version: 0 };
    dashboardCaches.set(internal, state);
    const bump = () => { state.version += 1; state.entries.clear(); };
    for (const ev of CACHE_EVENTS) { try { internal.emitter?.on?.(ev, bump); } catch { /* ignore */ } }
  }
  return state;
}
/** F14：快照版本失效（会话事件、写操作、hub 通知时调用）。 */
export function invalidateDashboard(internal) {
  const state = dashboardCaches.get(internal);
  if (state) { state.version += 1; state.entries.clear(); }
}

/** 后端 JSON API 的共用载荷生成：Go 与网页读同一快照。按 session/range 缓存，命中不重算。 */
export async function dashboardPayload(core, { sessionId = '', range = 'all', now = Date.now() } = {}) {
  const api = core.api;
  const internal = core.internal;
  const cache = internal ? cacheFor(internal) : { entries: new Map(), version: 0 };
  const cacheKey = `${sessionId || ''}\u0000${range || 'all'}`;
  const hit = cache.entries.get(cacheKey);
  if (hit) return hit;
  const config = api.config.get();
  let snapshot = {};
  let profile = 'writing';
  let profileBasis = 'default';
  let contextError = null;
  if (sessionId) {
    try {
      snapshot = await internal.snapshotOf(sessionId);
      const resolved = internal.resolveProfile(sessionId, snapshot);
      profile = resolved.profile;
      profileBasis = resolved.basis;
    } catch (error) { contextError = error?.message ?? String(error); }
  }
  const compartments = sessionId ? (typeof internal.compartmentsOf === 'function' ? internal.compartmentsOf(sessionId) : ((await api.context.compartments(sessionId)).compartments ?? [])) : [];
  // 单次 collapse + 多区间聚合（F14）
  const set = typeof internal.ledger?.summaries === 'function'
    ? internal.ledger.summaries(sessionId || undefined)
    : { all: api.usage.summary('all'), today: api.usage.summary('today'), week: api.usage.summary('7d'), month: api.usage.summary('30d'), session: sessionId ? api.usage.summary('session', sessionId) : null };
  const usageAll = set.all;
  const byDay = usageAll.byDay.slice(-14);
  const balance = typeof internal.balanceSnapshot === 'function' ? internal.balanceSnapshot() : null;
  const model = buildModel({
    sessionId: sessionId || null, now, config, profile, profileBasis, snapshot, compartments,
    contextBlocks: Array.isArray(snapshot.contextBlocks) ? snapshot.contextBlocks : [],
    memory: internal.memory.stats(), memoryRecords: internal.memory.forSession(sessionId || 'default', snapshot.workspace).slice(-50),
    usage: { ...usageAll, today: set.today, week: set.week, month: set.month, session: set.session, byDay, sessions: usageAll.sessions },
    ledgerStats: internal.ledger.stats(),
    vectorStatus: typeof internal.embeddingsStatus === 'function' ? internal.embeddingsStatus() : { enabled: config.vector?.enabled === 'auto', providers: [], text: '未配置 Provider（向量检索不可用）' },
    settingsModel: typeof internal.settingsModel === 'function' ? internal.settingsModel() : null,
    embedding: { enabled: config.vector?.enabled === 'auto', providers: typeof internal.embeddingsList === 'function' ? internal.embeddingsList() : [] },
    balance,
  });
  model.contextError = contextError;
  model.sessions = (usageAll.sessions ?? []).slice(0, 24).map((x) => ({ id: x.sessionId, label: String(x.sessionId).length > 22 ? `…${String(x.sessionId).slice(-21)}` : String(x.sessionId), tokens: x.total, calls: x.calls, lastTime: x.lastTime }));
  model.compartments = compartments.slice(0, 50).map((c) => ({ id: c.id, seqStart: c.seqStart, seqEnd: c.seqEnd, profile: c.profile, importance: c.importance ?? 0, p1: String(c.summary?.p1 ?? '').slice(0, 100), saved: Math.max(0, (c.coveredTokens ?? 0) - (c.summaryTokens ?? 0)), expanded: c.expanded === true }));
  cache.entries.set(cacheKey, model);
  return model;
}
export async function contextPayload(core, opts) { const model = await dashboardPayload(core, opts); return { ...model, context: model.context, main: model.main }; }
export function usagePayload(core, { range = 'all', sessionId = '', now = Date.now() } = {}) {
  const api = core.api;
  const summary = api.usage.summary(range, sessionId || undefined);
  const records = api.usage.records(range, { sessionId: sessionId || undefined, limit: 50 });
  const balance = typeof core.internal?.balanceSnapshot === 'function' ? core.internal.balanceSnapshot() : null;
  return { ok: true, schemaVersion: 2, range, sessionId: sessionId || null, updatedAt: now, summary, records: records.records?.slice(-50) ?? [], totalRecords: records.total ?? 0, balance };
}
export function etagOf(value) { return `"${sha256(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 32)}"`; }
export function notModified(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(',').map((s) => s.trim().replace(/^W\//, '')).includes(etag);
}
/** SSE 帧生成（可选通道）。 */
export function sseFrame(event, data, id) {
  return `${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
