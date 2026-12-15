// 面板视图与本地化数据格式化。视图只绘制数据绑定，
// 所有数字/字符串都来自 buildPanelData() 生成的 data.*。
// 上下文面板沿用上下文宿主的原生布局：压力 / Token / 待回收指标、圆环图、
// 消息构成、历史摘要与记忆、维护与诊断、警告和最近操作，后面附带详细分区。

import { compact, formatMoney, percentText, totalTokensOf } from './analyze.js'

const WORDS = {
  zh: {
    title: '蓝镜',
    context: '当前上下文',
    scopeSession: '视图：本会话',
    pressure: '压力',
    tokensMetric: '已用 / 窗口',
    pending: '待回收',
    costMetric: '费用',
    estimate: '估算',
    next: '下一轮预计',
    window: '窗口',
    windowUnknown: '窗口大小未知',
    used: '已用',
    composition: '上下文构成',
    messageComposition: '消息构成（估算）',
    partDetail: '详细构成（估算）',
    partCol: '部分',
    tokenCol: 'Token',
    shareCol: '占比',
    system: '系统提示',
    tools: '工具定义',
    developer: '开发者指令',
    user: '用户消息',
    assistantText: '助手文本',
    assistantReasoning: '助手思考',
    assistantTools: '助手工具调用',
    assistantOther: '助手其他',
    toolResult: '工具结果',
    historySummary: '历史摘要',
    other: '其他',
    systemShort: '系统',
    toolsShort: '工具',
    messagesShort: '消息',
    conversation: '对话',
    reasoning: '思考',
    toolCalls: '工具调用',
    toolResults: '工具结果',
    compartments: '历史摘要',
    memories: '记忆',
    profile: '用户画像',
    otherShort: '其他',
    historyMemory: '历史摘要与记忆',
    historianRunning: '摘要任务',
    running: '运行中',
    idle: '空闲',
    covered: '已覆盖 token',
    lastPublished: '最近发布',
    queue: '待回收队列',
    queueTags: '入队条目',
    memoryTotal: '记忆总数',
    memoryInjected: '注入记忆',
    memoryTokens: '记忆估算',
    profileTokens: '画像估算',
    verified: '已验证',
    verifiedLast: '本次验证',
    unverified: '未验证',
    maintenance: '维护与诊断',
    lastSweep: '最近巡检',
    expired: '过期归档',
    updatedCount: '已更新',
    archived: '已归档',
    warnings: '警告',
    recent: '最近操作',
    noWarnings: '暂无警告',
    noRecent: '暂无操作记录',
    tokens: 'Token 明细（本对话）',
    itemCol: '项目',
    valueCol: '数量',
    input: '未缓存输入',
    cacheRead: '缓存命中',
    cacheWrite: '缓存写入',
    output: '输出',
    totalTokens: '合计 Token',
    calls: '模型调用',
    hitRate: '缓存命中率',
    turnsTitle: '每轮上下文',
    turnCol: '轮次',
    turnContextCol: '上下文',
    turnCachedCol: '缓存命中',
    turnMissCol: '未命中',
    turnCaption: '上下文为该轮最后一次调用的输入 Token（最近 50 轮）；未命中=未缓存输入+缓存写入。',
    outputComposition: '输出组成（估算）',
    reported: '上报',
    toolCall: '工具调用',
    toolCallCount: '工具调用次数',
    assistantText2: '助手正文',
    costTitle: '费用（估算）',
    totalCost: '估算总费用',
    costItem: '计费项',
    costCol: '费用',
    cacheSavings: '缓存节省',
    peakCalls: '峰时调用',
    offPeakCalls: '谷时调用',
    priced: '已计价',
    unpriced: '未计价',
    modelCol: '模型',
    models: '模型分布',
    accountTitle: '账号花费（估算）',
    accountCol: '账号',
    accountOfficial: '官方账号',
    accountRelay: '中转站账号',
    refresh: '刷新',
    copy: '复制统计',
    copied: '已复制统计',
    noteTokens: 'Token 为模型上报值；上下文构成、思考与工具调用为估算（约 4 字符/Token）。',
    noteCost: '费用按 DeepSeek 官方峰谷价估算：缓存写入按未命中输入价，思考/工具调用费用含在输出中；中转站账号也按相同价目估算，实际以账单为准。',
    unpricedNote: (n) => `其中 ${n} 次调用未匹配官方价目，费用未计入。`,
    warningUnpriced: (n) => `${n} 次模型调用未匹配官方价目`,
    warningHighContext: '上下文压力较高，建议压缩旧历史',
    noPrice: '未匹配官方价目',
    noSession: '从具体对话的「插件」页签打开，可查看该对话的上下文、Token 与费用。',
    readError: '读取会话数据失败，请点刷新重试。',
    updated: (time) => `更新于 ${time}`,
    callsUnit: '次',
    usedOf: (p) => `已用 ${p}`,
    costCaption: (peak, off) => `峰时 ${peak} 次 / 谷时 ${off} 次`,
    compression: '上下文压缩',
    compactions: '已压缩次数',
    releasedTokens: '累计释放 Token',
    summaryTokens: '当前摘要占用',
    lastCompact: '最近压缩',
    noCompact: '暂无压缩记录',
    compactRowTitle: '历史压缩',
    compactRowDetail: (time, saved, items) => `${time} · 释放 ${saved} tok · ${items} 条`,
    modeHint: '压缩模式：/ctx-wrapup 使用移植的上下文摘要实现；官方模式调用 DSH 内置 /compact。默认 /ctx-wrapup。点「压缩上下文」执行当前模式，会改写请求前缀，缓存命中可能下降。',
    modeWrapup: '/ctx-wrapup（默认）',
    modeOfficial: '官方模式（/compact）',
    modeSwitchedWrapup: '已切换为 /ctx-wrapup 模式',
    modeSwitchedOfficial: '已切换为官方模式',
    confirmCompact: '压缩上下文',
    cancel: '取消',
    compactStarted: '正在压缩上下文…',
    officialStarted: '正在执行官方压缩…',
    wrapupStarted: '正在执行 /ctx-wrapup…',
    compactCancelled: '已取消',
    compactError: '当前无法压缩，请稍后重试',
  },
  en: {
    title: 'Ran Scope',
    context: 'Current context',
    scopeSession: 'View: this session',
    pressure: 'Pressure',
    tokensMetric: 'Used / window',
    pending: 'Pending',
    costMetric: 'Cost',
    estimate: 'estimate',
    next: 'Next prompt est.',
    window: 'Window',
    windowUnknown: 'Window unknown',
    used: 'used',
    composition: 'Context composition',
    messageComposition: 'Message composition (est.)',
    partDetail: 'Detailed composition (est.)',
    partCol: 'Part',
    tokenCol: 'Tokens',
    shareCol: 'Share',
    system: 'System prompt',
    tools: 'Tool definitions',
    developer: 'Developer notes',
    user: 'User messages',
    assistantText: 'Assistant text',
    assistantReasoning: 'Assistant reasoning',
    assistantTools: 'Assistant tool calls',
    assistantOther: 'Assistant other',
    toolResult: 'Tool results',
    historySummary: 'History summary',
    other: 'Other',
    systemShort: 'Sys',
    toolsShort: 'Tools',
    messagesShort: 'Msgs',
    conversation: 'Conversation',
    reasoning: 'Reasoning',
    toolCalls: 'Tool calls',
    toolResults: 'Tool results',
    compartments: 'Compactions',
    memories: 'Memories',
    profile: 'User profile',
    otherShort: 'Other',
    historyMemory: 'Historian & memory',
    historianRunning: 'Historian',
    running: 'Running',
    idle: 'Idle',
    covered: 'Covered tokens',
    lastPublished: 'Last published',
    queue: 'Reclaim queue',
    queueTags: 'Queued tags',
    memoryTotal: 'Memory rows',
    memoryInjected: 'Injected memories',
    memoryTokens: 'Memory estimate',
    profileTokens: 'Profile estimate',
    verified: 'Verified',
    verifiedLast: 'Verified last',
    unverified: 'Unverified',
    maintenance: 'Maintenance & diagnostics',
    lastSweep: 'Last sweep',
    expired: 'Expired',
    updatedCount: 'Updated',
    archived: 'Archived',
    warnings: 'Warnings',
    recent: 'Recent operations',
    noWarnings: 'No warnings',
    noRecent: 'No operations yet',
    tokens: 'Token detail (this chat)',
    itemCol: 'Item',
    valueCol: 'Value',
    input: 'Uncached input',
    cacheRead: 'Cache hit',
    cacheWrite: 'Cache write',
    output: 'Output',
    totalTokens: 'Total tokens',
    calls: 'Model calls',
    hitRate: 'Cache hit rate',
    turnsTitle: 'Per-turn context',
    turnCol: 'Turn',
    turnContextCol: 'Context',
    turnCachedCol: 'Cache hit',
    turnMissCol: 'Uncached',
    turnCaption: 'Context is the last input call of each turn (latest 50). Uncached = uncached input + cache write.',
    outputComposition: 'Output composition (est.)',
    reported: 'reported',
    toolCall: 'Tool calls',
    toolCallCount: 'Tool call count',
    assistantText2: 'Assistant text',
    costTitle: 'Cost (est.)',
    totalCost: 'Estimated cost',
    costItem: 'Billing item',
    costCol: 'Cost',
    cacheSavings: 'Cache savings',
    peakCalls: 'Peak calls',
    offPeakCalls: 'Off-peak calls',
    priced: 'Priced',
    unpriced: 'Unpriced',
    modelCol: 'Model',
    models: 'Model breakdown',
    accountTitle: 'Cost by account (est.)',
    accountCol: 'Account',
    accountOfficial: 'Official account',
    accountRelay: 'Relay account',
    refresh: 'Refresh',
    copy: 'Copy stats',
    copied: 'Stats copied',
    noteTokens: 'Tokens are provider-reported; context parts, reasoning and tool calls are estimates (~4 chars/token).',
    noteCost: 'Cost uses DeepSeek published peak/off-peak rates; cache write is priced as uncached input, reasoning/tool costs are included in output. Relay accounts are estimated with the same rates; actual bills prevail.',
    unpricedNote: (n) => `${n} call(s) had no matching price and were left out of cost.`,
    warningUnpriced: (n) => `${n} model call(s) had no matching price`,
    warningHighContext: 'Context pressure is high; consider compacting older history',
    noPrice: 'no matching price',
    noSession: 'Open this from a chat’s Plugins tab to see that chat’s context, tokens and cost.',
    readError: 'Could not read the session. Tap Refresh to retry.',
    updated: (time) => `Updated ${time}`,
    callsUnit: 'calls',
    usedOf: (p) => `${p} used`,
    costCaption: (peak, off) => `${peak} peak / ${off} off-peak`,
    compression: 'Context compression',
    compactions: 'Compactions',
    releasedTokens: 'Tokens released',
    summaryTokens: 'Current summaries',
    lastCompact: 'Last compaction',
    noCompact: 'No compaction yet',
    compactRowTitle: 'History compaction',
    compactRowDetail: (time, saved, items) => `${time} · ${saved} tok released · ${items} items`,
    modeHint: 'Compaction mode: /ctx-wrapup uses the ported context summarizer; Official mode runs DSH built-in /compact. /ctx-wrapup is the default. The button runs the selected mode and rewrites the request prefix, so cache hits may drop.',
    modeWrapup: '/ctx-wrapup (default)',
    modeOfficial: 'Official (/compact)',
    modeSwitchedWrapup: 'Switched to /ctx-wrapup',
    modeSwitchedOfficial: 'Switched to Official mode',
    confirmCompact: 'Compact context',
    cancel: 'Cancel',
    compactStarted: 'Compacting context…',
    officialStarted: 'Running official compaction…',
    wrapupStarted: 'Running /ctx-wrapup…',
    compactCancelled: 'Cancelled',
    compactError: 'Compaction is unavailable right now; retry later',
  },
}

