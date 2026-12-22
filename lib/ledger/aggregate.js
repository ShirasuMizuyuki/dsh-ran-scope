import { costOf } from './pricing.js';

export const emptyTotals = () => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0, pricedCalls: 0 });
export const addRecord = (totals, r) => {
  totals.input += Number(r.input) || 0;
  totals.cached += Number(r.cached) || 0;
  totals.cacheWrite += Number(r.cacheWrite) || 0;
  totals.output += Number(r.output) || 0;
  totals.total = totals.input + totals.cached + totals.cacheWrite + totals.output;
  totals.calls += 1;
  totals.cost += Number(r._cost) || 0;
  if (totals.pricedCalls === undefined) totals.pricedCalls = 0;
  if (r._priced) totals.pricedCalls += 1;
  return totals;
};
export const cacheHitRate = (t) => {
  const prompt = (t.input || 0) + (t.cached || 0) + (t.cacheWrite || 0);
  return prompt > 0 ? Math.round(((t.cached || 0) / prompt) * 1000) / 10 : null;
};
export const DEFAULT_TZ = 'Asia/Shanghai';
const dayFormatters = new Map();
const offsetFormatters = new Map();
function dayFormatter(timeZone) {
  if (!dayFormatters.has(timeZone)) dayFormatters.set(timeZone, new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return dayFormatters.get(timeZone);
}
function offsetFormatter(timeZone) {
  if (!offsetFormatters.has(timeZone)) offsetFormatters.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }));
  return offsetFormatters.get(timeZone);
}
export function dayKey(time, timeZone = DEFAULT_TZ) {
  try { return dayFormatter(timeZone).format(new Date(time)); }
  catch { const d = new Date(time); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
}
function zoneOffsetMs(time, timeZone) {
  try {
    const parts = offsetFormatter(timeZone).formatToParts(new Date(time));
    const get = (t) => Number(parts.find((p) => p.type === t)?.value);
    const y = get('year'); const mo = get('month'); const d = get('day'); let h = get('hour'); if (h === 24) h = 0;
    return Date.UTC(y, mo - 1, d, h, get('minute'), get('second')) - time;
  } catch { const d = new Date(time); return -d.getTimezoneOffset() * 60000; }
}
/** 配置时区（默认 Asia/Shanghai）的当日零点，和 byDay 日键口径一致。 */
export function startOfDay(now, timeZone = DEFAULT_TZ) {
  const [y, m, d] = dayKey(now, timeZone).split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d);
  const off = zoneOffsetMs(guess, timeZone); guess -= off;
  const off2 = zoneOffsetMs(guess, timeZone);
  if (off2 !== off) guess -= (off2 - off);
  return guess;
}
export function aggregate(records, { range = 'all', sessionId, now = Date.now(), pricing, prepared = false } = {}) {
  const timeZone = pricing?.peak?.timezone || DEFAULT_TZ;
  const from = range === 'today' ? startOfDay(now, timeZone) : range === '7d' ? now - 7 * 86400000 : range === '30d' ? now - 30 * 86400000 : 0;
  const total = emptyTotals();
  const byModel = new Map();
  const bySource = new Map();
  const byStation = new Map();
  const byDay = new Map();
  const sessions = new Map();
  for (const raw of records) {
    if (sessionId && raw.sessionId !== sessionId) continue;
    if (range !== 'all' && range !== 'session' && !(raw.time >= from && raw.time <= now)) continue;
    const r = prepared ? raw : (() => { const priced = costOf(raw, pricing); return { ...raw, _cost: priced.total, _priced: priced.known }; })();
    addRecord(total, r);
    const m = byModel.get(raw.model) ?? { model: raw.model, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0 };
    addRecord(m, r); byModel.set(raw.model, m);
    const s = bySource.get(raw.source) ?? { source: raw.source, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0 };
    addRecord(s, r); bySource.set(raw.source, s);
    if (raw.source === 'relay') {
      const provider = typeof raw.provider === 'string' && raw.provider !== '' ? raw.provider : 'unknown';
      const station = byStation.get(provider) ?? { provider, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0, lastTime: 0 };
      addRecord(station, r);
      station.lastTime = Math.max(station.lastTime, raw.time || 0);
      byStation.set(provider, station);
    }
    const day = raw._day ?? dayKey(raw.time || 0, timeZone);
    const d = byDay.get(day) ?? { day, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0 };
    addRecord(d, r); byDay.set(day, d);
    const sess = sessions.get(raw.sessionId) ?? { sessionId: raw.sessionId, lastTime: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0 };
    addRecord(sess, r); sess.lastTime = Math.max(sess.lastTime, raw.time || 0); sessions.set(raw.sessionId, sess);
  }
  const round = (n) => Math.round(n * 1e6) / 1e6;
  const finish = (t) => ({ ...t, cost: round(t.cost), cacheHitRate: cacheHitRate(t) });
  return {
    range,
    sessionId: sessionId ?? null,
    updatedAt: now,
    currency: pricing?.currency ?? 'CNY',
    note: pricing?.note ?? '估算价目，以账单为准',
    total: finish(total),
    byModel: [...byModel.values()].map(finish).sort((a, b) => b.total - a.total),
    bySource: [...bySource.values()].map(finish).sort((a, b) => b.total - a.total),
    byStation: [...byStation.values()].map(finish).sort((a, b) => b.total - a.total),
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).map((d) => ({ ...d, cost: round(d.cost) })),
    sessions: [...sessions.values()].map(finish).sort((a, b) => b.lastTime - a.lastTime),
  };
}
