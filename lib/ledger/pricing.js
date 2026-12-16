import { existsSync } from 'node:fs';

export const DEFAULT_PRICING = {
  schemaVersion: 1,
  currency: 'CNY',
  unit: 'per_1m_tokens',
  note: '估算价目，以账单为准',
  peak: { timezone: 'Asia/Shanghai', windows: [['09:00', '12:00'], ['14:00', '18:00']], multiplier: 2, offPeakMultiplier: 1 },
  models: {
    'deepseek-flash': { input: 2, cached: 0.2, cacheWrite: 2, output: 8 },
    'deepseek-chat': { input: 2, cached: 0.2, cacheWrite: 2, output: 8 },
    'deepseek-reasoner': { input: 4, cached: 1, cacheWrite: 4, output: 16 },
    default: { input: 0, cached: 0, cacheWrite: 0, output: 0 },
  },
};
export function loadPricing(store, logger) {
  try {
    const file = store.path('pricing.json');
    if (!existsSync(file)) { store.writeJSON(file, DEFAULT_PRICING); return DEFAULT_PRICING; }
    const raw = store.readJSON(file, null);
    if (!raw || raw.schemaVersion !== 1 || typeof raw.models !== 'object') return DEFAULT_PRICING;
    return raw;
  } catch (error) { logger?.warn?.(`ranscope pricing load failed: ${error.message}`); return DEFAULT_PRICING; }
}
export function minuteOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
const minuteFormatters = new Map();
function minuteFormatter(timeZone) {
  const key = String(timeZone ?? 'Asia/Shanghai');
  if (!minuteFormatters.has(key)) minuteFormatters.set(key, new Intl.DateTimeFormat('en-GB', { timeZone: key, hour: '2-digit', minute: '2-digit', hour12: false }));
  return minuteFormatters.get(key);
}
export function localMinute(time, timeZone) {
  try {
    const parts = minuteFormatter(timeZone).formatToParts(new Date(time));
    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value);
    if (Number.isFinite(hour) && Number.isFinite(minute)) return hour * 60 + minute;
  } catch { /* fall through */ }
  const d = new Date(time);
  return d.getHours() * 60 + d.getMinutes();
}
export function isPeak(time, pricing) {
  const peak = pricing?.peak;
  if (!peak || !Array.isArray(peak.windows)) return false;
  const minute = localMinute(time, peak.timezone);
  for (const [a, b] of peak.windows) {
    const start = minuteOf(a); const end = minuteOf(b);
    if (start === null || end === null) continue;
    if (start <= end ? minute >= start && minute < end : minute >= start || minute < end) return true;
  }
  return false;
}
export function costOf(record, pricing) {
  const table = pricing?.models ?? {};
  const explicit = Object.prototype.hasOwnProperty.call(table, record.model) ? table[record.model] : null;
  const price = explicit ?? table.default ?? { input: 0, cached: 0, cacheWrite: 0, output: 0 };
  const mult = pricing?.peak ? (isPeak(record.time, pricing) ? Number(pricing.peak.multiplier ?? 1) : Number(pricing.peak.offPeakMultiplier ?? 1)) : 1;
  const perM = (tokens, rate) => (Number(tokens) || 0) * (Number(rate) || 0) / 1e6;
  const hasRate = (Number(price.input) || 0) + (Number(price.cached) || 0) + (Number(price.cacheWrite) || 0) + (Number(price.output) || 0) > 0;
  return {
    total: (perM(record.input, price.input) + perM(record.cached, price.cached) + perM(record.cacheWrite, price.cacheWrite) + perM(record.output, price.output)) * mult,
    currency: pricing?.currency ?? 'CNY',
    peak: isPeak(record.time, pricing),
    // 只有显式价目且费率非零才算“已计价”；未知模型即使回退 default 也标记为未计价。
    known: Boolean(explicit) && hasRate,
  };
}
