import { estimateTokens } from './tokens.js';

export const FACT_CATEGORIES = new Set(['CHARACTER', 'PLOT', 'SETTING', 'FORESHADOWING', 'STYLE', 'SCENE_STATE', 'EDIT_ISSUE', 'CODE_STATE', 'CODE_DECISION', 'CODE_TEST', 'KNOWN_ISSUE', 'USER_DIRECTIVE']);
export const PROFILE_IDS = new Set(['writing', 'editing', 'coding']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 20000) => typeof v === 'string' && v.length <= max;

/** SummaryOutput v1 校验；失败即放弃本次压缩（fail-closed）。 */
export function validateSummary(input, profileId, budgets = { p1: 500, p2: 200, p3: 80, p4: 30 }, maxTotal = 1024) {
  const errors = [];
  if (!isObj(input)) return { ok: false, errors: ['输出不是 JSON 对象'] };
  if (!PROFILE_IDS.has(input.profile)) errors.push('profile 不在 writing/editing/coding');
  if (profileId && input.profile !== profileId) errors.push('profile 与当前档位不一致');
  if (!isObj(input.summary)) errors.push('summary 缺失');
  const summary = { p1: '', p2: '', p3: '', p4: '' };
  if (isObj(input.summary)) {
    for (const key of ['p1', 'p2', 'p3', 'p4']) {
      const value = input.summary[key];
      if (typeof value !== 'string') { errors.push(`summary.${key} 不是字符串`); continue; }
      summary[key] = value.trim();
      const used = estimateTokens(summary[key]);
      if (used > (budgets[key] ?? Infinity)) errors.push(`summary.${key} 超出预算（${used}）`);
    }
  }
  if (summary.p1.length === 0) errors.push('p1 为空');
  if (summary.p2.length === 0) summary.p2 = '（无）';
  if (summary.p3.length === 0) summary.p3 = '（无）';
  if (summary.p4.length === 0) summary.p4 = '（无）';
  if (!isObj(input.ledger)) errors.push('ledger 缺失');
  const ledger = isObj(input.ledger) ? input.ledger : {};
  const facts = [];
  if (input.facts !== undefined && !Array.isArray(input.facts)) errors.push('facts 不是数组');
  for (const fact of Array.isArray(input.facts) ? input.facts : []) {
    if (!isObj(fact) || !FACT_CATEGORIES.has(fact.category) || !str(fact.text, 2000) || fact.text.trim() === '') { errors.push('facts 条目无效'); continue; }
    const importance = Number.isFinite(fact.importance) ? Math.max(0, Math.min(100, Math.round(fact.importance))) : 50;
    facts.push({ category: fact.category, text: fact.text.trim(), importance });
  }
  const arr = (v, name) => { if (v !== undefined && !Array.isArray(v)) errors.push(`${name} 不是数组`); return Array.isArray(v) ? v : []; };
  const events = arr(input.events, 'events');
  const userDirectives = arr(input.userDirectives, 'userDirectives');
  const openQuestions = arr(input.openQuestions, 'openQuestions');
  const importance = Number.isFinite(input.importance) ? Math.max(0, Math.min(100, Math.round(input.importance))) : 0;
  const ledgerTokens = estimateTokens(JSON.stringify({ ledger, facts }));
  if (ledgerTokens > 400) errors.push(`ledger+facts 超出预算（${ledgerTokens}）`);
  const total = Object.values(summary).reduce((n, v) => n + estimateTokens(v), 0) + ledgerTokens;
  if (total > maxTotal) errors.push(`总输出超出预算（${total}）`);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], value: { profile: input.profile, summary, importance, ledger, facts, events, userDirectives, openQuestions } };
}

export function validateCompartment(c) {
  const errors = [];
  if (!isObj(c)) return { ok: false, errors: ['隔间不是对象'] };
  if (c.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  if (typeof c.id !== 'string' || !/^rc_/.test(c.id)) errors.push('id 无效');
  if (typeof c.sessionId !== 'string' || c.sessionId === '') errors.push('sessionId 无效');
  if (!PROFILE_IDS.has(c.profile)) errors.push('profile 无效');
  if (!Number.isInteger(c.seqStart) || !Number.isInteger(c.seqEnd) || c.seqEnd < c.seqStart) errors.push('seq 区间无效');
  if (!isObj(c.summary)) errors.push('summary 无效');
  if (!Number.isInteger(c.coveredTokens) || c.coveredTokens < 0) errors.push('coveredTokens 无效');
  return { ok: errors.length === 0, errors };
}

export function validateMemoryRecord(r) {
  const errors = [];
  if (!isObj(r)) return { ok: false, errors: ['记录不是对象'] };
  if (r.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  if (typeof r.id !== 'string' || !r.id.startsWith('rm_')) errors.push('id 无效');
  if (r.scope !== 'session' && r.scope !== 'project') errors.push('scope 无效');
  if (typeof r.category !== 'string' || r.category === '') errors.push('category 无效');
  if (typeof r.text !== 'string' || r.text.trim() === '') errors.push('text 为空');
  return { ok: errors.length === 0, errors };
}

export function validateUsageRecord(r) {
  if (!isObj(r) || r.schemaVersion !== 1 || typeof r.sessionId !== 'string') return { ok: false, errors: ['用量记录无效'] };
  return { ok: true, errors: [] };
}
