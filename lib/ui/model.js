import { compactNumber, percent } from '../core/tokens.js';
import { classifySource, providerDisplayName, sourceLabel } from '../ledger/classify.js';

export { providerDisplayName, sourceLabel };

const clip = (text, n = 80) => {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const rowsOf = (obj, limit = 24) => Object.entries(obj ?? {}).slice(0, limit).map(([label, value]) => [label, typeof value === 'number' ? compactNumber(value) : String(value ?? '—')]);
const intPercent = percent;

/** 来源中文映射由 lib/ledger/classify.js 统一提供（official/relay/unknown + 中转站名称）。 */

/** 最大余数法：把非负 token 数组换算为整数百分比，合计恰为 100（全 0 时全为 0）。 */
export function largestRemainderPercent(values) {
  const list = Array.isArray(values) ? values.map((v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)) : [];
  if (list.length === 0) return [];
  const total = list.reduce((a, b) => a + b, 0);
  if (total <= 0) return list.map(() => 0);
  const exact = list.map((v) => (v / total) * 100);
  const floors = exact.map((v) => Math.floor(v));
  let remaining = 100 - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, r: v - floors[i] })).sort((a, b) => b.r - a.r || a.i - b.i);
  const out = [...floors];
  for (let k = 0; k < order.length && remaining > 0; k += 1) { out[order[k].i] += 1; remaining -= 1; }
  return out;
}

export function formatBytes(n) {
  let value = Number(n) || 0;
  if (value < 0) value = 0;
  for (const unit of ['B', 'KiB', 'MiB', 'GiB']) {
    if (value < 1024 || unit === 'GiB') return unit === 'B' ? `${Math.round(value)} B` : `${value.toFixed(1)} ${unit}`;
    value /= 1024;
  }
  return `${value.toFixed(1)} GiB`;
}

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

const formatTime = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—');

