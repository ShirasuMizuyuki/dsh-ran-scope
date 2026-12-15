// 用量账本：把 $DSH_HOME/sessions 下每段对话的 `assistant/message.usage` 折成
// 「每天 / 每个对话」的 token 数，并缓存到 $DSH_HOME/cache/dsh-ran-scope-usage/index.json。
//
// - 冷数据（历史对话）：扫会话记录文件，按文件的 mtime + size 做增量缓存；
//   文件没了（引擎清理、用户删会话、换日志目录）也不清缓存：已经折好的数字
//   继续计入，只把这条记录标成 missing，面板据此给一句「历史按缓存保留」。
// - 热数据（引擎刚产生的调用）：`session/event` 立刻记账，并记下事件 seq；
//   临时账自己也落盘，重启后还在；文件里出现该 seq 之后自动让位，不会重复计。
// - 每个会话目录只读引擎当前那一代日志（版本号最大的），更老的历史代际不重复计；
//   `compression: 'none'` 的原始 JSONL 也认。
//
// 数据源与引擎自己一致，不联网、不估算。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { addTotals, bucketsEqual, dayKey, emptyTotals, lastDays, settlementOf, sumDays, totalTokens, usableTime } from './tally.js'
import { resolveHome } from './exec.js'

const INDEX_VERSION = 10
const SAVE_DEBOUNCE_MS = 4000
/** 大于此值的帧会以流式方式解码，使内存占用保持有界。 */
const STREAM_FRAME_BYTES = 1 << 20
/** 超出此范围的老一代数据会被忽略；引擎最多保留少数几代。 */
const MAX_GENERATIONS = 16

/** 为匹配而规范化会话 ID：`session-<uuid>` 和 `<uuid>` 表示同一个对话。 */
export function normalizeSessionId(id) {
  const text = typeof id === 'string' ? id.trim() : ''
  return text.startsWith('session-') ? text.slice('session-'.length) : text
}

/** 模型汇总也按提供商分组：同名模型可能来自
 * 官方账号，也可能来自中转，面板会标明来源。 */
const MODEL_SEP = '\u0000'
const modelKey = (provider, model) => `${typeof provider === 'string' ? provider : ''}${MODEL_SEP}${model}`
const splitModelKey = (key) => {
  const at = key.indexOf(MODEL_SEP)
  return at < 0 ? ['', key] : [key.slice(0, at), key.slice(at + 1)]
}

const currentTzOffset = () => -new Date().getTimezoneOffset()
/** 来自不同时区的缓存记录必须重新读取，归入正确的日期。 */
const NO_TZ = -9999

const totalCalls = (days) => {
  let calls = 0
  for (const bucket of days.values()) calls += bucket.calls
  return calls
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/
/** 日期分桶的键必须是真实的日历日期，不得是 "NaN-NaN-NaN"。 */
const isDayKey = (key) =>
  typeof key === 'string' && DAY_KEY.test(key) && !Number.isNaN(Date.parse(`${key}T12:00:00Z`))

/** 判断 `target` 是 `dirs` 之一，还是位于其中某个目录之下。 */
const isUnder = (target, dirs) => {
  for (const dir of dirs) if (target === dir || target.startsWith(dir + path.sep)) return true
  return false
}

/**
 * Node 的递归 mkdir 在伪文件系统上可能永远卡住，因此一个指向此类文件系统的
 * `$DSH_HOME` 错误路径绝不能让它碰到它。（缓存只是便利设施；
 * 不使用缓存始终是安全的。）
 */
const PSEUDO_FS_ROOTS = process.platform === 'win32' ? [] : ['/proc', '/sys', '/dev']
const isPseudoFsPath = (target) => {
  if (PSEUDO_FS_ROOTS.length === 0) return false
  let resolved
  try {
    resolved = path.resolve(target)
  } catch {
    return true
  }
  return PSEUDO_FS_ROOTS.some((root) => resolved === root || resolved.startsWith(root + path.sep))
}

/**
 * 一次实时模型调用的汇总。格式错误的输入绝不能污染账本，所以
 * 每个计数器都必须是有限的非负数；计费 token 为零的汇总
 * 仍然有效（它们仍占有一个替换槽位，与引擎一致）。
 */
const liveTotals = (usage) => {
  if (!isPlainObject(usage)) return undefined
  const totals = emptyTotals()
  for (const key of Object.keys(totals)) {
    const value = usage[key]
    if (!Number.isFinite(value) || value < 0) return undefined
    totals[key] = value
  }
  return totals.calls >= 1 ? totals : undefined
}

/** 仅当每个计数器都是有限的非负数时，缓存的分桶才可用。 */
const sanitizeBucket = (bucket) => {
  if (!isPlainObject(bucket)) return undefined
  const clean = emptyTotals()
  for (const key of Object.keys(clean)) {
    const value = bucket[key]
    if (!Number.isFinite(value) || value < 0) return undefined
    clean[key] = value
  }
  return clean
}

/** 每轮最后一次模型调用的输入上下文快照（缓存命中 + 未命中 = 输入总量）。 */
const sanitizeTurnContext = (snapshot) => {
  if (!isPlainObject(snapshot)) return undefined
  const prompt = snapshot.prompt
  const cached = snapshot.cached
  const uncached = snapshot.uncached
  if (!Number.isFinite(prompt) || !Number.isFinite(cached) || !Number.isFinite(uncached)) return undefined
  if (prompt <= 0 || cached < 0 || uncached < 0 || cached + uncached !== prompt) return undefined
  return {
    prompt,
    cached,
    uncached,
    cacheKnown: snapshot.cacheKnown === true,
    seq: Number.isInteger(snapshot.seq) ? snapshot.seq : -1,
    time: usableTime(snapshot.time) ? snapshot.time : 0,
  }
}

const emptyRecord = () => ({
  id: '',
  origin: '',
  createdAt: 0,
  days: {},
  models: {},
  turns: {},
  /** 轮次 -> 该轮最后一次调用的输入上下文快照。 */
  turnContexts: {},
  /** 报告了缓存计数器的结算，按天 / 按轮次统计（null = 未知）。 */
  cacheDays: {},
  cacheTurns: {},
  isSeeded: false,
  inheritedCut: -1,
  cacheSeen: false,
  lastSeq: -1,
  lastTime: 0,
  tzOffset: NO_TZ,
  totals: emptyTotals(),
})

class ZstdTruncatedError extends Error {}

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50

/**
 * 把一个拼接的 zstd 缓冲区拆分成多个帧。每次持久化写入都是一帧，
 * 因此会话日志就是一条帧链。24.22 之前的 Node zstd 解码器
 * 会在一帧链的第一帧之后静默停止，这会在旧版运行时上少算每份
 * 日志，所以插件自行遍历帧结构并逐帧解码
 * ——在所有受支持的 Node 版本上都正确。
 *
 * 当帧链不是有效的帧序列（尾部撕裂或混入外来字节）时抛出；
 * 由调用方决定这属于部分读取还是真正的失败。
 */
function* zstdFrames(buffer) {
  let at = 0
  while (at < buffer.length) {
    if (buffer.length - at < 4) {
      const tail = buffer.subarray(at)
      const standard = [0x28, 0xb5, 0x2f, 0xfd]
      const skippable = [0x50, 0x2a, 0x4d, 0x18]
      const validPrefix = tail.every((byte, i) => byte === standard[i])
        || tail.every((byte, i) => i === 0 ? (byte & 0xf0) === 0x50 : byte === skippable[i])
      if (!validPrefix) throw new Error('zstd: bad frame magic')
      throw new ZstdTruncatedError('zstd: truncated frame magic')
    }
    const magic = buffer.readUInt32LE(at)
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (buffer.length - at < 8) throw new ZstdTruncatedError('zstd: truncated skippable frame')
      const size = buffer.readUInt32LE(at + 4)
      at += 8 + size
      if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated skippable frame body')
      continue
    }
    if (magic !== ZSTD_MAGIC) throw new Error('zstd: bad frame magic')
    const start = at
    at += 4
    if (at >= buffer.length) throw new ZstdTruncatedError('zstd: truncated frame header')
    const descriptor = buffer[at]
    at += 1
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const fcsFlag = descriptor >> 6
    const dictFlag = descriptor & 0x03
    if (!singleSegment) at += 1 // 窗口描述符
    at += [0, 1, 2, 4][dictFlag] // 字典 id
    at += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag] // 帧内容大小
    if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated frame header')
    for (;;) {
      if (buffer.length - at < 3) throw new ZstdTruncatedError('zstd: truncated block header')
      const header = buffer[at] | (buffer[at + 1] << 8) | (buffer[at + 2] << 16)
      at += 3
      const last = (header & 1) !== 0
      const blockType = (header >> 1) & 0x03
      const blockSize = (header >> 3) & 0x1fffff
      if (blockType === 3) throw new Error('zstd: reserved block type')
      at += blockType === 1 ? 1 : blockSize // RLE 块只携带一个字节
      if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated block')
      if (last) break
    }
    if (checksum) at += 4
    if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated frame checksum')
    yield buffer.subarray(start, at)
  }
}

