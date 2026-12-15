// 对单个 DSH 会话的纯分析：当前上下文组成、精确的
// 来自 assistant 用量的计费 token 桶、推理/工具调用估算，
// 以及按 DeepSeek 公布的峰谷价格计算的成本估算。
// 无 I/O、无网络、无 DOM。

const CHARS_PER_TOKEN = 4
const BLOCK_OVERHEAD = 4
const ROLE_OVERHEAD = 4
const MINUTE = 60_000
const CST_OFFSET = 8 * 60 * MINUTE
const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]

const HOLIDAYS = (() => {
  const set = new Set()
  const addRange = (year, month, from, to) => {
    for (let day = from; day <= to; day += 1) {
      set.add(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    }
  }
  addRange(2026, 1, 1, 3)
  addRange(2026, 2, 15, 23)
  addRange(2026, 4, 4, 6)
  addRange(2026, 5, 1, 5)
  addRange(2026, 6, 19, 21)
  addRange(2026, 9, 25, 27)
  addRange(2026, 10, 1, 7)
  addRange(2027, 1, 1, 3)
  addRange(2027, 2, 5, 13)
  addRange(2027, 4, 3, 5)
  addRange(2027, 5, 1, 5)
  addRange(2027, 6, 9, 9)
  addRange(2027, 9, 15, 15)
  addRange(2027, 10, 1, 7)
  return set
})()

const safeCount = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
const has = (value) => typeof value === 'number' && Number.isFinite(value)

export const EMPTY_TOTALS = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 })

export const totalTokensOf = (t) => t.input + t.cacheRead + t.cacheWrite + t.output

/** 980 · 8.82k · 186k · 1.25M · 3.59B */
export function compact(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1000) return String(Math.round(n))
  const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']]
  for (const [base, suffix] of units) {
    if (n < base) continue
    const v = n / base
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2
    const rounded = Number(v.toFixed(digits))
    if (rounded >= 1000 && base !== 1e12) return compact(rounded * base)
    return `${rounded}${suffix}`
  }
  return String(Math.round(n))
}

export function percentText(ratio) {
  if (!Number.isFinite(ratio)) return '—'
  const whole = Math.round(ratio * 100)
  if (whole >= 100 && ratio < 0.9995) return `${(ratio * 100).toFixed(1)}%`
  if (whole >= 100 && ratio < 1) return '>99.9%'
  if (whole <= 0 && ratio > 0) return ratio < 0.001 ? '<0.1%' : `${(ratio * 100).toFixed(1)}%`
  return `${whole}%`
}

export function formatMoney(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value === 0) return '¥0'
  if (value >= 10000) return `¥${(value / 10000).toFixed(value >= 100000 ? 0 : 1)}万`
  if (value >= 1) return `¥${value.toFixed(2)}`
  if (value >= 0.0001) return `¥${value.toFixed(4)}`
  return '<¥0.0001'
}

/** DeepSeek 官方人民币每百万 token 价格，低谷 / 高峰。 */
const PRICE_TABLES = {
  flash: { off: [1, 0.02, 4], peak: [2, 0.04, 8], label: 'DeepSeek Flash' },
  pro: { off: [4.5, 0.15, 13.5], peak: [9, 0.3, 27], label: 'DeepSeek Pro' },
}

function priceForModel(model) {
  const m = String(model ?? '').toLowerCase()
  if (m.includes('deepseek-flash')) return PRICE_TABLES.flash
  if (m.includes('deepseek-pro')) return PRICE_TABLES.pro
  return null
}

/** 官方账号与中转站账号分类：仅官方 DeepSeek 路由计入官方账号。 */
function accountKindOf(provider) {
  const p = String(provider ?? '').toLowerCase()
  if (p === 'deepseek' || p.includes('deepseek-account') || p.includes('deepseek-official')
    || p.includes('official') || p.includes('api-key') || p.includes('apikey')) return 'official'
  return 'relay'
}

const emptyAccountCost = () => ({
  tokens: 0, calls: 0, pricedCalls: 0, unpricedCalls: 0,
  cost: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, savings: 0,
})

function cstParts(ms) {
  const date = new Date(ms + CST_OFFSET)
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return {
    key: `${date.getUTCFullYear()}-${month}-${day}`,
    weekday: date.getUTCDay(),
    minute: date.getUTCHours() * 60 + date.getUTCMinutes(),
  }
}