/** 余额展示模型：不含密钥，只含状态、数值、来源标签与更新时间。 */
export function buildBalanceModel(balance, config = {}) {
  const b = balance && typeof balance === 'object' ? balance : null;
  const enabled = config?.usage?.balance?.enabled !== false;
  const keySource = b?.keySource ?? config?.usage?.balance?.keySource ?? 'auto';
  const keySourceText = { auto: '自动', manual: '手动', off: '关闭' }[keySource] ?? '自动';
  const provider = b?.provider ?? config?.usage?.balance?.provider ?? 'deepseek';
  const relayName = typeof config?.usage?.balance?.relayName === 'string' ? config.usage.balance.relayName.trim() : '';
  const providerName = relayName || providerDisplayName(provider);
  const providerKind = classifySource(provider);
  const providerLabel = providerKind === 'relay' ? `中转站 · ${providerName}` : providerName;
  const titleText = `账户余额 · ${providerLabel}`;
  const base = {
    schemaVersion: 2, provider, providerName, providerLabel, titleText,
    enabled, status: b?.status ?? 'no-key', keySource, keySourceText,
    currency: b?.currency ?? 'CNY',
    total: Number.isFinite(b?.total) ? b.total : null,
    granted: Number.isFinite(b?.granted) ? b.granted : null,
    toppedUp: Number.isFinite(b?.toppedUp) ? b.toppedUp : null,
    available: b?.available === true,
    checkedAt: Number.isFinite(b?.checkedAt) ? b.checkedAt : 0,
    lastSuccessAt: Number.isFinite(b?.lastSuccessAt) ? b.lastSuccessAt : (Number.isFinite(b?.checkedAt) ? b.checkedAt : 0),
    error: typeof b?.error === 'string' ? b.error : null,
    updatedText: formatTime(b?.checkedAt),
    valueText: '—', caption: '', detailText: '', note: '估算/余额以账单为准',
    canRefresh: enabled && keySource !== 'off',
  };
  if (!enabled) return { ...base, valueText: '余额已关闭', caption: '在设置中开启「显示余额」', detailText: '' };
  if (keySource === 'off') return { ...base, valueText: '余额查询已关闭', caption: '密钥来源：关闭', detailText: '在设置中把密钥来源切到自动或手动即可查询' };
  if (base.status === 'ok') {
    const amount = base.total === null ? '—' : Number(base.total).toFixed(2);
    const parts = [];
    if (base.granted !== null) parts.push(`赠送 ${Number(base.granted).toFixed(2)}`);
    if (base.toppedUp !== null) parts.push(`充值 ${Number(base.toppedUp).toFixed(2)}`);
    return {
      ...base,
      valueText: `${amount} ${base.currency}`,
      caption: `${providerLabel} · ${base.currency} · 密钥来源：${keySourceText} · 更新 ${base.updatedText}`,
      detailText: parts.join(' · '),
    };
  }
  if (base.status === 'unsupported') {
    return {
      ...base, valueText: '该来源不支持余额查询', caption: `${providerLabel} · 密钥来源：${keySourceText}`,
      detailText: '可在设置切换余额提供方（DeepSeek 官方 / Kimi 官方）或手写 API Key', canRefresh: false,
    };
  }
  if (base.status === 'error') {
    const hasLast = base.total !== null;
    const amount = hasLast ? `${Number(base.total).toFixed(2)} ${base.currency}` : '查询失败';
    return {
      ...base,
      valueText: amount,
      caption: hasLast ? `${providerLabel} · ${base.currency} · 密钥来源：${keySourceText} · 上次 ${base.updatedText}` : `${providerLabel} · 密钥来源：${keySourceText}`,
      detailText: hasLast ? `查询失败，保留上次结果（上次 ${base.updatedText}）` : `查询失败：${base.error ?? '未知错误'}`,
    };
  }
  if (base.status === 'no-key') {
    return {
      ...base,
      valueText: '未配置 API Key',
      caption: `${providerLabel} · 密钥来源：${keySourceText}`,
      detailText: `去设置手动填写 ${providerLabel} 的 API Key`,
    };
  }
  return {
    ...base,
    valueText: base.total === null ? '暂无余额数据' : `${Number(base.total).toFixed(2)} ${base.currency}`,
    caption: `${providerLabel} · 密钥来源：${keySourceText}`,
    detailText: '点击「刷新余额」查询；余额只用于展示',
  };
}

const SESSION_PAGE_LIMIT = 20;

/** 会话管理 UI 模型（仅 TH-settings 有订阅者时生成，不进 dashboard 主快照）。 */
export function buildSessionManageModel({
  sessions = [], total = 0, offset = 0, limit = SESSION_PAGE_LIMIT,
  selected = [], results = [], unavailable = false, message = '',
} = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const sel = Array.isArray(selected) ? selected.filter((id) => typeof id === 'string') : [];
  const pageSize = Math.max(1, Math.min(50, Number(limit) || SESSION_PAGE_LIMIT));
  const page = Math.floor(Math.max(0, Number(offset) || 0) / pageSize) + 1;
  const pages = Math.max(1, Math.ceil((Number(total) || list.length) / pageSize));
  const options = (unavailable ? [] : list).filter((s) => s && s.deletable !== false).map((s) => ({
    value: String(s.sessionId),
    label: `${s.title || '无标题'} · ${String(s.sessionId).slice(-8)}`,
    description: `${s.workspace || '未知工作区'} · ${formatTime(s.updatedAt)} · ${formatBytes(s.sizeBytes)}`,
  }));
  const rows = list.map((s) => {
    const title = s.title || '无标题';
    return [title, String(s.sessionId).slice(-8), s.workspace || '—', formatTime(s.updatedAt), formatBytes(s.sizeBytes), s.deletable === false ? (s.reason || '不可删除') : '可删除'];
  });
  const resRows = (Array.isArray(results) ? results : []).map((r) => [String(r.sessionId).slice(-22), r.ok ? '已删除' : `${r.code || '失败'}：${r.message || '删除失败'}`]);
  return {
    statusText: unavailable ? '当前宿主不支持安全删除会话（仅可查看列表）' : (message || (list.length === 0 ? '没有可管理的会话' : `共 ${total} 个会话 · 第 ${page}/${pages} 页`)),
    options,
    rows,
    selected: sel,
    pageText: `第 ${page}/${pages} 页 · 每页 ${pageSize}`,
    totalText: `共 ${total} 个会话`,
    resultText: resRows.length === 0 ? '' : `删除结果（${resRows.length} 项）`,
    resultRows: resRows,
    unavailable,
  };
}

