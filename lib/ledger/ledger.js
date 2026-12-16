import { homedir } from 'node:os';
import { join } from 'node:path';
import { scanSessions, parseSessionLog } from './scan.js';
import { aggregate, startOfDay, dayKey, DEFAULT_TZ } from './aggregate.js';
import { loadPricing, costOf } from './pricing.js';

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const sourceOf = (provider) => (/relay|proxy|openrouter|中转/i.test(provider) ? 'relay' : 'official');

function usageOfEvent(event, sessionId) {
  if (!event || (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')) return null;
  let u = event.data?.usage;
  if ((!u || typeof u !== 'object') && Array.isArray(event.data?.stream)) {
    for (let i = event.data.stream.length - 1; i >= 0; i -= 1) {
      const chunk = event.data.stream[i]?.chunk;
      if (chunk?.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') { u = chunk.usage; break; }
    }
  }
  if (!u || typeof u !== 'object') return null;
  const input = count(u.inputTokens); const cached = count(u.cacheReadTokens);
  const cacheWrite = count(u.cacheWriteTokens); const output = count(u.outputTokens);
  if (input + cached + cacheWrite + output <= 0) return null;
  const source = event.data?.message?.source ?? {};
  const provider = typeof source.provider === 'string' ? source.provider : '';
  return {
    schemaVersion: 1,
    sessionId,
    turn: String(event.data?.turn ?? ''),
    step: event.data?.step,
    model: typeof source.model === 'string' && source.model !== '' ? source.model : 'unknown',
    provider,
    source: sourceOf(provider),
    input, cached, cacheWrite, output,
    cost: 0,
    seq: Number(event.seq) || 0,
    time: Number(event.time) || Date.now(),
  };
}

/** 新用量账本：实时入账 + 文件增量扫描去重 + 聚合。 */
export class UsageLedger {
  constructor({ store, clock, logger, sessionsRoot, emitter }) {
    this.store = store; this.clock = clock; this.logger = logger; this.emitter = emitter;
    this.sessionsRoot = sessionsRoot ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
    this.pricing = loadPricing(store, logger);
    this.index = store.readUsageIndex();
    this.live = new Map();
    for (const rec of this.index.live ?? []) if (rec && typeof rec.sessionId === 'string') this.live.set(`${rec.sessionId}:${rec.seq}:${rec.time}`, rec);
    this.scanned = new Map();
    this.unavailable = [];
    this.refreshing = null;
    this.disposed = false;
    this.writeTimer = null;
    this.dirty = false;
    this.version = 0;
    this.summariesCache = { key: null, value: null };
  }
  collapse() {
    const map = new Map();
    for (const r of this.scanned.values()) map.set(`${r.sessionId}:${r.seq}`, r);
    for (const r of this.live.values()) map.set(`${r.sessionId}:${r.seq}`, r);
    return [...map.values()].sort((a, b) => a.time - b.time);
  }
  allRecords() { return this.collapse(); }
  scheduleWrite() {
    this.dirty = true;
    if (this.writeTimer !== null) return;
    this.writeTimer = setTimeout(() => { this.writeTimer = null; this.flush(); }, 400);
    if (typeof this.writeTimer.unref === 'function') this.writeTimer.unref();
  }
  /** 单次 collapse 后聚合 5 个区间（dashboard 共用）。 */
  summaries(sessionId) {
    const cacheKey = `${this.version}:${sessionId || ''}`;
    if (this.summariesCache.key === cacheKey) return this.summariesCache.value;
    const tz = this.pricing?.peak?.timezone || DEFAULT_TZ;
    // 每个记录只计算一次费用与日键，5 个区间复用（F14 单次聚合）
    const prepared = this.collapse().map((r) => {
      const priced = costOf(r, this.pricing);
      return { ...r, _cost: priced.total, _priced: priced.known, _day: dayKey(r.time || 0, tz) };
    });
    const now = this.clock.now();
    const mk = (range, sid) => aggregate(prepared, { range, sessionId: sid, now, pricing: this.pricing, prepared: true });
    const value = { all: mk('all'), today: mk('today'), week: mk('7d'), month: mk('30d'), session: sessionId ? mk('session', sessionId) : null };
    this.summariesCache = { key: cacheKey, value };
    return value;
  }
  async refresh({ force = false } = {}) {
    if (this.disposed) return { records: 0 };
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const result = scanSessions(this.sessionsRoot, this.index.files ?? {}, { force });
        this.unavailable = result.unavailable;
        if (force || result.unavailable.length < Object.keys(result.files).length) {
          this.index.files = result.files;
          this.store.writeUsageIndex({ ...this.index, live: [...this.live.values()] });
        }
        const map = new Map();
        for (const r of result.records) map.set(`${r.sessionId}:${r.seq}`, r);
        this.scanned = map;
        this.version += 1;
        this.emitter?.emit('usage:refreshed', { records: map.size });
        return { records: map.size, unavailable: result.unavailable.length };
      } catch (error) {
        this.logger?.warn?.(`ranscope ledger refresh failed: ${error?.message ?? error}`);
        return { records: 0, error: error?.message ?? String(error) };
      } finally { this.refreshing = null; }

    })();
    return this.refreshing;
  }
  /** 实时事件入账：立即记 seq、落盘防重启丢失；扫描到同 seq 时去重覆盖。 */
  noteLive(sessionId, event) {
    if (this.disposed || typeof sessionId !== 'string' || sessionId === '') return null;
    const rec = usageOfEvent(event, sessionId);
    if (!rec) return null;
    const key = `${rec.sessionId}:${rec.seq}:${rec.time}`;
    this.live.set(key, rec);
    this.version += 1;
    this.scheduleWrite();
    this.emitter?.emit('usage:recorded', rec);
    return rec;
  }
  summary(range = 'all', sessionId = null) {
    return aggregate(this.collapse(), { range, sessionId: sessionId || undefined, now: this.clock.now(), pricing: this.pricing });
  }
  records({ range = 'all', sessionId = null, limit = 200, offset = 0 } = {}) {
    const now = this.clock.now();
    const tz = this.pricing?.peak?.timezone || DEFAULT_TZ;
    const from = range === 'today' ? startOfDay(now, tz) : range === '7d' ? now - 7 * 86400000 : range === '30d' ? now - 30 * 86400000 : 0;
    let list = this.collapse();
    if (sessionId) list = list.filter((r) => r.sessionId === sessionId);
    if (range !== 'all' && range !== 'session') list = list.filter((r) => r.time >= from && r.time <= now);
    const start = Math.max(0, Number(offset) || 0);
    return { total: list.length, offset: start, limit, records: list.slice(start, start + Math.max(1, Math.min(1000, Number(limit) || 200))) };
  }
  async loadSessionFile(sessionId) {
    const file = Object.keys(this.index.files ?? {}).find((p) => p.includes(sessionId));
    if (!file) return null;
    try {
      const { readFileSync } = await import('node:fs');
      const zlib = (await import('node:zlib')).default;
      const raw = readFileSync(file);
      const text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
      return parseSessionLog(text, sessionId);
    } catch { return null; }
  }
  stats() {
    return { records: this.collapse().length, files: Object.keys(this.index.files ?? {}).length, unavailable: this.unavailable.length, currency: this.pricing.currency };
  }
  flush() {
    if (this.writeTimer !== null) { clearTimeout(this.writeTimer); this.writeTimer = null; }
    this.dirty = false;
    try { this.store.writeUsageIndex({ ...this.index, live: [...this.live.values()] }); return true; } catch { return false; }
  }
  dispose() { this.disposed = true; this.refreshing = null; this.flush(); }
}