export function isPeakAt(ms) {
  if (!Number.isFinite(ms)) return false
  const part = cstParts(ms)
  if (part.weekday === 0 || part.weekday === 6) return false
  if (HOLIDAYS.has(part.key)) return false
  return PEAK_WINDOWS.some(([from, to]) => part.minute >= from && part.minute < to)
}

// ── token 估算（与 DSH 的固定启发式相同的几何结构） ──────────────

function estimateBlock(block) {
  if (!block || typeof block !== 'object') return BLOCK_OVERHEAD
  if (block.type === 'text' || block.type === 'reasoning') {
    return Math.ceil(String(block.text ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
  }
  if (block.type === 'tool-call') {
    return Math.ceil(String(block.name ?? '').length / CHARS_PER_TOKEN)
      + Math.ceil(String(block.arguments ?? '').length / CHARS_PER_TOKEN)
      + BLOCK_OVERHEAD
  }
  if (block.type === 'image') {
    const { offloaded: _offloaded, ...reference } = block
    return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(reference).length / CHARS_PER_TOKEN)
  }
  return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)
}

function estimateSystemMessage(message) {
  let characters = 0
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    const text = block?.type === 'text' ? String(block.text ?? '').trim() : JSON.stringify(block)
    if (!text) continue
    if (characters > 0) characters += 2
    characters += text.length
  }
  return characters === 0 ? 0 : Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD
}

function estimateMessage(message) {
  if (!message || typeof message !== 'object') return 0
  if (message.role === 'system') return estimateSystemMessage(message)
  let tokens = 0
  for (const block of Array.isArray(message.content) ? message.content : []) tokens += estimateBlock(block)
  return tokens + ROLE_OVERHEAD
}

function estimateTools(header) {
  const tools = header?.tools
  if (!Array.isArray(tools) || tools.length === 0) return { tokens: 0, count: 0 }
  return { tokens: Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD, count: tools.length }
}

/** 将一条 assistant 消息拆成输出部分；总和等于 estimateMessage()。 */
function assistantParts(message) {
  let reasoning = 0
  let text = 0
  let tool = 0
  let other = 0
  let toolCount = 0
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'reasoning') reasoning += estimateBlock(block)
    else if (block?.type === 'text') text += estimateBlock(block)
    else if (block?.type === 'tool-call') {
      tool += estimateBlock(block)
      toolCount += 1
    } else other += estimateBlock(block)
  }
  let overhead = ROLE_OVERHEAD
  if (text > 0) text += overhead
  else if (tool > 0) tool += overhead
  else if (reasoning > 0) reasoning += overhead
  else other += overhead
  return { reasoning, text, tool, other, toolCount, total: reasoning + text + tool + other }
}

// ── 计费结算 ───────────────────────────────────────────────────

function lastUsageSample(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i]?.chunk
    if (chunk?.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object') return chunk.usage
  }
  return undefined
}

function settlementOf(event) {
  const type = event?.type
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return undefined
  const data = event.data ?? {}
  const sample = type === 'assistant/message' ? data.usage : lastUsageSample(data.stream)
  if (sample === null || typeof sample !== 'object' || sample === undefined) return undefined
  const source = data.message?.source
  const turn = Number.isInteger(data.turn) && data.turn >= 0 ? data.turn : undefined
  const step = Number.isInteger(data.step) && data.step >= 0 ? data.step : undefined
  return {
    seq: Number.isInteger(event.seq) ? event.seq : -1,
    time: has(event.time) ? event.time : 0,
    turn,
    step,
    model: typeof source?.model === 'string' ? source.model : '',
    provider: typeof source?.provider === 'string' ? source.provider : '',
    totals: {
      input: safeCount(sample.inputTokens),
      cacheRead: safeCount(sample.cacheReadTokens),
      cacheWrite: safeCount(sample.cacheWriteTokens),
      output: safeCount(sample.outputTokens),
      calls: 1,
    },
    reasoning: has(sample.reasoningTokens) ? sample.reasoningTokens : null,
    cacheCounters: has(sample.cacheReadTokens) || has(sample.cacheWriteTokens),
  }
}

