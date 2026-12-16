import { compactNumber, percent } from '../core/tokens.js';

const clip = (text, n = 80) => {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const rowsOf = (obj, limit = 24) => Object.entries(obj ?? {}).slice(0, limit).map(([label, value]) => [label, typeof value === 'number' ? compactNumber(value) : String(value ?? '—')]);

/** B1：用量形状兼容——既接受直接数字，也接受聚合对象 {total:{...}} 与 totals 对象 {total:number}。 */
export function usageTotalNumber(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : 0;
  if (!x || typeof x !== 'object') return 0;
  if (typeof x.total === 'number') return Number.isFinite(x.total) ? x.total : 0;
  if (x.total && typeof x.total === 'object' && typeof x.total.total === 'number') return Number.isFinite(x.total.total) ? x.total.total : 0;
  return 0;
}
/** 取 totals 统计对象（cost/cacheHitRate/calls 等字段所在层）。 */
export function usageStatsOf(x) {
  if (!x || typeof x !== 'object') return {};
  if (x.total && typeof x.total === 'object') return x.total;
  if (typeof x.total === 'number') return x;
  return {};
}

function profileRows(profile, compartments) {
  const latest = [...(compartments ?? [])].reverse().find((c) => c.profile === profile) ?? [...(compartments ?? [])].reverse()[0];
  const ledger = latest?.ledger ?? {};
  const rows = [];
  if (profile === 'writing') {
    rows.push(['作品 / 章节', [ledger.work, ledger.chapter].filter(Boolean).join(' · ') || '—']);
    const open = (ledger.foreshadowing ?? []).filter((f) => f && f.status !== 'paid').map((f) => String(f.text ?? '').slice(0, 24)).filter(Boolean);
    rows.push(['未收伏笔', open.length ? `${open.length} 条：${open.slice(0, 3).join('；')}` : '—']);
    rows.push(['人物', String((ledger.characters ?? []).filter((c) => c?.name).length || 0)]);
  } else if (profile === 'editing') {
    const issues = (ledger.issues ?? []).filter((i) => i && i.status === 'open');
    const locked = ledger.constraints?.locked ?? [];
    rows.push(['revision', String(ledger.revision ?? '—')]);
    rows.push(['未解决 issues', String(issues.length)]);
    rows.push(['禁改项', locked.length ? locked.slice(0, 3).map((x) => typeof x === 'string' ? x : x?.text ?? '').filter(Boolean).join('；') : '—']);
  } else if (profile === 'coding') {
    const errors = (ledger.errors ?? []).filter((e) => e && e.resolved === false);
    const tests = (ledger.tests ?? []).map((t) => `${t?.what ?? ''}:${t?.result ?? ''}`);
    rows.push(['当前任务', String(ledger.goal || ledger.state?.doing?.[0] || '—')]);
    rows.push(['改动文件数', String((ledger.files ?? []).length)]);
    rows.push(['未解决报错', String(errors.length)]);
    rows.push(['测试状态', tests.length ? clip(tests.slice(0, 2).join('；'), 40) : '—']);
  }
  return rows;
}

/** 纯函数：Go、网页、导出共用同一份数据模型。 */
export function buildModel(input = {}) {
  const {
    sessionId = null, now = Date.now(), config = {}, profile = 'writing', profileBasis = 'default',
    snapshot = {}, compartments = [], memory = {}, memoryRecords = [], usage = {}, ledgerStats = {}, embedding = {}, vectorStatus = null, settingsModel = null,
  } = input;
  const window = Number(snapshot.window) || 0;
  const used = Number.isFinite(snapshot.usedTokens) ? snapshot.usedTokens : 0;
  const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  let sys = 0, tools = 0, dialog = 0, summary = 0;
  for (const n of nodes) {
    const t = Number(n.tokens) || 0;
    if (n.role === 'system' || n.role === 'developer') sys += t;
    else if (n.role === 'tool') tools += t;
    else if (n.isPlaceholder || n.compacted) summary += t;
    else dialog += t;
  }
  if (snapshot.breakdown && typeof snapshot.breakdown === 'object') {
    if (Number.isFinite(snapshot.breakdown.system)) sys = snapshot.breakdown.system;
    if (Number.isFinite(snapshot.breakdown.tools)) tools = snapshot.breakdown.tools;
    if (Number.isFinite(snapshot.breakdown.dialog)) dialog = snapshot.breakdown.dialog;
    if (Number.isFinite(snapshot.breakdown.summary)) summary = snapshot.breakdown.summary;
  }
  const memoryTokens = Number.isFinite(snapshot.memoryTokens) ? snapshot.memoryTokens : 0;
  const pct = percent(used, window);
  const profileLabel = { writing: '写作', editing: '编辑', coding: '编程' }[profile] ?? profile;
  const basisLabel = { tool: '工具', text: '文本', config: '配置', previous: '沿用上次', default: '默认' }[profileBasis] ?? profileBasis;
  const compRows = (compartments ?? []).slice(0, 50).map((c) => [
    String(c.id).slice(0, 15), `${c.seqStart}-${c.seqEnd}`, c.profile, String(c.importance ?? 0),
    clip(c.summary?.p1 ?? '', 60), compactNumber(Math.max(0, (c.coveredTokens ?? 0) - (c.summaryTokens ?? 0))), c.expanded ? '已展开' : '收起',
  ]);
  const enabled = config?.engine?.enabled ?? 'shadow';
  const main = {
    pressureText: pct === null ? '—' : `${pct}%`,
    usedText: compactNumber(used), windowText: window > 0 ? compactNumber(window) : '—',
    profileText: `${profileLabel} · ${basisLabel}`, stateText: `${enabled === 'on' ? '压缩开启' : enabled === 'shadow' ? '影子模式' : '压缩关闭'}`,
    summaryText: `压力 ${pct === null ? '—' : `${pct}%`} · 上下文 ${compactNumber(used)} / ${window > 0 ? compactNumber(window) : '—'} · 待回收 ${compactNumber(Math.max(0, used - (config?.engine?.forceThreshold ?? 85) / 100 * window))}`,
    breakdown: { rows: [['系统', compactNumber(sys)], ['工具', compactNumber(tools)], ['对话', compactNumber(dialog)], ['摘要', compactNumber(summary)], ['记忆', compactNumber(memoryTokens)]] },
    compartmentRows: compRows,
    memoryText: `会话 ${memory.session ?? 0} · 项目 ${memory.project ?? 0} · 共 ${memory.total ?? 0}`,
    profileRows: profileRows(profile, compartments),
    memoryRows: rowsOf({ 会话: memory.session ?? 0, 项目: memory.project ?? 0, 总数: memory.total ?? 0 }),
    highlights: (compartments ?? []).slice(0, 5).map((c) => ({ title: `${String(c.id).slice(0, 15)} · ${c.profile}`, subtitle: clip(c.summary?.p1 ?? '', 40), trailing: `${compactNumber(c.coveredTokens)}→${compactNumber(c.summaryTokens)}` })),
  };
  const total = usageStatsOf(usage.total);
  const chartDays = (usage.byDay ?? []).slice(-14);
  const usageModel = {
    updatedText: new Date(now).toLocaleString('zh-CN', { hour12: false }),
    totals: [
      ['累计', compactNumber(usageTotalNumber(usage.total))],
      ['本会话', compactNumber(usageTotalNumber(usage.session))],
      ['今日', compactNumber(usageTotalNumber(usage.today))],
      ['近 7 天', compactNumber(usageTotalNumber(usage.week))],
      ['近 30 天', compactNumber(usageTotalNumber(usage.month))],
      ['缓存命中率', total.cacheHitRate === null || total.cacheHitRate === undefined ? '—' : `${total.cacheHitRate}%`],
      ['估算费用', `${(Number(total.cost) || 0).toFixed(4)} ${usage.currency ?? 'CNY'}`],
    ],
    modelRows: (usage.byModel ?? []).slice(0, 20).map((m) => [m.model, `${m.calls} 次`, compactNumber(usageTotalNumber(m)), `${Number(m.cost ?? 0).toFixed(4)}`]),
    sourceRows: (usage.bySource ?? []).map((s) => [s.source, `${s.calls} 次`, compactNumber(usageTotalNumber(s)), `${Number(s.cost ?? 0).toFixed(4)}`]),
    chart: { categories: chartDays.map((d) => d.day.slice(5)), values: chartDays.map((d) => usageTotalNumber(d)) },
    note: usage.note ?? '估算价目，以账单为准',
    sessionRows: (usage.sessions ?? []).slice(0, 12).map((s) => [String(s.sessionId).slice(-22), `${s.calls} 次`, compactNumber(usageTotalNumber(s))]),
    ledgerText: `记录 ${ledgerStats.records ?? 0} · 文件 ${ledgerStats.files ?? 0}`,
  };
  const contextModel = {
    ...main,
    breakdownRows: main.breakdown.rows,
    compartmentRows: compRows,
    profileRows: main.profileRows,
    memoryRows: main.memoryRows,
  };
  const vector = vectorStatus ?? embedding ?? {};
  const providerList = Array.isArray(vector.providers) ? vector.providers.map((p) => typeof p === 'string' ? p : p.id).filter(Boolean) : [];
  const vectorActive = vector.active ?? Boolean(vector.enabled && providerList.length);
  const embeddingModel = {
    statusText: vectorActive ? '已启用' : (vector.enabled ? '已启用（不可用）' : '默认关闭'),
    providerText: providerList.length ? providerList.join('、') : '无外部 Provider',
    note: vector.text ?? (providerList.length ? '' : '未配置 Provider（向量检索不可用）'),
    available: Boolean(vector.available),
  };
  return {
    ok: true, schemaVersion: 2, sessionId, updatedAt: now,
    config: { enabled, profile: config?.engine?.profile ?? 'auto' },
    settings: settingsModel,
    vectorStatus: vector,
    main, usage: usageModel, context: contextModel, embedding: embeddingModel,
  };
}

export function stripTextOf(model) {
  const m = model?.main ?? {};
  const text = `上下文 ${m.pressureText ?? '—'} · ${m.profileText ?? ''} · ${m.stateText ?? ''}`;
  return text.length > 24 ? `${text.slice(0, 23)}…` : text;
}
export function turnNoteOf(model) {
  const m = model?.main ?? {};
  return { text: `压力 ${m.pressureText ?? '—'} · ${m.profileText ?? ''}`, tone: m.pressureText !== '—' && parseFloat(m.pressureText) >= 85 ? 'warn' : undefined };
}


/** F13：每轮尾注，包含缓存命中/未命中，遵守 16 字限制。 */
export function turnNoteText({ total, input = 0, cached = 0, cacheWrite = 0 } = {}) {
  const prompt = (Number(input) || 0) + (Number(cached) || 0) + (Number(cacheWrite) || 0);
  if (!(prompt > 0)) return `本轮 ${compactNumber(total ?? 0)} tok`;
  const hit = Math.round(((Number(cached) || 0) / prompt) * 100);
  const miss = Math.max(0, 100 - hit);
  const suffix = `命中${hit}% 未命中${miss}%`;
  let text = suffix;
  if (Number.isFinite(Number(total))) {
    const prefix = `${compactNumber(total)} `;
    if ([...prefix].length + [...suffix].length <= 16) text = prefix + suffix;
  }
  return [...text].slice(0, 16).join('');
}
