// 来自 DSH 会话记录的 token 计数。纯函数：无 I/O，无时钟。
//
// 一次模型调用是 `assistant/message` 事件，其 `data.usage` 是 TokenUsage
//（@deepseek-ai/dsh-llm）。计数互不重叠：`inputTokens` 是未缓存输入，
// 缓存命中是 `cacheReadTokens`，`reasoningTokens` 包含在 `outputTokens` 中。
//
// @typedef {{ input: number, cached: number, cacheWrite: number, output: number, reasoning: number, calls: number }} Totals

/** @returns {Totals} */
export const emptyTotals = () => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 0 })

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/**
 * 一条已记录助手消息所增加的用量；若不增加则为 undefined。
 * @deprecated 账本记账使用 settlementOf()（消息*以及*重试
 * 尝试）。保留为小型公共辅助函数，供只需消息的调用者使用。
 * @param {any} event 已解析的会话日志事件
 * @returns {{ totals: Totals, model: string, provider: string } | undefined}
 */
export function usageOf(event) {
  if (event?.type !== 'assistant/message') return undefined
  const u = event.data?.usage
  if (typeof u !== 'object' || u === null) return undefined
  const totals = {
    input: count(u.inputTokens),
    cached: count(u.cacheReadTokens),
    cacheWrite: count(u.cacheWriteTokens),
    output: count(u.outputTokens),
    reasoning: count(u.reasoningTokens),
    calls: 1,
  }
  if (totals.input + totals.cached + totals.cacheWrite + totals.output === 0) return undefined
  const source = event.data?.message?.source
  return {
    totals,
    model: typeof source?.model === 'string' ? source.model : '',
    provider: typeof source?.provider === 'string' ? source.provider : '',
  }
}

/** a += b，返回 a。 */
export function addTotals(a, b) {
  for (const k of Object.keys(a)) a[k] += b[k] ?? 0
  return a
}

/** 两个总计是否描述相同的计费桶（排除 calls/推理）。 */
export const bucketsEqual = (a, b) =>
  a.input === b.input && a.cached === b.cached && a.cacheWrite === b.cacheWrite && a.output === b.output

/** 超出此范围的 epoch-ms 值不是真实事件时间（Date 限制）。 */
export const MAX_EPOCH_MS = 8.64e15

/** 一个 epoch-ms 值能否渲染为真实日历时间。 */
export const usableTime = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_EPOCH_MS

/** Assistant 流中嵌入的最后一个用量样本，按引擎规则。 */
export function lastUsageSample(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i]?.chunk
    if (chunk?.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object') return chunk.usage
  }
  return undefined
}

/**
 * 一条持久 Assistant 结算所报告的计费样本，遵循
 * 引擎自己的 `tokenUsage` 投影规则：已完成的消息优先使用
 * `data.usage`，重试/失败尝试报告其记录流中的最后一个用量样本。
 * 压缩摘要不是结算——引擎的投影也忽略它们——因此它们不进账本。
 *
 * 零 token 样本仍会返回：引擎的投影让它替换其 turn+step 的结算槽
 *（以零桶加替换），因此账本需要看到它以保持 token 一致。调用者不为它计数。
 *
 * @param {any} event 已解析的会话日志事件
 * @returns {{ totals: Totals, model: string, provider: string, turn?: number, step?: number, seq: number, time: number, cacheCounters: boolean } | undefined}
 */
export function settlementOf(event) {
  const type = event?.type
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return undefined
  const fromMessage = type === 'assistant/message' && event.data?.usage !== null && typeof event.data?.usage === 'object'
  const sample = fromMessage ? event.data.usage : lastUsageSample(event.data?.stream)
  if (sample === undefined || sample === null || typeof sample !== 'object') return undefined
  const totals = {
    input: count(sample.inputTokens),
    cached: count(sample.cacheReadTokens),
    cacheWrite: count(sample.cacheWriteTokens),
    output: count(sample.outputTokens),
    reasoning: count(sample.reasoningTokens),
    calls: 1,
  }
  const source = event.data?.message?.source
  const turn = event.data?.turn
  const step = event.data?.step
  return {
    totals,
    model: typeof source?.model === 'string' ? source.model : '',
    provider: typeof source?.provider === 'string' ? source.provider : '',
    turn: Number.isInteger(turn) && turn >= 0 ? turn : undefined,
    step: Number.isInteger(step) && step >= 0 ? step : undefined,
    seq: Number.isInteger(event.seq) ? event.seq : -1,
    time: usableTime(event.time) ? event.time : 0,
    cacheCounters: Number.isFinite(sample.cacheReadTokens) || Number.isFinite(sample.cacheWriteTokens),
  }
}

/** 所有计费 token：未缓存输入 + 缓存读取 + 缓存写入 + 输出。 */
export const totalTokens = (t) => t.input + t.cached + t.cacheWrite + t.output

/** 提示词 token 中来自缓存的比例，0–1；没有提示词 token 时为 null。 */
export function cacheHitRate(t) {
  const prompt = t.input + t.cached + t.cacheWrite
  return prompt === 0 ? null : t.cached / prompt
}

/**
 * 三位有效数字，处处一套单位：980 · 8.82k · 186k ·
 * 1.25M · 175M · 3.59B。k/M/B/T 按 token 计数的通常写法
 *（B = billion = 十亿；SI 的 “G” 含义相同但读作 giga）。保持
 * 数字位数一致让同一面板中的数字一目了然可比。
 */
export function compact(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1000) return String(Math.round(n))
  const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']]
  for (const [base, suffix] of units) {
    if (n < base) continue
    const v = n / base
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2
    const rounded = Number(v.toFixed(digits))
    // 999.6k 必须变为 1M，而不是 “1000k”。
    if (rounded >= 1000 && base !== 1e12) return compact(rounded * base)
    return `${rounded}${suffix}`
  }
  return String(Math.round(n))
}

/**
 * 0.634 → “63%”；null → “—”。舍入到整数百分比，除非某值在实际上未达到时
 * 会舍入为 100%（或 0%），此时保留一位小数——
 * 99.7% 的缓存命中率不能读作 “100%”。
 */
export function percent(r) {
  if (r === null || !Number.isFinite(r)) return '—'
  const whole = Math.round(r * 100)
  if (whole >= 100 && r < 0.9995) return `${(r * 100).toFixed(1)}%`
  if (whole >= 100 && r < 1) return '>99.9%'
  if (whole <= 0 && r > 0) return r < 0.001 ? '<0.1%' : `${(r * 100).toFixed(1)}%`
  return `${whole}%`
}

/** epoch-ms 时间的本地日历日：“2026-10-25”。 */
export function dayKey(ms) {
  // 绝不发出 “NaN-NaN-NaN”：格式错误的时间戳回退到 epoch。
  const safe = Number.isFinite(ms) && Math.abs(ms) <= MAX_EPOCH_MS ? ms : 0
  const d = new Date(safe)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 以 `today` 结尾的 `n` 个本地日（最旧在前）。 */
export function lastDays(today, n) {
  const [y, m, d] = today.split('-').map(Number)
  const out = []
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(new Date(y, m - 1, d - i, 12).getTime()))
  return out
}

/** `days`（Map 或普通对象）中受 `dates` 限制的日桶之和。 */
export function sumDays(days, dates) {
  const out = emptyTotals()
  for (const date of dates) {
    const t = days instanceof Map ? days.get(date) : days[date]
    if (t !== undefined) addTotals(out, t)
  }
  return out
}