function foldSettlements(events, cut) {
  const counted = []
  let currentModel = ''
  let currentProvider = ''
  let last = null
  for (let i = cut; i < events.length; i += 1) {
    const event = events[i]
    if (event?.type === 'request/header') {
      const cfg = event.data?.header?.config
      if (cfg?.model) currentModel = String(cfg.model)
      if (cfg?.provider) currentProvider = String(cfg.provider)
      continue
    }
    if (event?.type === 'request/context') {
      if (event.data?.model) currentModel = String(event.data.model)
      if (event.data?.provider) currentProvider = String(event.data.provider)
      continue
    }
    if (event?.type === 'llm/retry-started') {
      if (last !== null && last.step !== undefined
        && last.turn === event.data?.turn && last.step === event.data?.step) last = null
      continue
    }
    const settlement = settlementOf(event)
    if (settlement === undefined) continue
    const entry = {
      ...settlement,
      model: settlement.model || currentModel,
      provider: settlement.provider || currentProvider,
      counted: false,
    }
    const sameSlot = last !== null && entry.step !== undefined
      && last.turn === entry.turn && last.step === entry.step
    if (sameSlot && last.counted === true) {
      const index = counted.indexOf(last)
      if (index >= 0) counted.splice(index, 1)
    }
    if (totalTokensOf(entry.totals) > 0) {
      entry.counted = true
      counted.push(entry)
    }
    last = entry
  }
  return counted
}

function addTotals(target, source) {
  target.input += source.input
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
  target.output += source.output
  target.calls += source.calls
}

// ── 主分析 ────────────────────────────────────────────────────────