export const RESIDUE_KIND_LABELS = {
  'empty-dir': '空残留目录',
  'token-cache': 'token 缓存过期键',
  projcache: '项目缓存孤儿',
  'ranscope-cache': '蓝镜自身缓存',
  tombstone: '墓碑槽',
  'workspace-id': 'workspace 孤儿 ID',
};
export const residueKindLabel = (kind) => RESIDUE_KIND_LABELS[kind] ?? String(kind ?? '未知');

/** 残留清理 UI 模型。risky 只展示、不可选中、不可清理。 */
export function buildResidueModel({ plan = null, selected = [], result = null, page = 0, limit = 20, total = 0 } = {}) {
  const p = plan && typeof plan === 'object' ? plan : null;
  const items = Array.isArray(p?.items) ? p.items : [];
  const risky = Array.isArray(p?.risky) ? p.risky : [];
  const sel = Array.isArray(selected) ? selected.filter((id) => typeof id === 'string') : [];
  const pageSize = Math.max(1, Math.min(50, Number(limit) || 20));
  const totalItems = Math.max(Number(total) || 0, items.length);
  const pages = Math.max(1, Math.ceil(totalItems / pageSize));
  const currentPage = Math.min(Math.max(0, Math.floor(Number(page) || 0)), pages - 1);
  const shortTarget = (s) => { const text = String(s || ''); return text.length > 44 ? `…${text.slice(-40)}` : text; };
  const options = items.filter((i) => i && i.safe !== false).map((i) => ({
    value: String(i.id),
    label: `${i.level} · ${residueKindLabel(i.kind)} · ${Number(i.count) || 1} 项`,
    description: `${shortTarget(i.target)} · ${formatBytes(i.bytes)}`,
  }));
  // 原生数据包上限 32KB：表格只是概览，分页后每页最多 20 项；options 保留本页全部可选项。
  const rows = items.slice(0, pageSize).map((i) => [residueKindLabel(i.kind), i.level, String(Number(i.count) || 1), formatBytes(i.bytes), shortTarget(i.detail || i.target || '')]);
  const riskyRows = risky.slice(0, 8).map((r) => ['只报告', 'risky', '—', '—', shortTarget(`${r.target || r.path || ''}：${r.reason || r.why || '需人工核对'}`)]);
  const summaryRows = [
    ['DSH 状态', p?.dshRunning ? '运行中' : '未运行'],
    ['活会话', String(p?.liveSessions ?? 0)],
    ['墓碑', String(p?.tombstones ?? 0)],
    ['可清理项', String(items.length)],
    ['需人工核对', String(risky.length)],
    ['预计占用', formatBytes(p?.totals?.bytes ?? 0)],
  ];
  let resultText = '';
  const resultRows = [];
  if (result && result.ok) {
    resultText = `已清理 · 释放 ${formatBytes(result.freedBytes)}`;
    resultRows.push(['释放空间', formatBytes(result.freedBytes)], ['删除空目录', String(result.removedDirs ?? 0)],
      ['token 过期键', String(result.tokenStaleRemoved ?? 0)], ['项目缓存', String(result.projcacheRemoved ?? 0)],
      ['蓝镜缓存', String(result.ranscopeCacheRemoved ?? 0)], ['墓碑槽', String(result.tombstonesRemoved ?? 0)],
      ['workspace 修复', String(result.workspaceFixed ?? 0)],
      ['清单日志', result.logFile ? String(result.logFile).split(/[\\/]/).pop() : '—'],
      ['备份文件', String((result.backups ?? []).length)]);
  } else if (result && result.ok === false) {
    resultText = `清理失败：${result.message ?? result.code ?? '未知错误'}`;
  }
  return {
    statusText: p ? `${p.dshRunning ? 'DSH 运行中（L2/L3 需强制确认）' : 'DSH 未运行'} · 活会话 ${p.liveSessions ?? 0} · 墓碑 ${p.tombstones ?? 0}` : '尚未体检',
    summaryRows, itemRows: [...rows, ...riskyRows], options, selected: sel,
    pageText: p ? `第 ${currentPage + 1}/${pages} 页 · 每页 ${pageSize} 项 · 共 ${totalItems} 项` : '',
    resultText, resultRows,
    emptyText: items.length === 0 ? '没有可清理的残留' : '',
    unavailableText: '',
  };
}