export class UsageLedger {
  /** @param {{ home?: string, now?: () => number }} [options] */
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now())
    this.home = resolveHome(options.home)
    // 保留我们自己的缓存目录：另一个 token 用量插件可能仍
    // 安装在同一配置档案中，并写入它原来的位置。
    this.dir = path.join(this.home, 'cache', 'dsh-ran-scope-usage')
    this.file = path.join(this.dir, 'index.json')
    // 首次换名时复制旧账本，保留历史；旧目录不动，方便回退。
    try {
      const legacyFile = path.join(this.home, 'cache', 'local-context-cost-usage', 'index.json')
      if (!fs.existsSync(this.file) && fs.existsSync(legacyFile)) {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
        fs.copyFileSync(legacyFile, this.file, fs.constants.COPYFILE_EXCL)
      }
    } catch {
      /* 迁移失败时仍按新目录正常扫描 */
    }
    /** @type {Map<string, ReturnType<typeof emptyRecord>>} */
    this.records = new Map()
    /** @type {Map<string, Array<{ seq: number, time: number, totals: any, model: string, step?: number }>>} */
    this.pending = new Map()
    /** @type {Map<string, { turn?: number, step?: number, entry: any }>} 每个会话最近一次实时结算*/
    this.liveLast = new Map()
    /** @type {Map<string, any>} 日期 -> 汇总*/
    this.days = new Map()
    /** @type {Map<string, any>} 规范化会话 id -> 汇总*/
    this.sessions = new Map()
    /** @type {Map<string, Map<string, number>>} 日期 -> 模型 -> token 数*/
    this.modelsByDay = new Map()
    /** @type {Map<string, Map<number, any>>} 规范化会话 id -> 轮次 -> 汇总*/
    this.sessionTurns = new Map()
    /** @type {Map<string, Map<number, any>>} 规范化会话 id -> 轮次 -> 最后一次调用快照*/
    this.sessionTurnContexts = new Map()
    /** 按天 / 会话 / 轮次的缓存计数器覆盖率：有多少结算知道这些数据。 */
    this.cacheDays = new Map()
    this.cacheSessions = new Map()
    this.cacheTurns = new Map()
    /** 缓存计数器覆盖率：记录中覆盖率未知的调用计数。 */
    this.cacheUnknownDays = new Map()
    this.cacheUnknownSessions = new Map()
    this.cacheUnknownTurns = new Map()
    this.allCalls = 0
    this.allCacheCalls = 0
    this.allCacheUnknown = 0
    this.scanErrors = 0
    this.emptyLogs = 0
    this.oversizedLogs = 0
    this.cacheDamaged = false
    /** 防御性上限：已 root 手机中被劫持/符号链接的路径绝不能让我们内存耗尽。 */
    this.maxLogBytes = Number.isFinite(options.maxLogBytes) ? options.maxLogBytes : 128 * 1024 * 1024
    this.maxLineBytes = Number.isFinite(options.maxLineBytes) ? options.maxLineBytes : 32 * 1024 * 1024
    // 2026-11-25：maxLogBytes 只限压缩文件；700B 的 zstd 帧可解出 20MB 全换行把单线程占满。
    // 解压总量/总行数各自封顶，超限按坏日志跳过。
    this.maxDecodedBytes = Number.isFinite(options.maxDecodedBytes)
      ? options.maxDecodedBytes : 256 * 1024 * 1024
    this.maxLines = Number.isFinite(options.maxLines) ? options.maxLines : 2_000_000
    this.maxCacheBytes = Number.isFinite(options.maxCacheBytes) ? options.maxCacheBytes : 64 * 1024 * 1024
    /** 已知为不可用代际的文件，连同证明这一点的 stat 信息。 */
    this.ignored = new Map()
    /** 解析失败的文件，按 stat 记住，避免 20 秒轮询反复重读。 */
    this.failed = new Map()
    /** 本次扫描读不到的目录/日志路径（EACCES/ENOENT/ELOOP/不是文件）。 */
    this.unavailable = []
    /** 加载时因存储形态损坏而被丢弃的缓存记录。 */
    this.cacheDropped = 0
    this.loaded = false
    this.scanning = undefined
    this.listeners = new Set()
    this.saveTimer = undefined
    this.scannedAt = 0
    this.parsedFiles = 0
    this.errors = 0
    /** 由 dispose() 设置：此后任何扫描都不再写缓存或向 feed 发出更新。 */
    this.disposed = false
    /** 上次扫描在磁盘上找到的会话日志文件数（0 = 没有历史来源）。 */
    this.logFiles = 0
    /** sessions 根目录本身是否无法读取。 */
    this.rootMissing = false
    /** 面板显示的上次自检结果（运行前为 ''）。 */
    this.verifyNote = ''
    this.#load()
  }

  // ── 公共接口 ────────────────────────────────────────────────────────────────

  /** 宿主本地日历中的今天键。 */
  today() {
    return dayKey(this.now())
  }

  /** 由 feed 调用：记住它需要更新；返回取消订阅函数。 */
  listen(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** 截至今天的 `n` 个本地日的汇总（从旧到新排序仅对图表有意义）。 */
  window(n) {
    return sumDays(this.days, lastDays(this.today(), n))
  }

  /** 账本知道的每一天的汇总。 */
  allTime() {
    const out = emptyTotals()
    for (const t of this.days.values()) addTotals(out, t)
    return out
  }

  /** 单个对话的逐轮汇总（轮次编号 -> 汇总），最新轮次由调用方保留。 */
  sessionTurnsOf(id) {
    if (typeof id !== 'string' || id === '') return new Map()
    return this.sessionTurns.get(normalizeSessionId(id)) ?? new Map()
  }

  /** 单个对话的每轮最后输入上下文快照（轮次 -> 快照），供蓝镜的每轮明细使用。 */
  sessionTurnContextsOf(id) {
    if (typeof id !== 'string' || id === '') return new Map()
    return this.sessionTurnContexts.get(normalizeSessionId(id)) ?? new Map()
  }

  /** 单个对话的汇总；账本从未见过该对话时返回 undefined。 */
  session(id) {
    if (typeof id !== 'string' || id === '') return undefined
    return this.sessions.get(normalizeSessionId(id))
  }

  /** 截至今天的 `n` 天里，实际有模型调用的天数。 */
  coveredDays(n) {
    let covered = 0
    for (const date of lastDays(this.today(), n)) {
      const bucket = this.days.get(date)
      if (bucket !== undefined && totalTokens(bucket) > 0) covered += 1
    }
    return covered
  }

  /** 截至今天的 `n` 天每天 token 数，从旧到新。 */
  dailyValues(n) {
    const today = this.today()
    return lastDays(today, n).map((date) => totalTokens(this.days.get(date) ?? emptyTotals()))
  }

  /** 已临时计入、但尚未在会话文件中看到的调用。 */
  pendingCount() {
    let count = 0
    for (const list of this.pending.values()) count += list.length
    return count
  }

  /**
   * 上次扫描实际在磁盘上看到的内容，好让面板如实反映
   * 历史缺失，而不是悄悄显示 0。`lostFiles` 是账本读过、
   * 但日志已不在磁盘上的会话；它们的汇总仍保留在账本中
   * （这些调用确实计过费）。`lostTotals` 是这些记录的原始总和；
   * Verify 使用 compareRecount() 中的逐会话比较
   */
  sourceState() {
    const lostTotals = emptyTotals()
    let lostFiles = 0
    for (const rec of this.#ownedRecords()) {
      if (rec.missing !== true) continue
      lostFiles += 1
      addTotals(lostTotals, rec.totals)
    }
    return {
      scanned: this.scannedAt > 0,
      logFiles: this.logFiles,
      rootMissing: this.rootMissing,
      unavailableDirs: this.unavailable.length,
      lostFiles,
      lostTotals,
      errors: this.errors,
      scanErrors: this.scanErrors,
      emptyLogs: this.emptyLogs,
      oversizedLogs: this.oversizedLogs,
      cacheDamaged: this.cacheDamaged,
      cacheDenied: this.cacheDenied,
      cacheDropped: this.cacheDropped,
      pending: this.pendingCount(),
    }
  }

  /**
   * 从头重新读取每个会话日志（忽略索引和实时
   * 账本），再次累计已计费的用量。供面板的 Verify 按钮使用：
   * 与 allTime() 比较，以证明数字确实来自日志。
   */
  async recount() {
    const empty = () => ({
      totals: emptyTotals(),
      days: new Map(),
      sessions: new Map(),
      seqs: new Map(),
      files: 0,
      unavailable: [],
    })
    if (this.disposed) return empty()
    const { sessions, unavailable, rootMissing } = await this.#sessionFiles()
    if (rootMissing) unavailable.push(path.join(this.home, 'sessions'))
    if (this.disposed) return empty()
    const parsed = new Map()
    let filesRead = 0
    for (const { candidates } of sessions) {
      const usable = []
      for (const candidate of candidates) {
        if (candidate.size === 0 || candidate.size > this.maxLogBytes) continue
        try {
          const rec = await this.#parse(candidate.file)
          if (rec.partial) unavailable.push(candidate.file)
          usable.push({ candidate, rec })
        } catch {
          unavailable.push(candidate.file)
          // 读不了的代际由扫描的 scanErrors 反映；一次
          // verify 过程不得抬高账本自身的错误计数器。
        }
      }
      if (usable.length === 0) continue
      // 与实时扫描规则相同：最完整的一代胜出。
      usable.sort((a, b) => b.rec.lastSeq - a.rec.lastSeq
        || b.candidate.version - a.candidate.version
        || b.candidate.mtimeMs - a.candidate.mtimeMs)
      const rec = usable[0].rec
      filesRead += 1
      const id = normalizeSessionId(rec.id)
      const key = id === '' ? `file:${usable[0].candidate.file}` : `id:${id}`
      const known = parsed.get(key)
      const moreComplete = known === undefined
        || rec.lastSeq > known.lastSeq
        || (rec.lastSeq === known.lastSeq && totalTokens(rec.totals) > totalTokens(known.totals))
      if (moreComplete) parsed.set(key, rec)
    }
    const totals = emptyTotals()
    const days = new Map()
    const bySession = new Map()
    /** 本次重算实际看到的每个会话的最高结算 seq。位于该 seq 或更低的待处理
     * 实时调用已经写入日志，并非无法解释的差异。 */
    const seqs = new Map()
    for (const rec of parsed.values()) {
      const id = normalizeSessionId(rec.id)
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
        addTotals(totals, bucket)
      }
      if (id !== '') {
        const sessionTotals = bySession.get(id) ?? emptyTotals()
        addTotals(sessionTotals, rec.totals)
        bySession.set(id, sessionTotals)
        seqs.set(id, Math.max(seqs.get(id) ?? -1, rec.lastSeq))
      }
    }
    return { totals, days, sessions: bySession, seqs, files: filesRead, unavailable }
  }

  /** 是否每次记录的调用都带有缓存计数器（有些中转会省略它们）。 */
  cacheKnown() {
    return this.allCacheKnown()
  }

  /** 整个账本的缓存计数器覆盖率：调用数 vs 报告了缓存计数器的调用数。 */
  allCacheCoverage() {
    return { calls: this.allCalls, withCounters: this.allCacheCalls, unknown: this.allCacheUnknown }
  }

  /** 最近 `n` 个本地日的缓存计数器覆盖率。 */
  windowCacheCoverage(n) {
    let calls = 0
    let withCounters = 0
    let unknown = 0
    for (const day of lastDays(this.today(), n)) {
      calls += this.days.get(day)?.calls ?? 0
      withCounters += this.cacheDays.get(day) ?? 0
      unknown += this.cacheUnknownDays.get(day) ?? 0
    }
    return { calls, withCounters, unknown }
  }

  /** 单个对话的缓存计数器覆盖率。 */
  sessionCacheCoverage(id) {
    const normalized = normalizeSessionId(id)
    return {
      calls: this.sessions.get(normalized)?.calls ?? 0,
      withCounters: this.cacheSessions.get(normalized) ?? 0,
      unknown: this.cacheUnknownSessions.get(normalized) ?? 0,
    }
  }

  /** 单个轮次的缓存计数器覆盖率。 */
  turnCacheCoverage(id, turn) {
    const normalized = normalizeSessionId(id)
    return {
      calls: this.sessionTurns.get(normalized)?.get(turn)?.calls ?? 0,
      withCounters: this.cacheTurns.get(normalized)?.get(turn) ?? 0,
      unknown: this.cacheUnknownTurns.get(normalized)?.get(turn) ?? 0,
    }
  }

  /** 整个账本中是否每次调用都报告了缓存计数器。 */
  allCacheKnown() {
    const { calls, withCounters, unknown } = this.allCacheCoverage()
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  /** 最近 `n` 个本地日中是否每次调用都报告了缓存计数器。 */
  windowCacheKnown(n) {
    const { calls, withCounters, unknown } = this.windowCacheCoverage(n)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  /** 单个对话是否每次调用都报告了缓存计数器。 */
  sessionCacheKnown(id) {
    const { calls, withCounters, unknown } = this.sessionCacheCoverage(id)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  /** 单个轮次是否每次调用都报告了缓存计数器。 */
  turnCacheKnown(id, turn) {
    const { calls, withCounters, unknown } = this.turnCacheCoverage(id, turn)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  /**
   * 按会话将账本与重新计数结果进行比较。日志已消失的缓存历史
   * 会报告为 "lost"，而不是伪造的 token 差异；可读日志中
   * 真正的计数不符仍会报告为无法解释。
   */
  compareRecount(recount) {
    // 读取失败的路径并不能证明数字有误：
    // 账本会为该路径保留缓存历史，而重算看不到它，所以
    // 把它算作 "lost" 或算作差异都不诚实。这类会话在
    // 两边都跳过，面板则会指出有多少路径读取失败。
    const unavailable = [...new Set([...(this.unavailable ?? []), ...(recount?.unavailable ?? [])])]
    const skipped = new Set()
    if (unavailable.length > 0) {
      for (const [file, rec] of this.records) {
        if (rec.alias === true) continue
        const id = normalizeSessionId(rec.id)
        if (id !== '' && isUnder(file, unavailable)) skipped.add(id)
      }
    }
    const pending = new Map()
    /** 超出重算快照的待处理调用：只有它们能解释差异。 */
    const pendingOutOfLog = new Map()
    /** 每个会话已持有的最高实时结算位置。 */
    const pendingSeq = new Map()
    const seqs = recount?.seqs instanceof Map ? recount.seqs : undefined
    for (const [id, list] of this.pending) {
      if (skipped.has(id)) continue
      const target = pending.get(id) ?? emptyTotals()
      const outside = pendingOutOfLog.get(id) ?? emptyTotals()
      const cutoff = seqs?.get(id) ?? -1
      for (const entry of list) {
        if (Number.isInteger(entry.seq) && entry.seq > (pendingSeq.get(id) ?? -1)) pendingSeq.set(id, entry.seq)
        addTotals(target, entry.totals)
        // 日志已经包含的实时结算会被双方计入；只有
        // 重算看不到的调用才被排除在比较之外。
        if (!Number.isInteger(entry.seq) || entry.seq > cutoff) addTotals(outside, entry.totals)
      }
      pending.set(id, target)
      pendingOutOfLog.set(id, outside)
    }
    const shown = new Map()
    const missing = new Set()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '' || skipped.has(id)) continue
      const target = shown.get(id) ?? emptyTotals()
      addTotals(target, rec.totals)
      shown.set(id, target)
      if (rec.missing === true) missing.add(id)
    }
    for (const [id, totals] of pending) {
      const target = shown.get(id) ?? emptyTotals()
      addTotals(target, totals)
      shown.set(id, target)
    }
    const ids = new Set([...shown.keys(), ...recount.sessions.keys()])
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    const pendingTotals = emptyTotals()
    // 重算看到的会话进度比账本更靠前，说明日志在
    // refresh() 与 recount() 之间继续增长了：差异属于扫描滞后，
    // 并不是数字有误。排除这种会话，Verify 就不会误报活跃对话。
    const ledgerSeq = this.#fileSeq()
    const recountSeqs = recount?.seqs instanceof Map ? recount.seqs : undefined
    let lostTokens = 0
    let lostCalls = 0
    let lostFiles = 0
    let unexplainedTokens = 0
    let unexplainedCalls = 0
    let lagging = 0
    for (const id of ids) {
      if (skipped.has(id)) continue
      const recountSeq = recountSeqs?.get(id)
      if (Number.isInteger(recountSeq) && recountSeq > (ledgerSeq.get(id) ?? -1)
        // 账本的实时条目已经持有的增长，会在下文解释为
        // 待处理；只有超过双方进度的增长才说明 Verify 只是慢了一次扫描。
        && recountSeq > (pendingSeq.get(id) ?? -1)) {
        lagging += 1
        continue
      }
      const shownFor = shown.get(id) ?? emptyTotals()
      const recountFor = recount.sessions.get(id) ?? emptyTotals()
      const pendingFor = pending.get(id) ?? emptyTotals()
      const pendingOutsideFor = pendingOutOfLog.get(id) ?? emptyTotals()
      addTotals(shownTotals, shownFor)
      addTotals(recountTotals, recountFor)
      addTotals(pendingTotals, pendingFor)
      const shownTokens = totalTokens(shownFor)
      const recountTokens = totalTokens(recountFor)
      const pendingTokens = totalTokens(pendingOutsideFor)
      if (missing.has(id)) {
        lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens - pendingTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
        unexplainedTokens += Math.max(0, recountTokens + pendingTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls + pendingOutsideFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens - pendingTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
      }
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals,
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      skippedDirs: new Set(unavailable).size,
      lagging,
    }
  }

  /** 今天按提供商 + 模型统计的 token 汇总，从多到少：[[provider, model, tokens]]。 */
  todayModels(limit = 6) {
    const byModel = this.modelsByDay.get(this.today())
    if (byModel === undefined) return []
    return [...byModel.entries()]
      .filter(([, tokens]) => Number.isFinite(tokens) && tokens > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, tokens]) => [...splitModelKey(key), tokens])
  }

  /** 账本知道的对话数（不含子代理对话）以及最新事件时间。 */
  meta() {
    let chats = 0
    let files = 0
    let newest = 0
    for (const rec of this.#ownedRecords()) {
      files += 1
      if (rec.origin !== 'subagent') chats += 1
      if (rec.lastTime > newest) newest = rec.lastTime
    }
    for (const list of this.pending.values()) {
      for (const entry of list) if (entry.time > newest) newest = entry.time
    }
    return { chats, files, newest, errors: this.errors, scannedAt: this.scannedAt }
  }

  /**
   * 引擎刚刚完成的模型调用（在会话文件跟上之前）。
   * `seq` 是日志位置；文件已经包含的条目会在下次扫描时移除。
   */
  noteLive(sessionId, seq, time, usage, model = '', turn = undefined, provider = '', step = undefined, cacheCounters = false) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '') return
    // 格式错误的实时调用绝不能污染账本：每个计数器都必须是
    // 有限的非负数，而日志位置不是整数意味着这次
    // 调用永远无法与文件匹配（改由扫描计入）。
    const totals = liveTotals(usage)
    if (totals === undefined) return
    if (!Number.isInteger(seq) || seq < 0) return
    const at = usableTime(time) ? time : this.now()
    const safeTurn = Number.isInteger(turn) && turn >= 0 ? turn : undefined
    const safeStep = Number.isInteger(step) && step >= 0 ? step : undefined
    const cleanModel = typeof model === 'string' ? model : ''
    const cleanProvider = typeof provider === 'string' ? provider : ''
    const counters = cacheCounters === true
    const zero = totalTokens(totals) === 0
    const position = seq
    const list = this.pending.get(id) ?? []
    // 同一次调用被看到两次（引擎和文件监视器）：只保留一条。
    if (list.some((entry) => entry.seq === position)) return
    const last = this.liveLast.get(id)
    const sameSlot = last !== undefined && safeStep !== undefined
      && last.turn === safeTurn && last.step === safeStep
    // 与上一次实时结算的轮次+步骤相同：引擎的投影会替换
    // 它，而不是再增加一次调用。
    if (zero) {
      // 零 token 的结算会用空内容替换它的槽位：它替换的临时
      // 调用不再计费，而它自己也不会增加调用数。
      if (sameSlot && last.entry !== undefined && list.includes(last.entry)) {
        const index = list.indexOf(last.entry)
        if (index >= 0) list.splice(index, 1)
        if (list.length === 0) this.pending.delete(id)
        else this.pending.set(id, list)
      }
      this.liveLast.set(id, { turn: safeTurn, step: safeStep, entry: undefined })
      this.#rebuild()
      this.#scheduleSave()
      this.#emit()
      return
    }
    if (sameSlot && last.entry !== undefined && list.includes(last.entry)) {
      const existing = last.entry
      if (bucketsEqual(existing.totals, totals)) {
        existing.seq = position
        this.#scheduleSave()
        return
      }
      existing.seq = position
      existing.time = at
      existing.totals = totals
      existing.model = cleanModel
      existing.provider = cleanProvider
      existing.cacheCounters = counters
      this.liveLast.set(id, { turn: safeTurn, step: safeStep, entry: existing })
      this.#rebuild()
      this.#scheduleSave()
      this.#emit()
      return
    }
    const entry = {
      seq: position,
      time: at,
      totals,
      model: cleanModel,
      provider: cleanProvider,
      turn: safeTurn,
      step: safeStep,
      cacheCounters: counters,
    }
    list.push(entry)
    this.pending.set(id, list)
    this.liveLast.set(id, { turn: safeTurn, step: safeStep, entry })
    this.#rebuild()
    this.#scheduleSave()
    this.#emit()
  }

  /**
   * 重试的请求会关闭当前结算槽位：同一轮次+步骤的下一次结算
   * 是新调用，而不是替换前一次。
   */
  noteRetryStarted(sessionId, turn, step) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (!Number.isInteger(step)) return
    const last = this.liveLast.get(id)
    if (last !== undefined && last.turn === turn && last.step === step) this.liveLast.delete(id)
  }

  /** 重新读取有变化的会话日志（没有变化时开销很低）。本轮处理完成时 resolve。 */
  async refresh() {
    if (this.disposed) return undefined
    if (this.scanning !== undefined) return this.scanning
    this.scanning = this.#scan().finally(() => {
      this.scanning = undefined
    })
    return this.scanning
  }

  /** 刷新一次并停止写入/发出更新：已卸载的实例不得覆盖下一个实例的缓存。 */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    this.#save()
  }

  // ── 扫描 ──────────────────────────────────────────────────────────────

  async #scan() {
    const firstScan = this.scannedAt === 0
    const { sessions, rootMissing, unavailable } = await this.#sessionFiles()
    if (this.disposed) return
    this.unavailable = rootMissing ? [] : [...new Set(unavailable)].sort()
    const seen = new Set()
    const unresolved = new Set()
    /** 本次扫描仍无法读取的文件（新失败项 + 已记住的失败项）。 */
    const failedNow = new Set()
    const tz = currentTzOffset()
    let parsed = 0
    let usableSessions = 0
    let changed = false
    this.emptyLogs = 0
    this.oversizedLogs = 0
    for (const { candidates } of sessions) {
      const evaluated = []
      for (const candidate of candidates) {
        const { file, size, mtimeMs, ctimeMs, version } = candidate
        const known = this.records.get(file)
        const unchanged = known !== undefined
          && known.missing !== true
          && known.mtimeMs === mtimeMs
          && known.size === size
          && (known.ctimeMs === ctimeMs || known.ctimeMs <= 0 || ctimeMs <= 0)
          && known.tzOffset === tz
          && isPlainObject(known.cacheDays)
          && isPlainObject(known.cacheTurns)
          && isPlainObject(known.turnContexts)
        if (unchanged) {
          if (known.partial) failedNow.add(file)
          evaluated.push({ candidate, record: known })
          continue
        }
        const ignored = this.ignored.get(file)
        if (ignored !== undefined && ignored.size === size && ignored.mtimeMs === mtimeMs && ignored.ctimeMs === ctimeMs) continue
        // 已经解析失败的代际不会每次轮询都重读；
        // stat 的任何变化都会给它一次新的机会。
        const failed = this.failed.get(file)
        if (failed !== undefined && failed.size === size && failed.mtimeMs === mtimeMs && failed.ctimeMs === ctimeMs) {
          failedNow.add(file)
          continue
        }
        if (size === 0) {
          this.emptyLogs += 1
          this.ignored.set(file, { size, mtimeMs, ctimeMs })
          continue
        }
        if (size > this.maxLogBytes) {
          // 这么大的真实日志不值得在手机上冒 OOM 的险；明确跳过它。
          this.oversizedLogs += 1
          this.ignored.set(file, { size, mtimeMs, ctimeMs })
          continue
        }
        try {
          const rec = await this.#parse(file)
          if (this.disposed) return
          rec.mtimeMs = mtimeMs
          rec.size = size
          rec.ctimeMs = ctimeMs
          this.failed.delete(file)
          if (rec.partial) failedNow.add(file)
          const previous = this.records.get(file)
          const sameSession = previous !== undefined && normalizeSessionId(previous.id) === normalizeSessionId(rec.id)
          if (sameSession && rec.lastSeq < previous.lastSeq) {
            // 重写或崩溃修复导致文件变短时，不得丢弃我们已经
            // 计入为已计费的调用；之后追加超过旧末尾会再次采用
            // 该文件。
            previous.mtimeMs = mtimeMs
            previous.size = size
            previous.ctimeMs = ctimeMs
            previous.tzOffset = tz
            delete previous.missing
            delete previous.alias
            this.ignored.delete(file)
            evaluated.push({ candidate, record: previous })
            continue
          }
          delete rec.missing
          delete rec.alias
          this.records.set(file, rec)
          this.ignored.delete(file)
          changed = true
          parsed += 1
          evaluated.push({ candidate, record: rec })
        } catch {
          // 文件正在写、或这一代读不了：留上一份记录，继续试更老的一代。
          this.failed.set(file, { size, mtimeMs, ctimeMs })
          failedNow.add(file)
        }
      }
      if (evaluated.length === 0) {
        // 本会话没有可用内容：保留我们已有的历史。
        for (const candidate of candidates) if (this.records.has(candidate.file)) unresolved.add(candidate.file)
        continue
      }
      // 最完整的一代胜出；更新但只有文件头/不完整的代际
      // 不能悄悄替换掉完整的旧代际。
      evaluated.sort((a, b) => b.record.lastSeq - a.record.lastSeq
        || b.candidate.version - a.candidate.version
        || b.candidate.mtimeMs - a.candidate.mtimeMs)
      const winner = evaluated[0]
      usableSessions += 1
      if (winner.record.alias === true) changed = true
      delete winner.record.alias
      seen.add(winner.candidate.file)
      for (const loser of evaluated.slice(1)) {
        if (loser.record.alias !== true) changed = true
        loser.record.alias = true
        seen.add(loser.candidate.file)
        this.records.set(loser.candidate.file, loser.record)
      }
      for (const candidate of candidates) {
        if (seen.has(candidate.file)) continue
        const stale = this.records.get(candidate.file)
        if (stale !== undefined) stale.alias = true
      }
    }
    if (this.disposed) return
    const present = new Set()
    for (const { candidates } of sessions) for (const candidate of candidates) present.add(candidate.file)
    for (const file of [...this.ignored.keys()]) if (!present.has(file)) this.ignored.delete(file)
    for (const file of [...this.failed.keys()]) if (!present.has(file)) this.failed.delete(file)
    // 之前读过、现在文件不在的会话：保留数字，只标记来源消失。
    // 读不了的目录或日志并不能证明日志缺失。
    if (!rootMissing) {
      for (const [file, rec] of this.records) {
        if (seen.has(file) || rec.missing === true) continue
        if (unresolved.has(file)) continue
        if (isUnder(file, this.unavailable)) continue
        rec.missing = true
        changed = true
      }
    }
    // 让错误计数器成为当前状态的快照，而不是
    // 每次轮询都会增长的终身累计值。
    this.errors = failedNow.size
    this.scanErrors = failedNow.size
    this.#dedupeSessions()
    this.logFiles = usableSessions
    this.rootMissing = rootMissing
    this.parsedFiles = parsed
    this.scannedAt = Date.now()
    this.loaded = true
    this.#rebuild()
    // 没有读到新内容的温轮询不得重写缓存（考虑手机）。
    if (changed || parsed > 0 || firstScan) this.#scheduleSave()
    this.#emit()
  }

  /**
   * 待读取的会话日志候选，每个会话一项，最优代际在前。
   * 引擎提供数字最大的代际，并把更老的代际保留为
   * 不可变历史，因此读取每个代际会造成重复计数；但当
   * 最新代际为空或无法读取时，更老的代际仍保存着历史，
   * 扫描会回退到它。`rootMissing` 表示 sessions 根目录
   * 根本无法读取；`unavailable` 列出失败的目录。
   */
  async #sessionFiles() {
    const root = path.join(this.home, 'sessions')
    const sessions = []
    let projects
    try {
      projects = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return { sessions, rootMissing: true, unavailable: [] }
    }
    const unavailable = []
    for (const project of projects) {
      const projectDir = path.join(root, project.name)
      // 永远不要信任 dirent 类型：在 Android proot（以及某些 FUSE/Android
      // 文件系统）上，getdents 的 d_type 不可靠——普通文件可能被返回
      // 为 DT_LNK，这曾让 entry.isFile() 跳过所有会话日志。stat 会跟随
      // 路径的真实类型。
      let projectStat
      try {
        projectStat = await fsp.stat(projectDir)
      } catch {
        unavailable.push(projectDir)
        continue
      }
      if (!projectStat.isDirectory()) {
        // 引擎本该放项目目录的位置却是个文件，这种情况是我们无法
        // 读取的路径，而不是里面会话被删除的证据。
        unavailable.push(projectDir)
        continue
      }
      let sessionDirs
      try {
        sessionDirs = await fsp.readdir(projectDir, { withFileTypes: true })
      } catch {
        unavailable.push(projectDir)
        continue
      }
      for (const session of sessionDirs) {
        const dir = path.join(projectDir, session.name)
        let dirStat
        try {
          dirStat = await fsp.stat(dir)
        } catch {
          unavailable.push(dir)
          continue
        }
        if (!dirStat.isDirectory()) {
          unavailable.push(dir)
          continue
        }
        let entries
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true })
        } catch {
          unavailable.push(dir)
          continue
        }
        const candidates = []
        for (const entry of entries) {
          const match = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(entry.name)
          if (match === null) continue
          const file = path.join(dir, entry.name)
          let st
          try {
            st = await fsp.stat(file) // 跟随链接；不信任 d_type
          } catch {
            // 损坏的链接/读不了的日志并不等于日志被删除。
            unavailable.push(file)
            continue
          }
          if (!st.isFile()) {
            unavailable.push(file)
            continue
          }
          candidates.push({ file, version: Number(match[1]), size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0 })
        }
        if (candidates.length === 0) continue
        // 代际高者优先；同一代际内最新的文件优先（切换
        // 压缩方式时两个文件名都会保留）——完整性稍后决定。
        candidates.sort((a, b) => b.version - a.version || b.mtimeMs - a.mtimeMs)
        sessions.push({ candidates: candidates.slice(0, MAX_GENERATIONS) })
      }
    }
    return { sessions, rootMissing: false, unavailable }
  }

  /**
   * 折叠一份会话日志。各行通过增量 zstd 解码器和
   * 行读取器流式处理，所以 100 MB+ 的日志只需有界内存，
   * 而不必整体解压再切分。结算顺序与引擎的
   * 替换规则保持不变：
   * - 同一轮次+步骤的后续结算替换前一次，除非
   *   有 `llm/retry-started` 标记关闭了该槽位；
   * - 完全相同的重复结算被忽略；
   * - 带种子（fork）的日志跳过继承而来的 `session/end-seed` 标记之前的所有内容，
   *   因为父日志已经为这段前缀计费。
   */
  async #parse(file) {
    const rec = emptyRecord()
    let seeded = false
    let headerSettled = false
    let cutSettled = false
    let last = null
    /** 在日志证明其前缀是否为继承之前看到的结算。 */
    const buffered = []
    const itemOf = (event) => {
      if (event?.type === 'llm/retry-started') {
        return { retry: true, turn: event.data?.turn, step: event.data?.step }
      }
      const settlement = settlementOf(event)
      return settlement === undefined ? undefined : { settlement }
    }
    const applyItem = (item) => {
      if (item.retry === true) {
        // 只有引擎拥有的结算槽位（整数轮次+步骤）才能被关闭。
        if (last !== null && Number.isInteger(item.step) && last.turn === item.turn && last.step === item.step) last = null
        return
      }
      last = this.#foldSettlement(rec, last, item.settlement)
    }
    for await (let line of this.#lines(file, () => { rec.partial = true })) {
      if (line === '') continue
      if (!headerSettled) {
        headerSettled = true
        if (line.charCodeAt(0) === 0xfeff) line = line.slice(1) // UTF-8 BOM
        // 文件头是第一条记录；不要依赖它的键顺序或空格。
        let header
        try {
          header = JSON.parse(line)
        } catch {
          header = undefined // 首行撕裂：把日志当作普通日志处理
        }
        if (header !== null && typeof header === 'object' && header.type === 'session') {
          rec.id = typeof header.id === 'string' ? header.id : ''
          rec.origin = typeof header.origin === 'string' ? header.origin : ''
          rec.createdAt = usableTime(header.createdAt) ? header.createdAt : 0
          rec.isSeeded = header.isSeeded === true
          seeded = rec.isSeeded
          continue
        }
      }
      if (seeded && !cutSettled) {
        if (line.includes('"session/end-seed"')) {
          let marker
          try {
            marker = JSON.parse(line)
          } catch {
            marker = undefined
          }
          if (marker?.type === 'session/end-seed') {
            cutSettled = true
            if (marker.data?.inherited === true) {
              // 标记之前的所有内容都属于父日志。
              rec.inheritedCut = Number.isInteger(marker.seq) ? marker.seq : -1
              buffered.length = 0
              continue
            }
            // 不标识继承前缀的种子标记：全部计入。
            for (const item of buffered) applyItem(item)
            buffered.length = 0
            continue
          }
        }
        if (!line.includes('"usage"') && !line.includes('"llm/retry-started"')) continue
        let event
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        const item = itemOf(event)
        if (item !== undefined) buffered.push(item)
        continue
      }
      if (line.includes('"session/end-seed"')) {
        let marker
        try {
          marker = JSON.parse(line)
        } catch {
          marker = undefined
        }
        if (marker?.type === 'session/end-seed' && marker.data?.inherited === true) {
          // 文件头没了，但继承前缀标记还在：它之前
          // 已折叠的内容属于父日志，必须丢弃。
          rec.isSeeded = true
          rec.inheritedCut = Number.isInteger(marker.seq) ? marker.seq : -1
          rec.days = {}
          rec.models = {}
          rec.turns = {}
          rec.turnContexts = {}
          rec.cacheDays = {}
          rec.cacheTurns = {}
          rec.cacheSeen = false
          rec.lastSeq = -1
          rec.lastTime = 0
          rec.totals = emptyTotals()
          last = null
          continue
        }
      }
      if (!line.includes('"usage"') && !line.includes('"llm/retry-started"')) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      const item = itemOf(event)
      if (item !== undefined) applyItem(item)
    }
    // 2026-11-25：seeded 日志缺 end-seed（引擎写完前缀就崩/被截断）时不能把前缀再计一次：
    // 父日志已经计过同一批调用，这里 apply 会静默重复计费，recount 同规则也不报差异。
    if (seeded && !cutSettled) {
      rec.tornSeeded = buffered.length > 0
      buffered.length = 0
    }
    rec.totals = emptyTotals()
    for (const bucket of Object.values(rec.days)) addTotals(rec.totals, bucket)
    rec.tzOffset = currentTzOffset()
    // 目录名就是会话 id：文件头缺失或损坏时仍然能对上「本对话」。
    if (rec.id === '') rec.id = path.basename(path.dirname(file))
    return rec
  }

  /**
   * 一份日志的各行。文件以非阻塞方式打开，并在同一个
   * 文件描述符上用 fstat 检查：在已 root 的手机上，会话路径可能是 FIFO、设备
   * 或指向大文件的符号链接，而普通的 readFile/stat 再读取会阻塞或 OOM。
   * 出于同样原因，文件大小和行长也有上限。
   */
  async *#lines(file, onPartial) {
    if (!file.endsWith('.zstd')) {
      yield* this.#rawLines(file)
      return
    }
    const buffer = await this.#readRegularFile(file, this.maxLogBytes, 'zstd: empty log')
    if (buffer.length === 0) throw new Error('zstd: empty log')
    yield* this.#splitLines(this.#decodeFrames(buffer, onPartial))
  }

  /** 分块流式读取未压缩日志，让大日志永远不会整体进入内存。 */
  async *#rawLines(file) {
    const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : (fs.constants.O_NONBLOCK ?? 0))
    let handle
    try {
      handle = await fsp.open(file, flags)
    } catch (error) {
      throw new Error(`cannot open log: ${error?.code ?? error?.message ?? error}`)
    }
    try {
      const st = await handle.stat()
      if (!st.isFile()) throw new Error('log is not a regular file')
      if (st.size > this.maxLogBytes) throw new Error('log is too large')
      if (st.size === 0) throw new Error('empty log')
      // 快照大小在一开始就确定：读取期间的追加增长会被忽略。
      const stream = handle.createReadStream({ start: 0, end: st.size - 1, autoClose: false })
      try {
        yield* this.#splitLines(stream)
      } finally {
        stream.destroy()
      }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /** 最多读取普通文件的 `limit` 字节，拒绝 FIFO/设备/符号链接炸弹。 */
  async #readRegularFile(file, limit, emptyMessage) {
    const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : (fs.constants.O_NONBLOCK ?? 0))
    let handle
    try {
      handle = await fsp.open(file, flags)
    } catch (error) {
      throw new Error(`cannot open log: ${error?.code ?? error?.message ?? error}`)
    }
    try {
      const st = await handle.stat()
      if (!st.isFile()) throw new Error('log is not a regular file')
      if (st.size > limit) throw new Error('log is too large')
      if (st.size === 0) throw new Error(emptyMessage)
      const buffer = Buffer.alloc(st.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      // 引擎可能在我们读取时追加；我们只按
      // fstat 报告的快照大小读取，因此增长永远不会让这次读取无界。
      return offset === buffer.length ? buffer : buffer.subarray(0, offset)
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /** 安全读取缓存文件：必须是普通文件、大小有界，否则视为损坏。 */
  #readCacheFile(file) {
    // 本身是符号链接的缓存文件绝不被信任（root 宿主：它可能
    // 指向任何位置）；它会被计为损坏，转而重新扫描日志。
    let link
    try {
      link = fs.lstatSync(file)
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { raw: undefined }
    }
    if (!link.isFile()) return { raw: undefined }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(file, flags)
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { raw: undefined }
    }
    try {
      const st = fs.fstatSync(fd)
      if (!st.isFile() || st.size > this.maxCacheBytes || st.dev !== link.dev || st.ino !== link.ino) return { raw: undefined }
      try { fs.fchmodSync(fd, 0o600) } catch { /* 尽力而为 */ }
      const buffer = Buffer.alloc(st.size)
      let offset = 0
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return { raw: buffer.subarray(0, offset).toString('utf8') }
    } finally {
      try { fs.closeSync(fd) } catch { /* 关闭操作尽力而为 */ }
    }
  }

  /** 将 zstd 帧链解码为字节块；大帧流式解码，小帧内联解码。 */
  async *#decodeFrames(buffer, onPartial) {
    let decodedFrames = 0
    let total = 0
    try {
      for (const frame of zstdFrames(buffer)) {
        if (frame.length > STREAM_FRAME_BYTES) {
          const stream = Readable.from([frame]).pipe(zlib.createZstdDecompress())
          try {
            for await (const chunk of stream) {
              total += chunk.length
              if (total > this.maxDecodedBytes) throw new Error('decoded log is too large')
              yield chunk
            }
          } finally {
            stream.destroy()
          }
        } else {
          const out = zlib.zstdDecompressSync(frame, {
            maxOutputLength: Math.max(1, this.maxDecodedBytes - total),
          })
          total += out.length
          if (total > this.maxDecodedBytes) throw new Error('decoded log is too large')
          yield out
        }
        decodedFrames += 1
      }
    } catch (error) {
      // 在撕裂之前解码出的帧是已提交数据；只有
      // 一个可读帧都没有的日志才是真正不可读的文件。
      if (decodedFrames === 0 || !(error instanceof ZstdTruncatedError)) throw error
      onPartial()
    }
  }

  /** 把字节块转成行，并跨块边界保留不完整的行。 */
  async *#splitLines(chunks) {
    let carry = null
    let discarding = false
    let lineCount = 0
    for await (const decoded of chunks) {
      const chunk = carry === null ? decoded : Buffer.concat([carry, decoded])
      carry = null
      let start = 0
      for (;;) {
        const newline = chunk.indexOf(0x0a, start)
        if (newline === -1) break
        if (!discarding) {
          lineCount += 1
          if (lineCount > this.maxLines) throw new Error('too many log lines')
          yield chunk.toString('utf8', start, newline)
        }
        discarding = false
        start = newline + 1
      }
      if (start < chunk.length) {
        const rest = chunk.subarray(start)
        if (rest.length > this.maxLineBytes) {
          // 这么大的单行不可能是用量记录；丢弃它可以避免
          // 构造的日志耗尽内存。
          discarding = true
        } else {
          carry = rest
        }
      }
    }
    if (carry !== null && !discarding) yield carry.toString('utf8')
  }

  /** 结算的日期稳定时间：优先事件自身时间，其次会话开始时间，最后当前时间。 */
  #timeOf(settlement, rec) {
    if (usableTime(settlement.time)) return settlement.time
    if (usableTime(rec.createdAt)) return rec.createdAt
    return this.now()
  }

  /**
   * 按引擎的替换规则把一次结算应用到记录上。
   * 零 token 的结算永不计费，也不会增加调用，但引擎的
   * 投影仍允许它替换对应轮次+步骤的槽位（以零分桶
   * 执行加性替换）。跟踪该槽位可让 token 汇总在失败尝试报告零用量的日志上
   * 与引擎保持一致。
   */
  #foldSettlement(rec, last, settlement) {
    const time = this.#timeOf(settlement, rec)
    const entry = { ...settlement, time, counted: false }
    // 替换需要一个真实的结算槽位；没有轮次+步骤的事件是
    // 独立调用（引擎投影也用同样的方式取槽位键）。
    const sameSlot = last !== null && entry.step !== undefined
      && last.turn === entry.turn && last.step === entry.step
    if (sameSlot) {
      if (bucketsEqual(last.totals, entry.totals)) {
        // 相同的数字再次结算：调用只计一次，但日志位置
        // 已经移动，所以临时的实时条目之后仍必须丢弃。
        if (entry.seq > rec.lastSeq) rec.lastSeq = entry.seq
        if (time > rec.lastTime) rec.lastTime = time
        last.seq = entry.seq
        this.#rememberTurnContext(rec, entry)
        // 完全相同的结算已被忽略，因此它原来的分桶和
        // 元数据对于之后的替换仍然权威。
        return last
      }
      // 减去这次结算所替换的那一次（如果它确实计费了）。
      if (last.counted === true) this.#applySettlement(rec, last, -1)
    }
    if (totalTokens(entry.totals) > 0) {
      entry.counted = true
      this.#applySettlement(rec, entry, 1)
      if (entry.cacheCounters) rec.cacheSeen = true
    }
    if (entry.seq > rec.lastSeq) rec.lastSeq = entry.seq
    if (time > rec.lastTime) rec.lastTime = time
    this.#rememberTurnContext(rec, entry)
    return entry
  }

  /** 记住这一轮最后一次非空调用的输入上下文拆分；零用量失败尝试不覆盖已有值。 */
  #rememberTurnContext(rec, entry) {
    if (!Number.isInteger(entry.turn) || entry.turn < 0) return
    const prompt = entry.totals.input + entry.totals.cached + entry.totals.cacheWrite
    if (!(prompt > 0)) return
    rec.turnContexts ??= {}
    rec.turnContexts[entry.turn] = {
      prompt,
      cached: entry.totals.cached,
      uncached: entry.totals.input + entry.totals.cacheWrite,
      cacheKnown: entry.cacheCounters === true,
      seq: entry.seq,
      time: entry.time,
    }
  }

  // ── 聚合 ────────────────────────────────────────────────────────────

  /** 每个规范化会话 id 的文件日志位置（记录的最高值）。 */
  #fileSeq() {
    const out = new Map()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '') continue
      const known = out.get(id) ?? -1
      if (rec.lastSeq > known) out.set(id, rec.lastSeq)
    }
    return out
  }

  /** 为数字供数的记录；同一会话的重复副本是别名。 */
  #ownedRecords() {
    const out = []
    for (const rec of this.records.values()) if (rec.alias !== true) out.push(rec)
    return out
  }

  /**
   * 一个会话 id 只拥有一个记录。同一会话可能出现在两条路径下
   * ——移动或复制的 `$DSH_HOME`、迁移的会话目录、重命名的
   * 项目目录——这些副本描述的是同一批调用，因此两者都计
   * 会让历史翻倍。保留日志仍在磁盘上且最完整的副本，其他的
   * 作为它的别名。
   */
  #dedupeSessions() {
    const byId = new Map()
    for (const [file, rec] of this.records) {
      const id = normalizeSessionId(rec.id)
      if (id === '') continue
      let list = byId.get(id)
      if (list === undefined) byId.set(id, (list = []))
      list.push({ file, rec })
    }
    for (const list of byId.values()) {
      if (list.length === 1) {
        // 仍然存在的副本是所有者，即使它之前是别名。
        delete list[0].rec.alias
        continue
      }
      list.sort((a, b) => {
        // 最完整的优先：因过期副本丢失历史，比
        // 重新读取一个已不存在的文件更糟。
        if (a.rec.lastSeq !== b.rec.lastSeq) return b.rec.lastSeq - a.rec.lastSeq
        const aMissing = a.rec.missing === true ? 1 : 0
        const bMissing = b.rec.missing === true ? 1 : 0
        if (aMissing !== bMissing) return aMissing - bMissing
        if ((a.rec.size ?? 0) !== (b.rec.size ?? 0)) return (b.rec.size ?? 0) - (a.rec.size ?? 0)
        return a.file < b.file ? -1 : a.file > b.file ? 1 : 0
      })
      delete list[0].rec.alias
      // 把其他副本保留为别名（不是记录），以便温热扫描
      // 每次都能跳过重读它们。
      for (const alias of list.slice(1)) alias.rec.alias = true
    }
  }

  /** 加上一次结算的分桶（符号 1）或将其减回（符号 -1）。 */
  #applySettlement(rec, settlement, sign) {
    // 结算到达这里时带有规范化（有限、范围内）的时间，因此
    // 相加和之后相减所用的日期完全一致。
    const time = usableTime(settlement.time) ? settlement.time : this.#timeOf(settlement, rec)
    const day = dayKey(time)
    const bucket = rec.days[day] ?? (rec.days[day] = emptyTotals())
    for (const key of Object.keys(bucket)) bucket[key] += sign * (settlement.totals[key] ?? 0)
    if (settlement.model !== '') {
      const byModel = rec.models[day] ?? (rec.models[day] = {})
      const key = modelKey(settlement.provider, settlement.model)
      byModel[key] = (byModel[key] ?? 0) + sign * totalTokens(settlement.totals)
    }
    if (settlement.turn !== undefined && settlement.turn >= 0) {
      const turnBucket = rec.turns[settlement.turn] ?? (rec.turns[settlement.turn] = emptyTotals())
      for (const key of Object.keys(turnBucket)) turnBucket[key] += sign * (settlement.totals[key] ?? 0)
    }
    if (settlement.cacheCounters === true) {
      rec.cacheDays[day] = (rec.cacheDays[day] ?? 0) + sign
      if (rec.cacheDays[day] <= 0) delete rec.cacheDays[day]
      if (settlement.turn !== undefined && settlement.turn >= 0) {
        rec.cacheTurns[settlement.turn] = (rec.cacheTurns[settlement.turn] ?? 0) + sign
        if (rec.cacheTurns[settlement.turn] <= 0) delete rec.cacheTurns[settlement.turn]
      }
    }
  }

  #rebuild() {
    this.days.clear()
    this.sessions.clear()
    this.modelsByDay.clear()
    this.sessionTurns.clear()
    this.sessionTurnContexts.clear()
    this.cacheDays.clear()
    this.cacheSessions.clear()
    this.cacheTurns.clear()
    this.cacheUnknownDays.clear()
    this.cacheUnknownSessions.clear()
    this.cacheUnknownTurns.clear()
    this.allCalls = 0
    this.allCacheCalls = 0
    this.allCacheUnknown = 0
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = this.days.get(day) ?? this.days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
      }
      for (const [day, models] of Object.entries(rec.models)) {
        let byModel = this.modelsByDay.get(day)
        if (byModel === undefined) this.modelsByDay.set(day, (byModel = new Map()))
        for (const [model, tokens] of Object.entries(models)) byModel.set(model, (byModel.get(model) ?? 0) + tokens)
      }
      if (id !== '') {
        const target = this.sessions.get(id) ?? this.sessions.set(id, emptyTotals()).get(id)
        addTotals(target, rec.totals)
        for (const [turn, bucket] of Object.entries(rec.turns ?? {})) {
          const turns = this.sessionTurns.get(id) ?? this.sessionTurns.set(id, new Map()).get(id)
          const known = turns.get(Number(turn)) ?? turns.set(Number(turn), emptyTotals()).get(Number(turn))
          addTotals(known, bucket)
        }
        for (const [turn, raw] of Object.entries(rec.turnContexts ?? {})) {
          const snapshot = sanitizeTurnContext(raw)
          const turnNumber = Number(turn)
          if (snapshot === undefined || !Number.isInteger(turnNumber) || turnNumber < 0) continue
          const contexts = this.sessionTurnContexts.get(id) ?? this.sessionTurnContexts.set(id, new Map()).get(id)
          const known = contexts.get(turnNumber)
          if (known === undefined || snapshot.seq > known.seq) contexts.set(turnNumber, snapshot)
        }
      }
      // 缓存计数器覆盖率：没有映射的记录表示其调用的计数器未知；
      // 这只会让它覆盖的窗口显示为 "—"。
      if (!isPlainObject(rec.cacheDays) || !isPlainObject(rec.cacheTurns)) {
        for (const [day, bucket] of Object.entries(rec.days)) {
          this.cacheUnknownDays.set(day, (this.cacheUnknownDays.get(day) ?? 0) + bucket.calls)
        }
        if (id !== '') {
          this.cacheUnknownSessions.set(id, (this.cacheUnknownSessions.get(id) ?? 0) + rec.totals.calls)
          let unknownTurns = this.cacheUnknownTurns.get(id)
          for (const [turn, bucket] of Object.entries(rec.turns ?? {})) {
            if (unknownTurns === undefined) this.cacheUnknownTurns.set(id, (unknownTurns = new Map()))
            const turnNumber = Number(turn)
            unknownTurns.set(turnNumber, (unknownTurns.get(turnNumber) ?? 0) + bucket.calls)
          }
        }
        continue
      }
      let recordCacheCalls = 0
      for (const [day, count] of Object.entries(rec.cacheDays)) {
        if (!Number.isFinite(count) || count <= 0) continue
        this.cacheDays.set(day, (this.cacheDays.get(day) ?? 0) + count)
        recordCacheCalls += count
      }
      if (id !== '') {
        this.cacheSessions.set(id, (this.cacheSessions.get(id) ?? 0) + recordCacheCalls)
        let turns = this.cacheTurns.get(id)
        for (const [turn, count] of Object.entries(rec.cacheTurns)) {
          if (!Number.isFinite(count) || count <= 0) continue
          if (turns === undefined) this.cacheTurns.set(id, (turns = new Map()))
          const turnNumber = Number(turn)
          turns.set(turnNumber, (turns.get(turnNumber) ?? 0) + count)
        }
      }
      this.allCacheCalls += recordCacheCalls
    }
    this.allCalls = totalCalls(this.days)
    const fileSeq = this.#fileSeq()
    for (const [id, list] of this.pending) {
      const offset = fileSeq.get(id) ?? -1
      const kept = []
      // 没有日志位置的缓存条目永远无法与文件匹配。
      const usable = list.filter((entry) => Number.isInteger(entry.seq) && entry.seq >= 0)
      for (const entry of usable) {
        // 文件已经包含这次调用：上方的记录已经计入了它。
        if (entry.seq <= offset) continue
        kept.push(entry)
        const day = dayKey(entry.time)
        const target = this.days.get(day) ?? this.days.set(day, emptyTotals()).get(day)
        addTotals(target, entry.totals)
        const session = this.sessions.get(id) ?? this.sessions.set(id, emptyTotals()).get(id)
        addTotals(session, entry.totals)
        if (entry.model !== '') {
          let byModel = this.modelsByDay.get(day)
          if (byModel === undefined) this.modelsByDay.set(day, (byModel = new Map()))
          const key = modelKey(entry.provider, entry.model)
          byModel.set(key, (byModel.get(key) ?? 0) + totalTokens(entry.totals))
        }
        if (Number.isInteger(entry.turn)) {
          const turns = this.sessionTurns.get(id) ?? this.sessionTurns.set(id, new Map()).get(id)
          const bucket = turns.get(entry.turn) ?? turns.set(entry.turn, emptyTotals()).get(entry.turn)
          addTotals(bucket, entry.totals)
          const prompt = entry.totals.input + entry.totals.cached + entry.totals.cacheWrite
          if (prompt > 0) {
            const contexts = this.sessionTurnContexts.get(id) ?? this.sessionTurnContexts.set(id, new Map()).get(id)
            const known = contexts.get(entry.turn)
            if (known === undefined || entry.seq > known.seq) {
              contexts.set(entry.turn, {
                prompt,
                cached: entry.totals.cached,
                uncached: entry.totals.input + entry.totals.cacheWrite,
                cacheKnown: entry.cacheCounters === true,
                seq: entry.seq,
                time: entry.time,
              })
            }
          }
        }
        if (entry.cacheCounters === true) {
          this.cacheDays.set(day, (this.cacheDays.get(day) ?? 0) + 1)
          if (id !== '') this.cacheSessions.set(id, (this.cacheSessions.get(id) ?? 0) + 1)
          if (Number.isInteger(entry.turn) && id !== '') {
            let turns = this.cacheTurns.get(id)
            if (turns === undefined) this.cacheTurns.set(id, (turns = new Map()))
            turns.set(entry.turn, (turns.get(entry.turn) ?? 0) + 1)
          }
        }
      }
      if (kept.length === 0) this.pending.delete(id)
      else this.pending.set(id, kept)
    }
    this.allCalls = totalCalls(this.days)
    this.allCacheCalls = [...this.cacheDays.values()].reduce((sum, count) => sum + count, 0)
  }

  #emit() {
    if (this.disposed) return
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // 一个订阅者出错不影响其他订阅者
      }
    }
  }

  // ── 持久化 ───────────────────────────────────────────────────────────

  #readCache() {
    let damaged = false
    let denied = false
    for (const file of [this.file, `${this.file}.bak`]) {
      const result = this.#readCacheFile(file)
      if (result.unreadable === true) {
        // 另一个用户（root 与应用 uid）拥有该缓存：这不是损坏，但历史
        // 对我们不可用，我们不得覆盖对方的文件。
        denied = true
        continue
      }
      if (result.raw === undefined) {
        if (fs.existsSync(file)) damaged = true
        continue
      }
      try {
        return { data: JSON.parse(result.raw), damaged: damaged || file.endsWith('.bak'), denied: false }
      } catch {
        damaged = true
      }
    }
    return { data: undefined, damaged, denied }
  }

  #load() {
    try {
      if (!this.#cacheInsideHome()) {
        this.cacheDamaged = true
        return
      }
      const { data, damaged, denied } = this.#readCache()
      this.cacheDamaged = damaged
      this.cacheDenied = denied
      this.cacheDropped = 0
      // 通过不跟随符号链接的描述符收紧目录权限，而不是通过路径。
      try {
        const fd = fs.openSync(this.dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
        try { if (fs.fstatSync(fd).isDirectory()) fs.fchmodSync(fd, 0o700) } finally { fs.closeSync(fd) }
      } catch { /* 尽力而为 */ }
      // 文件在 #readCacheFile 中通过已验证、不跟随符号链接的描述符收紧权限。
      // v6/v7 缓存仍是有效历史；它们的记录会通过下面的默认值
      // 以及重新读取磁盘上仍存在的日志来获得新字段。
      if (!isPlainObject(data)) return
      if (![INDEX_VERSION, 9, 8, 7, 6].includes(data?.v)) return
      if (!isPlainObject(data.files)) return
      for (const [file, rec] of Object.entries(data.files)) {
        if (!isPlainObject(rec)) {
          this.cacheDropped += 1
          continue
        }
        // 丢失日期映射的记录不是可挽救的历史。
        if (rec.days !== undefined && !isPlainObject(rec.days)) {
          this.cacheDropped += 1
          continue
        }
        const days = {}
        let damaged = false
        for (const [day, bucket] of Object.entries(isPlainObject(rec.days) ? rec.days : {})) {
          const clean = isDayKey(day) ? sanitizeBucket(bucket) : undefined
          if (clean === undefined) damaged = true
          else days[day] = clean
        }
        if (damaged) {
          this.cacheDropped += 1
          continue
        }
        const models = {}
        for (const [day, byModel] of Object.entries(isPlainObject(rec.models) ? rec.models : {})) {
          if (!isPlainObject(byModel)) continue
          const clean = {}
          for (const [key, value] of Object.entries(byModel)) if (Number.isFinite(value) && value > 0) clean[key] = value
          if (Object.keys(clean).length > 0) models[day] = clean
        }
        const turns = {}
        for (const [turn, bucket] of Object.entries(isPlainObject(rec.turns) ? rec.turns : {})) {
          const clean = sanitizeBucket(bucket)
          if (clean !== undefined) turns[turn] = clean
        }
        const turnContexts = {}
        for (const [turn, snapshot] of Object.entries(isPlainObject(rec.turnContexts) ? rec.turnContexts : {})) {
          if (!/^(0|[1-9]\d*)$/.test(turn)) continue
          const clean = sanitizeTurnContext(snapshot)
          if (clean !== undefined) turnContexts[turn] = clean
        }
        // 覆盖率映射是可选的：在它们之前写入的缓存视为 "未知"，
        // 这能让命中率保持诚实，并强制重读当前存在的日志。
        // 它们的值不可信，所以只保留有限的正计数。
        const sanitizeCoverage = (value) => {
          if (!isPlainObject(value)) return null
          const clean = {}
          for (const [key, count] of Object.entries(value)) if (Number.isFinite(count) && count > 0) clean[key] = count
          return clean
        }
        const cacheDays = sanitizeCoverage(rec.cacheDays)
        const cacheTurns = sanitizeCoverage(rec.cacheTurns)
        const restored = {
          ...emptyRecord(),
          id: typeof rec.id === 'string' ? rec.id : '',
          origin: typeof rec.origin === 'string' ? rec.origin : '',
          createdAt: Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
          days,
          models,
          turns,
          turnContexts,
          cacheDays,
          cacheTurns,
          isSeeded: rec.isSeeded === true,
          partial: rec.partial === true,
          inheritedCut: Number.isInteger(rec.inheritedCut) ? rec.inheritedCut : -1,
          cacheSeen: rec.cacheSeen === true,
          lastSeq: Number.isInteger(rec.lastSeq) ? rec.lastSeq : -1,
          lastTime: Number.isFinite(rec.lastTime) ? rec.lastTime : 0,
          mtimeMs: Number.isFinite(rec.mtimeMs) ? rec.mtimeMs : 0,
          size: Number.isFinite(rec.size) ? rec.size : 0,
          ctimeMs: Number.isFinite(rec.ctimeMs) ? rec.ctimeMs : -1,
          tzOffset: data.v === INDEX_VERSION && Number.isFinite(rec.tzOffset) ? rec.tzOffset : NO_TZ,
          // 别名是扫描时的细节，永远不会从磁盘恢复。
          missing: rec.missing === true,
        }
        restored.totals = emptyTotals()
        for (const bucket of Object.values(days)) addTotals(restored.totals, bucket)
        // 旧缓存没有每轮快照时标记为未就绪，让扫描重读日志补全。
        if (!isPlainObject(rec.turnContexts)) delete restored.turnContexts
        this.records.set(file, restored)
      }
      // 重启前保存的实时调用：如果没有它们的日志，它们就是这些调用
      // 唯一的记录，因此不得在重新加载时消失。
      if (data.v >= 7 && typeof data.pending === 'object' && data.pending !== null) {
        for (const [id, list] of Object.entries(data.pending)) {
          if (!Array.isArray(list)) continue
          const entries = []
          for (const entry of list) {
            if (entry === null || typeof entry !== 'object') continue
            if (!Number.isInteger(entry.seq) || entry.seq < 0 || !usableTime(entry.time)) continue
            const totals = sanitizeBucket(entry.totals)
            if (totals === undefined || totals.calls < 1) continue
            entries.push({
              seq: entry.seq,
              time: entry.time,
              totals,
              model: typeof entry.model === 'string' ? entry.model : '',
              provider: typeof entry.provider === 'string' ? entry.provider : '',
              turn: Number.isInteger(entry.turn) ? entry.turn : undefined,
              step: Number.isInteger(entry.step) ? entry.step : undefined,
              cacheCounters: entry.cacheCounters === true,
            })
          }
          if (entries.length > 0) this.pending.set(id, entries)
        }
      }
      this.loaded = true
      this.#dedupeSessions()
      this.#rebuild()
    } catch {
      // 没有缓存或缓存坏了：当作第一次运行，等 refresh() 扫盘。
    }
  }

  /** 缓存只是一种便利，绝不是写到 `$DSH_HOME` 之外的方式。 */
  #cacheInsideHome() {
    if (isPseudoFsPath(this.home) || isPseudoFsPath(this.dir)) return false
    try {
      const homeReal = fs.realpathSync(this.home)
      let dirReal
      try {
        dirReal = fs.realpathSync(this.dir)
      } catch {
        return true // 尚未创建：下面的 mkdir 会创建真实目录
      }
      return dirReal === homeReal || dirReal.startsWith(homeReal + path.sep)
    } catch {
      return false
    }
  }

  #scheduleSave() {
    if (this.disposed) return
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      this.#save()
    }, SAVE_DEBOUNCE_MS)
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref()
  }

  /**
   * 逐步创建 `home/cache/dsh-ran-scope-usage`。永远不要对
   * 任意路径执行 `mkdir -p`：Node 的递归 mkdir 在伪
   * 文件系统（/proc、/sys、/dev）上会挂住事件循环，而且插件不得创建 `$DSH_HOME`。
   */
  #ensureCacheDir() {
    if (isPseudoFsPath(this.dir) || isPseudoFsPath(this.home)) return false
    const targets = [path.join(this.home, 'cache'), this.dir]
    for (const target of targets) {
      let st
      try {
        st = fs.statSync(target)
      } catch {
        st = undefined
      }
      if (st !== undefined) {
        if (!st.isDirectory()) return false
        continue
      }
      try {
        fs.mkdirSync(target, { mode: 0o700 })
      } catch (error) {
        if (error?.code !== 'EEXIST') return false
      }
      try {
        if (!fs.statSync(target).isDirectory()) return false
      } catch {
        return false
      }
    }
    return true
  }

  #save() {
    try {
      // 绝不要覆盖我们读不了的缓存（它属于另一个用户）。
      if (this.cacheDenied) return
      if (!this.#cacheInsideHome()) return
      if (!this.#ensureCacheDir()) return
      if (!this.#cacheInsideHome()) return
      const files = {}
      // 别名是在扫描时推导的；写进去会在降级到不认识该标记的
      // 旧版本时造成重复计数。
      for (const [file, rec] of this.records) if (rec.alias !== true) files[file] = rec
      const pending = {}
      for (const [id, list] of this.pending) if (list.length > 0) pending[id] = list
      const body = JSON.stringify({ v: INDEX_VERSION, files, pending })
      const tmp = `${this.file}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`
      let created = false
      try {
        // 把新快照写入临时文件并在动
        // 实时缓存前 fsync，这样崩溃永远不会留下写了一半的 index.json。
        const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
        created = true
        try {
          fs.writeSync(fd, body)
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        // 保留上一份缓存作为回退，但仅当它仍然能解析：
        // 损坏的主文件不得替换完好的 .bak。
        try {
          // #readCacheFile 会拒绝 FIFO/符号链接/超大文件而不阻塞。
          const current = this.#readCacheFile(this.file)
          if (typeof current.raw === 'string') {
            JSON.parse(current.raw)
            fs.renameSync(this.file, `${this.file}.bak`)
          }
        } catch {
          // 主文件不可读/损坏：保持现有 .bak 不动（尽力而为）
        }
        fs.renameSync(tmp, this.file)
      } catch (error) {
        if (created) try { fs.unlinkSync(tmp) } catch { /* 没有需要清理的内容 */ }
        throw error
      }
      // 新建的临时文件已经具有私有权限。
      // 现在磁盘上的缓存是一份健康快照：来自 .bak 的回退（或
      // 损坏的主文件）不得让面板在整个进程期间持续发出警告。
      this.cacheDamaged = false
    } catch {
      // 缓存写不进去不影响读数
    }
  }
}