/**
 * @param {object} input
 * @param {Array} input.events 完整的逻辑会话日志
 * @param {Array} input.surfaceEvents 当前模型可见的表面事件
 * @param {number} input.inheritedCut 用于计费的首个自有事件索引
 * @param {object|undefined} input.header 最新请求头（含 tools）
 * @param {number} input.contextWindow 最新路由上下文窗口，未知时为 0
*/
export function analyzeSession({ events, surfaceEvents, inheritedCut = 0, header, contextWindow = 0 }) {
  const parts = {
    system: 0,
    tools: 0,
    developer: 0,
    user: 0,
    assistantText: 0,
    assistantReasoning: 0,
    assistantTools: 0,
    assistantOther: 0,
    toolResult: 0,
    historySummary: 0,
    other: 0,
  }
  const counts = { system: 0, tools: 0, developer: 0, user: 0, assistant: 0, toolResult: 0, historySummary: 0, other: 0 }

  for (const event of Array.isArray(surfaceEvents) ? surfaceEvents : []) {
    if (!event || event.type === 'request/header' || event.type === 'request/context') continue
    const message = event.type === 'user/message' ? event.data : (event.data?.message ?? null)
    if (!message || typeof message !== 'object') continue
    const role = message.role ?? (event.type === 'system/message' ? 'system' : '')
    if (event.type === 'system/message' || role === 'system') {
      parts.system += estimateSystemMessage(message)
      counts.system += 1
    } else if (message.source?.kind === 'compact-checkpoint') {
      parts.historySummary += estimateMessage(message)
      counts.historySummary += 1
    } else if (event.type === 'developer/message' || role === 'developer') {
      parts.developer += estimateMessage(message)
      counts.developer += 1
    } else if (role === 'user') {
      parts.user += estimateMessage(message)
      counts.user += 1
    } else if (role === 'assistant') {
      const split = assistantParts(message)
      parts.assistantText += split.text
      parts.assistantReasoning += split.reasoning
      parts.assistantTools += split.tool
      parts.assistantOther += split.other
      counts.assistant += 1
    } else if (role === 'tool') {
      parts.toolResult += estimateMessage(message)
      counts.toolResult += 1
    } else {
      parts.other += estimateMessage(message)
      counts.other += 1
    }
  }

  const tools = estimateTools(header)
  parts.tools = tools.tokens
  counts.tools = tools.count
  const nextTokens = Object.values(parts).reduce((sum, value) => sum + value, 0)

  // 计费：仅自有事件；同一 turn+step 中较晚的结算会替换
  // 较早的那个，而 llm/retry-started 会开启新槽位。
  const settlements = foldSettlements(Array.isArray(events) ? events : [], Math.max(0, inheritedCut))
  const totals = EMPTY_TOTALS()
  const cost = {
    total: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    savings: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
    peakCalls: 0,
    offPeakCalls: 0,
    accounts: { official: emptyAccountCost(), relay: emptyAccountCost() },
  }
  const models = new Map()
  let reasoningReported = 0
  let reasoningCoverage = 0
  let toolCallEstimate = 0
  let toolCallCount = 0
  let assistantTextEstimate = 0
  let ownReasoningEstimate = 0

  for (const entry of settlements) {
    addTotals(totals, entry.totals)
    if (entry.reasoning !== null) {
      reasoningCoverage += 1
      reasoningReported += Math.max(0, entry.reasoning)
    }
    const peak = isPeakAt(entry.time)
    if (peak) cost.peakCalls += 1
    else cost.offPeakCalls += 1
    const modelKey = entry.model || '未知模型'
    const model = models.get(modelKey) ?? { model: modelKey, tokens: 0, cost: 0, calls: 0, priced: false }
    model.tokens += totalTokensOf(entry.totals)
    model.calls += 1
    const account = cost.accounts[accountKindOf(entry.provider)]
    account.tokens += totalTokensOf(entry.totals)
    account.calls += 1
    const table = priceForModel(entry.model)
    if (table !== null) {
      const [inputRate, cacheRate, outputRate] = peak ? table.peak : table.off
      const inputCost = entry.totals.input / 1e6 * inputRate
      const cacheCost = entry.totals.cacheRead / 1e6 * cacheRate
      const writeCost = entry.totals.cacheWrite / 1e6 * inputRate
      const outputCost = entry.totals.output / 1e6 * outputRate
      const savings = entry.totals.cacheRead / 1e6 * (inputRate - cacheRate)
      cost.input += inputCost
      cost.cacheRead += cacheCost
      cost.cacheWrite += writeCost
      cost.output += outputCost
      cost.savings += savings
      cost.total += inputCost + cacheCost + writeCost + outputCost
      cost.pricedCalls += 1
      account.input += inputCost
      account.cacheRead += cacheCost
      account.cacheWrite += writeCost
      account.output += outputCost
      account.savings += savings
      account.cost += inputCost + cacheCost + writeCost + outputCost
      account.pricedCalls += 1
      model.cost += inputCost + cacheCost + writeCost + outputCost
      model.priced = true
    } else {
      cost.unpricedCalls += 1
      account.unpricedCalls += 1
    }
    models.set(modelKey, model)
  }

  // 输出部分估算来自持久的 assistant 消息（不含重试）。
  for (let i = Math.max(0, inheritedCut); i < events.length; i += 1) {
    const event = events[i]
    if (event?.type !== 'assistant/message') continue
    const message = event.data?.message
    if (!message || message.role !== 'assistant') continue
    const split = assistantParts(message)
    ownReasoningEstimate += split.reasoning
    toolCallEstimate += split.tool
    assistantTextEstimate += split.text
    toolCallCount += split.toolCount
  }

  const finalPrompt = (() => {
    for (let i = settlements.length - 1; i >= 0; i -= 1) {
      const t = settlements[i].totals
      const prompt = t.input + t.cacheRead + t.cacheWrite
      if (prompt > 0) return prompt
    }
    return 0
  })()

  const reasoningExact = totals.calls > 0 && reasoningCoverage >= totals.calls && reasoningReported > 0
  const reasoningValue = reasoningExact ? reasoningReported : ownReasoningEstimate
  const reasoningApprox = !reasoningExact

  const compaction = { count: 0, released: 0, last: null, recent: [], running: false }
  let openCompaction = null
  for (let i = Math.max(0, inheritedCut); i < events.length; i += 1) {
    const event = events[i]
    if (event?.type === 'compaction/start') {
      openCompaction = event.data?.compactionId ?? String(event.seq ?? 'open')
      continue
    }
    if (event?.type === 'compaction/end') {
      if (openCompaction !== null && (event.data?.compactionId ?? null) === openCompaction) openCompaction = null
      else if (event.data?.compactionId === undefined) openCompaction = null
      continue
    }
    if (event?.type !== 'compaction/summary') continue
    const data = event.data ?? {}
    const item = {
      time: has(event.time) ? event.time : 0,
      saved: safeCount(data.shadowedTokenCount),
      items: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : 0,
      model: typeof data.model === 'string' ? data.model : '',
    }
    compaction.count += 1
    compaction.released += item.saved
    compaction.last = item
    compaction.recent.push(item)
  }
  compaction.recent = compaction.recent.slice(-8).reverse()
  compaction.running = openCompaction !== null

  return {
    context: {
      parts,
      counts,
      nextTokens,
      pressureTokens: finalPrompt,
      contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0,
      reasoningEstimated: parts.assistantReasoning,
    },
    tokens: {
      totals,
      total: totalTokensOf(totals),
      reasoning: {
        value: reasoningValue,
        approx: reasoningApprox,
        reported: reasoningReported,
        coverage: reasoningCoverage,
      },
      toolCallTokens: toolCallEstimate,
      toolCallCount,
      assistantTextTokens: assistantTextEstimate,
    },
    cost,
    models: [...models.values()].sort((a, b) => b.tokens - a.tokens),
    compaction,
  }
}