/** 纯函数：Go、网页、导出共用同一份数据模型。 */
export function buildModel(input = {}) {
  const {
    sessionId = null, now = Date.now(), config = {}, profile = 'writing', profileBasis = 'default',
    snapshot = {}, compartments = [], memory = {}, memoryRecords = [], usage = {}, ledgerStats = {}, embedding = {}, vectorStatus = null, settingsModel = null, balance = null,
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
  const pct = intPercent(used, window);
  const profileLabel = { writing: '写作', editing: '编辑', coding: '编程' }[profile] ?? profile;
  const basisLabel = { tool: '工具', text: '文本', config: '配置', previous: '沿用上次', default: '默认' }[profileBasis] ?? profileBasis;
  const compRows = (compartments ?? []).slice(0, 50).map((c) => [
    String(c.id).slice(0, 15), `${c.seqStart}-${c.seqEnd}`, c.profile, String(c.importance ?? 0),
    clip(c.summary?.p1 ?? '', 60), compactNumber(Math.max(0, (c.coveredTokens ?? 0) - (c.summaryTokens ?? 0))), c.expanded ? '已展开' : '收起',
  ]);
  const safeTokens = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const breakdownItems = [
    { key: 'system', label: '系统', tokens: safeTokens(sys) },
    { key: 'tools', label: '工具', tokens: safeTokens(tools) },
    { key: 'dialog', label: '对话', tokens: safeTokens(dialog) },
    { key: 'summary', label: '摘要', tokens: safeTokens(summary) },
    { key: 'memory', label: '记忆', tokens: safeTokens(memoryTokens) },
  ];
  const percents = largestRemainderPercent(breakdownItems.map((i) => i.tokens));
  breakdownItems.forEach((item, i) => { item.percent = percents[i] ?? 0; });
  const breakdownTotal = breakdownItems.reduce((n, i) => n + i.tokens, 0);
  const breakdown = {
    total: breakdownTotal,
    items: breakdownItems,
    rows: breakdownItems.map((i) => [i.label, `${compactNumber(i.tokens)} · ${i.percent}%`]),
    chart: { categories: breakdownItems.map((i) => i.label), values: breakdownItems.map((i) => i.tokens) },
  };
  const enabled = config?.engine?.enabled ?? 'shadow';
  const main = {
    pressureText: pct === null ? '—' : `${pct}%`,
    usedText: compactNumber(used), windowText: window > 0 ? compactNumber(window) : '—',
    profileText: `${profileLabel} · ${basisLabel}`, stateText: `${enabled === 'on' ? '压缩开启' : enabled === 'shadow' ? '影子模式' : '压缩关闭'}`,
    summaryText: `压力 ${pct === null ? '—' : `${pct}%`} · 上下文 ${compactNumber(used)} / ${window > 0 ? compactNumber(window) : '—'} · 待回收 ${compactNumber(Math.max(0, used - (config?.engine?.forceThreshold ?? 85) / 100 * window))}`,
    breakdown,
    compartmentRows: compRows,
    memoryText: `会话 ${memory.session ?? 0} · 项目 ${memory.project ?? 0} · 共 ${memory.total ?? 0}`,
    profileRows: profileRows(profile, compartments),
    memoryRows: rowsOf({ 会话: memory.session ?? 0, 项目: memory.project ?? 0, 总数: memory.total ?? 0 }),
    highlights: (compartments ?? []).slice(0, 5).map((c) => ({ title: `${String(c.id).slice(0, 15)} · ${c.profile}`, subtitle: clip(c.summary?.p1 ?? '', 40), trailing: `${compactNumber(c.coveredTokens)}→${compactNumber(c.summaryTokens)}` })),
  };
  const total = usageStatsOf(usage.total);
  const sessionStats = usageStatsOf(usage.session);
  const hasSession = Boolean(sessionId);
  const rateText = (value) => (value === null || value === undefined || !Number.isFinite(Number(value))
    ? '—' : `${Number(value).toFixed(1)}%`);
  const sessionCacheHitText = hasSession ? rateText(sessionStats.cacheHitRate) : '—';
  const sessionPrompt = (Number(sessionStats.input) || 0) + (Number(sessionStats.cached) || 0) + (Number(sessionStats.cacheWrite) || 0);
  const sessionCacheHint = hasSession && sessionPrompt > 0
    ? `缓存 ${compactNumber(sessionStats.cached || 0)} / 输入 ${compactNumber(sessionStats.input || 0)}`
    : '';
  const chartDays = (usage.byDay ?? []).slice(-14);
  const balanceModel = buildBalanceModel(balance, config);
  const relayOverride = config?.usage?.balance?.relayName && config.usage.balance.provider
    ? { [config.usage.balance.provider]: config.usage.balance.relayName } : {};
  const sourceRows = (usage.bySource ?? []).map((s) => {
    const label = s.source === 'relay' ? '中转站（汇总）' : sourceLabel(s.source);
    return [label, `${s.calls} 次`, compactNumber(usageTotalNumber(s)), `${Number(s.cost ?? 0).toFixed(4)}`];
  });
  const stationRows = (usage.byStation ?? []).map((s) => [
    `中转站 · ${providerDisplayName(s.provider, relayOverride)}`,
    `${s.calls} 次`, compactNumber(usageTotalNumber(s)), `${Number(s.cost ?? 0).toFixed(4)}`,
  ]);
  const usageModel = {
    updatedText: new Date(now).toLocaleString('zh-CN', { hour12: false }),
    totals: [
      ['累计', compactNumber(usageTotalNumber(usage.total))],
      ['本会话', compactNumber(usageTotalNumber(usage.session))],
      ['本对话缓存命中', sessionCacheHitText],
      ['今日', compactNumber(usageTotalNumber(usage.today))],
      ['近 7 天', compactNumber(usageTotalNumber(usage.week))],
      ['近 30 天', compactNumber(usageTotalNumber(usage.month))],
      ['缓存命中率', rateText(total.cacheHitRate)],
      ['估算费用', `${(Number(total.cost) || 0).toFixed(4)} ${usage.currency ?? 'CNY'}`],
    ],
    sessionCacheHitText,
    sessionCacheHint,
    modelRows: (usage.byModel ?? []).slice(0, 20).map((m) => [m.model, `${m.calls} 次`, compactNumber(usageTotalNumber(m)), `${Number(m.cost ?? 0).toFixed(4)}`]),
    sourceRows: [...sourceRows, ...stationRows],
    chart: { categories: chartDays.map((d) => d.day.slice(5)), values: chartDays.map((d) => usageTotalNumber(d)) },
    note: usage.note ?? '估算价目，以账单为准',
    balance: balanceModel,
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
    ok: true, schemaVersion: 4, sessionId, updatedAt: now,
    config: { enabled, profile: config?.engine?.profile ?? 'auto', exportImage: config?.ui?.exportImage !== false },
    settings: settingsModel,
    vectorStatus: vector,
    balance: balanceModel,
    main, usage: usageModel, context: contextModel, embedding: embeddingModel,
  };
}

export function stripTextOf(model) {
  const m = model?.main ?? {};
  const text = `上下文 ${m.pressureText ?? '—'} · ${m.profileText ?? ''} · ${m.stateText ?? ''}`;
  return text.length > 24 ? `${text.slice(0, 23)}…` : text;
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