export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh
}

const fmtShare = (value) => (Number.isFinite(value) ? percentText(value) : '—')
const clip = (value, max) => {
  const chars = [...String(value ?? '')]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}
const numberFormat = (locale) => new Intl.NumberFormat(
  typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN',
)
function fullNumber(n, locale) {
  return numberFormat(locale).format(Math.round(Number.isFinite(n) ? n : 0))
}

function labelWithCount(base, count) {
  return count > 0 ? `${base}×${count}` : base
}

export function clockText(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function compactClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function dateTimeText(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? `${p(d.getHours())}:${p(d.getMinutes())}`
    : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const EMPTY_MAGIC = () => ({
  tokens: '—',
  pending: '—',
  conversation: '—',
  toolCalls: '—',
  compartments: '—',
  memories: '—',
  profile: '—',
  other: '—',
  historianRunning: '—',
  compartmentsCount: '—',
  coveredTokens: '—',
  lastPublished: '—',
  queue: '—',
  queueTags: '—',
  memoryTotal: '—',
  memoryInjected: '—',
  memoryTokens: '—',
  profileTokens: '—',
  verifiedCount: '—',
  unverifiedCount: '—',
  lastSweep: '—',
  expired: '—',
  verifiedLast: '—',
  updatedCount: '—',
  archived: '—',
  warnings: [],
  recent: [],
})

/** 把分析结果转成视图绑定的扁平字符串/行模型。 */
export function buildPanelData(result, locale, updatedAt = Date.now(), compactMode = 'wrapup') {
  const w = words(locale)
  const unavailable = {
    ok: false,
    context: {
      usedText: '—',
      usedPair: '—',
      caption: '—',
      percent: '—',
      percentLabel: '—',
      value: 0,
      max: 1,
      windowText: '—',
      tone: 'info',
    },
    share: [0, 0, 0],
    magic: EMPTY_MAGIC(),
    messageParts: { conversation: '—', reasoning: '—', toolCalls: '—', toolResults: '—', summaries: '—', other: '—' },
    contextRows: [['—', '—', '—']],
    turnRows: [['—', '—', '—', '—']],
    tokenRows: [['—', '—']],
    outputRows: [['—', '—']],
    cost: { totalText: '—', caption: '—', rows: [['—', '—', '—']], summaryRows: [['—', '—']], modelRows: [['—', '—', '—']], accountRows: [['—', '—', '—'], ['—', '—', '—']] },
    compact: { count: '—', released: '—', current: '—', last: '—', rows: [{ title: w.noCompact }], mode: compactMode === 'official' ? 'official' : 'wrapup' },
    noteTokens: w.noteTokens,
    noteCost: w.noteCost,
    noteExtra: '',
    updated: '',
    noteAll: [w.noteTokens, w.noteCost].join('\n'),
  }

  if (!result || !result.context || !result.tokens || !result.cost) return unavailable

  const { context, tokens, cost, models, compaction } = result
  const used = context.pressureTokens > 0 ? context.pressureTokens : context.nextTokens
  const ratio = context.contextWindow > 0 ? used / context.contextWindow : NaN
  const tone = !Number.isFinite(ratio) ? 'info' : ratio >= 0.9 ? 'bad' : ratio >= 0.75 ? 'warn' : 'good'
  const percent = Number.isFinite(ratio) ? percentText(ratio) : '—'
  const windowText = context.contextWindow > 0
    ? `${w.window} ${compact(context.contextWindow)}`
    : w.windowUnknown
  const caption = context.pressureTokens > 0
    ? `${w.next} ${compact(context.nextTokens)}`
    : w.estimate
  const usedPair = context.contextWindow > 0
    ? `${compact(used)} / ${compact(context.contextWindow)}`
    : compact(used)
  const tokensFull = context.contextWindow > 0
    ? `${fullNumber(used, locale)} / ${fullNumber(context.contextWindow, locale)}`
    : fullNumber(used, locale)

  const contextParts = [
    ['system', w.system],
    ['tools', w.tools],
    ['developer', w.developer],
    ['user', w.user],
    ['assistantText', w.assistantText],
    ['assistantReasoning', w.assistantReasoning],
    ['assistantTools', w.assistantTools],
    ['assistantOther', w.assistantOther],
    ['toolResult', w.toolResult],
    ['historySummary', w.historySummary],
    ['other', w.other],
  ]
  const contextRows = []
  for (const [key, label] of contextParts) {
    const value = context.parts[key] ?? 0
    if (value <= 0) continue
    const countKey = key === 'assistantReasoning' || key === 'assistantTools' || key === 'assistantOther'
      ? 'assistant'
      : key
    const count = context.counts[countKey] ?? 0
    contextRows.push([
      labelWithCount(label, count),
      compact(value),
      fmtShare(context.nextTokens > 0 ? value / context.nextTokens : NaN),
    ])
  }
  if (contextRows.length === 0) contextRows.push(['—', '—', '—'])

  const systemTokens = context.parts.system ?? 0
  const toolsTokens = context.parts.tools ?? 0
  const messageTokens = Math.max(0, context.nextTokens - systemTokens - toolsTokens)
  const conversationAll = (context.parts.user ?? 0) + (context.parts.assistantText ?? 0) + (context.parts.assistantReasoning ?? 0)
  const toolAll = (context.parts.assistantTools ?? 0) + (context.parts.toolResult ?? 0)
  const compartmentsTokens = context.parts.historySummary ?? 0
  const messageOther = (context.parts.developer ?? 0) + (context.parts.assistantOther ?? 0) + (context.parts.other ?? 0)

  const t = tokens.totals
  const hit = t.input + t.cacheRead + t.cacheWrite
  const tokenRows = [
    [w.input, compact(t.input)],
    [w.cacheRead, compact(t.cacheRead)],
    [w.cacheWrite, compact(t.cacheWrite)],
    [w.output, compact(t.output)],
    [w.totalTokens, compact(tokens.total)],
    [w.calls, compact(t.calls)],
    [w.hitRate, hit > 0 ? percentText(t.cacheRead / hit) : '—'],
  ]

  const reasoningLabel = `${w.reasoning}（${tokens.reasoning.approx ? w.estimate : w.reported}）`
  const outputRows = [
    [reasoningLabel, compact(tokens.reasoning.value)],
    [`${w.toolCall}（${w.estimate}）`, compact(tokens.toolCallTokens)],
    [`${w.assistantText2}（${w.estimate}）`, compact(tokens.assistantTextTokens)],
    [w.toolCallCount, `${compact(tokens.toolCallCount)} ${w.callsUnit}`],
  ]

  const priced = cost.pricedCalls > 0
  const costRows = [
    [w.input, compact(t.input), priced ? formatMoney(cost.input) : '—'],
    [w.cacheRead, compact(t.cacheRead), priced ? formatMoney(cost.cacheRead) : '—'],
    [w.cacheWrite, compact(t.cacheWrite), priced ? formatMoney(cost.cacheWrite) : '—'],
    [w.output, compact(t.output), priced ? formatMoney(cost.output) : '—'],
  ]
  const costSummaryRows = [
    [w.cacheSavings, priced ? formatMoney(cost.savings) : '—'],
    [w.hitRate, hit > 0 ? percentText(t.cacheRead / hit) : '—'],
    [w.peakCalls, `${compact(cost.peakCalls)} ${w.callsUnit}`],
    [w.offPeakCalls, `${compact(cost.offPeakCalls)} ${w.callsUnit}`],
    [`${w.priced} / ${w.unpriced}`, `${compact(cost.pricedCalls)} / ${compact(cost.unpricedCalls)}`],
  ]
  const modelRows = models.length > 0
    ? models.map((m) => [clip(m.model || '—', 28), compact(m.tokens), m.priced ? formatMoney(m.cost) : '—'])
    : [['—', '—', '—']]
  const accounts = cost.accounts ?? {}
  const accountRow = (label, a) => {
    const calls = a.calls ?? 0
    if (calls === 0) return [label, '—', '—']
    return [label, compact(a.tokens ?? 0), (a.pricedCalls ?? 0) > 0 ? formatMoney(a.cost ?? 0) : w.noPrice]
  }
  const accountRows = [
    accountRow(w.accountOfficial, accounts.official ?? {}),
    accountRow(w.accountRelay, accounts.relay ?? {}),
  ]
  const captionCost = priced
    ? w.costCaption(cost.peakCalls, cost.offPeakCalls)
    : w.noPrice
  const extraParts = []
  if (cost.unpricedCalls > 0) extraParts.push(w.unpricedNote(cost.unpricedCalls))

  const cp = compaction ?? { count: 0, released: 0, last: null, recent: [], running: false }
  const compactRows = cp.recent.length > 0
    ? cp.recent.map((item) => ({
      title: w.compactRowTitle,
      subtitle: w.compactRowDetail(compactClock(item.time), compact(item.saved), compact(item.items)),
      ...(item.model ? { trailing: clip(item.model, 16) } : {}),
    }))
    : [{ title: w.noCompact }]
  const lastCompact = cp.last
    ? `${compactClock(cp.last.time)} · ${compact(cp.last.saved)} tok`
    : w.noCompact

  const warnings = []
  if (cost.unpricedCalls > 0) warnings.push({ title: w.warningUnpriced(cost.unpricedCalls), tone: 'warn' })
  if (Number.isFinite(ratio) && ratio >= 0.75) warnings.push({ title: w.warningHighContext, tone: ratio >= 0.9 ? 'bad' : 'warn' })
  if (warnings.length === 0) warnings.push({ title: w.noWarnings })

  const recentRows = cp.recent.length > 0
    ? cp.recent.map((item) => ({
      title: w.compactRowTitle,
      subtitle: w.compactRowDetail(compactClock(item.time), compact(item.saved), compact(item.items)),
      ...(item.model ? { trailing: clip(item.model, 16) } : {}),
    }))
    : [{ title: w.noRecent }]

  return {
    ok: true,
    context: {
      usedText: compact(used),
      usedPair,
      caption,
      percent,
      percentLabel: Number.isFinite(ratio) ? w.usedOf(percent) : '—',
      value: Number.isFinite(used) ? used : 0,
      max: context.contextWindow > 0 ? context.contextWindow : Math.max(1, Number.isFinite(used) ? used : 1),
      windowText,
      tone,
    },
    share: [systemTokens, toolsTokens, messageTokens],
    magic: {
      tokens: tokensFull,
      pending: '—',
      conversation: fullNumber(conversationAll, locale),
      toolCalls: fullNumber(toolAll, locale),
      compartments: fullNumber(compartmentsTokens, locale),
      memories: '—',
      profile: '—',
      other: fullNumber(messageOther, locale),
      historianRunning: cp.running ? w.running : w.idle,
      compartmentsCount: fullNumber(cp.count, locale),
      coveredTokens: fullNumber(cp.released, locale),
      lastPublished: cp.last ? dateTimeText(cp.last.time) : '—',
      queue: '—',
      queueTags: '—',
      memoryTotal: '—',
      memoryInjected: '—',
      memoryTokens: '—',
      profileTokens: '—',
      verifiedCount: '—',
      unverifiedCount: '—',
      lastSweep: dateTimeText(updatedAt),
      expired: '—',
      verifiedLast: '—',
      updatedCount: '—',
      archived: '—',
      warnings,
      recent: recentRows,
    },
    messageParts: {
      conversation: compact(conversationAll),
      reasoning: compact(context.parts.assistantReasoning ?? 0),
      toolCalls: compact(context.parts.assistantTools ?? 0),
      toolResults: compact(context.parts.toolResult ?? 0),
      summaries: compact(compartmentsTokens),
      other: compact(messageOther),
    },
    contextRows,
    turnRows: [['—', '—', '—', '—']],
    tokenRows,
    outputRows,
    cost: {
      totalText: priced ? formatMoney(cost.total) : '—',
      caption: captionCost,
      rows: costRows,
      summaryRows: costSummaryRows,
      modelRows,
      accountRows,
    },
    compact: {
      count: compact(cp.count),
      released: compact(cp.released),
      current: compact(compartmentsTokens),
      last: lastCompact,
      rows: compactRows,
      mode: compactMode === 'official' ? 'official' : 'wrapup',
    },
    noteTokens: w.noteTokens,
    noteCost: w.noteCost,
    noteExtra: extraParts.join(' '),
    updated: w.updated(clockText(updatedAt)),
    noteAll: [
      w.noteTokens,
      w.noteCost,
      extraParts.join(' '),
      w.updated(clockText(updatedAt)),
    ].filter(Boolean).join('\n'),
  }
}

/** 单行状态条，保持在 dsh-go 的 24 字符限制内。 */
export function buildStripText(result, locale = 'zh') {
  const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
  if (!result || !result.context || !result.tokens || !result.cost) return en ? 'ctx— · tok—' : '上下文—·用量—'
  const used = result.context.pressureTokens > 0 ? result.context.pressureTokens : result.context.nextTokens
  const pct = result.context.contextWindow > 0 ? percentText(used / result.context.contextWindow) : '—'
  const t = compact(totalTokensOf(result.tokens.totals))
  const price = result.cost.pricedCalls > 0 ? formatMoney(result.cost.total) : '¥—'
  const candidates = en
    ? [
        `ctx ${pct} · tok ${t} · ${price}`,
        `ctx ${pct} · ${price}`,
        `C${pct}·T${t}·${price}`,
      ]
    : [
        `上下文${pct}·用量${t}·${price}`,
        `上下文${pct}·${price}`,
        `上${pct}·用${t}·${price}`,
      ]
  for (const candidate of candidates) {
    if ([...candidate].length <= 24) return candidate
  }
  return [...candidates[candidates.length - 1]].slice(0, 24).join('')
}

/** 面板视图：上下文宿主的原生上下文布局，加上本插件的详细分区。 */
export function panelView(caps, share) {
  const w = words(caps?.locale)
  const shareValues = Array.isArray(share) && share.length === 3 && share.every((n) => Number.isFinite(n))
    ? share
    : [0, 0, 0]
  const kv = (items) => ({ type: 'keyValue', items })
  const section = (text) => ({ type: 'text', text: `**${text}**` })
  const detail = {
    type: 'stack',
    style: { gap: 'S' },
    children: [
      section(w.tokens),
      {
        type: 'table',
        columns: [w.itemCol, { label: w.valueCol, align: 'end' }],
        rows: { $: 'data.tokenRows' },
      },
      section(w.outputComposition),
      {
        type: 'table',
        columns: [w.itemCol, { label: w.valueCol, align: 'end' }],
        rows: { $: 'data.outputRows' },
      },
      section(w.costTitle),
      { type: 'metric', label: w.totalCost, value: { $: 'data.cost.totalText' }, caption: { $: 'data.cost.caption' }, tone: 'warn' },
      {
        type: 'table',
        columns: [w.costItem, w.tokenCol, { label: w.costCol, align: 'end' }],
        rows: { $: 'data.cost.rows' },
      },
      {
        type: 'table',
        columns: [w.itemCol, { label: w.valueCol, align: 'end' }],
        rows: { $: 'data.cost.summaryRows' },
      },
      section(w.accountTitle),
      {
        type: 'table',
        columns: [w.accountCol, w.tokenCol, { label: w.costCol, align: 'end' }],
        rows: { $: 'data.cost.accountRows' },
      },
      section(w.models),
      {
        type: 'table',
        columns: [w.modelCol, w.tokenCol, { label: w.costCol, align: 'end' }],
        rows: { $: 'data.cost.modelRows' },
      },
      {
        type: 'actions',
        items: [
          { label: w.copy, action: 'copy', icon: 'copy' },
          { label: w.refresh, action: 'refresh', icon: 'refresh' },
        ],
      },
      { type: 'text', text: { $: 'data.noteAll' }, tone: 'muted', style: { size: 'caption' } },
    ],
  }
  return {
    type: 'stack',
    style: { gap: 'S' },
    children: [
      { type: 'text', text: w.scopeSession, tone: 'muted' },
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.pressure, value: { $: 'data.context.percent' }, tone: { $: 'data.context.tone' } },
          { type: 'metric', label: w.tokensMetric, value: { $: 'data.magic.tokens' } },
          { type: 'metric', label: w.pending, value: { $: 'data.magic.pending' } },
        ],
      },
      section(w.composition),
      {
        type: 'chart',
        kind: 'donut',
        unit: 'tok',
        categories: [w.systemShort, w.toolsShort, w.messagesShort],
        series: [{ values: shareValues }],
      },
      kv([
        [w.conversation, { $: 'data.magic.conversation' }],
        [w.toolCalls, { $: 'data.magic.toolCalls' }],
        [w.compartments, { $: 'data.magic.compartments' }],
        [w.memories, { $: 'data.magic.memories' }],
        [w.profile, { $: 'data.magic.profile' }],
        [w.otherShort, { $: 'data.magic.other' }],
      ]),
      section(w.turnsTitle),
      {
        type: 'table',
        columns: [
          w.turnCol,
          { label: w.turnContextCol, align: 'end' },
          { label: w.turnCachedCol, align: 'end' },
          { label: w.turnMissCol, align: 'end' },
        ],
        rows: { $: 'data.turnRows' },
      },
      section(w.historyMemory),
      kv([
        [w.historianRunning, { $: 'data.magic.historianRunning' }],
        [w.compartments, { $: 'data.magic.compartmentsCount' }],
        [w.covered, { $: 'data.magic.coveredTokens' }],
        [w.lastPublished, { $: 'data.magic.lastPublished' }],
        [w.queue, { $: 'data.magic.queue' }],
        [w.queueTags, { $: 'data.magic.queueTags' }],
        [w.memoryTotal, { $: 'data.magic.memoryTotal' }],
        [w.memoryInjected, { $: 'data.magic.memoryInjected' }],
        [w.memoryTokens, { $: 'data.magic.memoryTokens' }],
        [w.profileTokens, { $: 'data.magic.profileTokens' }],
        [w.verified, { $: 'data.magic.verifiedCount' }],
        [w.unverified, { $: 'data.magic.unverifiedCount' }],
      ]),
      {
        type: 'options',
        id: 'compact-mode',
        options: [
          { label: w.modeWrapup, value: 'wrapup' },
          { label: w.modeOfficial, value: 'official' },
        ],
        selected: { $: 'data.compact.mode' },
      },
      { type: 'text', text: w.modeHint, tone: 'muted', style: { size: 'caption' } },
      { type: 'confirm', id: 'compact', confirmLabel: w.confirmCompact, cancelLabel: w.cancel },
      section(w.maintenance),
      kv([
        [w.lastSweep, { $: 'data.magic.lastSweep' }],
        [w.expired, { $: 'data.magic.expired' }],
        [w.verifiedLast, { $: 'data.magic.verifiedLast' }],
        [w.updatedCount, { $: 'data.magic.updatedCount' }],
        [w.archived, { $: 'data.magic.archived' }],
      ]),
      section(w.warnings),
      { type: 'list', items: { $: 'data.magic.warnings' } },
      section(w.recent),
      { type: 'list', items: { $: 'data.magic.recent' } },
      section(w.partDetail),
      {
        type: 'table',
        columns: [w.partCol, w.tokenCol, { label: w.shareCol, align: 'end' }],
        rows: { $: 'data.contextRows' },
      },
      detail,
    ],
  }
}
