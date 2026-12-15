// dsh-go 原生插件：
//  - 上下文构成、费用与手动压缩
//  - 累计/今日/周月账本、回合脚注、峰谷价、用量图片、核对与复制
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { analyzeSession, compact, formatMoney, percentText, totalTokensOf } from './analyze.js'
import { buildPanelData, panelView, words } from './view.js'
import { UsageLedger } from './usage/ledger.js'
import { renderUsageImage } from './usage/render.js'
import { settlementOf } from './usage/tally.js'
import {
  imagePanelData,
  summaryText as usageSummaryText,
  turnNoteData,
  turnRowsData,
  usageData,
  usageView,
  verifyLine,
  words as usageWords,
  displayCompact,
} from './usage/view.js'
import { apply as applyMagicContext } from './magic/index.js'

export const name = 'dsh-ran-scope'

const CACHE_MS = 20_000
const CACHE_MAX = 24
const DEBOUNCE_MS = 250
const SCAN_DEBOUNCE_MS = 1500
const POLL_MS = 20_000
const IMAGE_CACHE_MAX = 8

const cacheHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')
const settingsFile = () => join(cacheHome(), 'cache', 'dsh-ran-scope', 'settings.json')
const legacySettingsFile = () => join(cacheHome(), 'cache', 'local-context-cost', 'settings.json')

/** 读取压缩模式，默认 /ctx-wrapup。 */
function loadCompactMode() {
  for (const file of [settingsFile(), legacySettingsFile()]) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      return parsed.compactMode === 'official' ? 'official' : 'wrapup'
    } catch {
      /* 尝试下一个位置 */
    }
  }
  return 'wrapup'
}

function saveCompactMode(mode) {
  try {
    const file = settingsFile()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ compactMode: mode === 'official' ? 'official' : 'wrapup' }, null, 2))
  } catch {
    /* 配置写入失败时继续使用内存中的模式 */
  }
}

function pickSessionHeader(events) {
  let header
  let contextWindow = 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (header === undefined && event?.type === 'request/header') {
      header = event.data?.header ?? event.data
    }
    if (contextWindow === 0 && event?.type === 'request/context'
      && typeof event.data?.contextWindow === 'number' && event.data.contextWindow > 0) {
      contextWindow = event.data.contextWindow
    }
    if (header !== undefined && contextWindow > 0) break
  }
  return { header, contextWindow }
}

function inheritedCutOf(events, inheritedEventCount = 0) {
  let cut = Number.isInteger(inheritedEventCount) ? inheritedEventCount : 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'session/end-seed' && events[i].data?.inherited === true) {
      cut = Math.max(cut, i + 1)
      break
    }
  }
  return cut
}

/** 网页看板按会话读取一次会话日志，生成与原生 cc-main 相同的上下文分析。 */
async function loadSessionContext(ctx, sessionId) {
  const live = ctx.get('sessions')?.get(sessionId)
  const query = ctx.get('sessionQuery')
  let events
  let surfaceEvents
  let inheritedCut
  let header
  let contextWindow
  if (query !== undefined && typeof query?.readSession === 'function') {
    const [log, surface] = await Promise.all([
      query.readSession(sessionId),
      query.readSurface(sessionId),
    ])
    events = Array.isArray(log?.events) ? log.events : []
    surfaceEvents = Array.isArray(surface?.events) ? surface.events : []
    inheritedCut = inheritedCutOf(events, log?.inheritedEventCount)
    ;({ header, contextWindow } = pickSessionHeader(events))
  } else if (live !== undefined) {
    events = await live.readEvents()
    surfaceEvents = live.surface.nodes
      .map((seq) => live.eventAt(seq))
      .filter((event) => event !== undefined)
    inheritedCut = inheritedCutOf(events, live.inheritedEventCount)
    ;({ header, contextWindow } = pickSessionHeader(events))
    if (header === undefined) header = live.requestHeader()
    if (contextWindow === 0) contextWindow = live.requestContext()?.contextWindow ?? 0
  } else {
    throw new Error('session is not available')
  }
  return analyzeSession({ events, surfaceEvents, inheritedCut, header, contextWindow })
}

function ledgerTotalTokens(totals) {
  if (!totals || typeof totals !== 'object') return 0
  return (Number(totals.input) || 0)
    + (Number(totals.cached) || 0)
    + (Number(totals.cacheWrite) || 0)
    + (Number(totals.output) || 0)
}

function recentSessionsOf(ledger) {
  const rows = []
  for (const record of ledger.records.values()) {
    if (!record || record.origin === 'subagent') continue
    const id = typeof record.id === 'string' ? record.id : ''
    if (id === '') continue
    const totals = record.totals ?? {}
    const tokens = ledgerTotalTokens(totals)
    if (tokens <= 0 && (Number(totals.calls) || 0) <= 0) continue
    rows.push({
      id,
      label: id.length > 22 ? `…${id.slice(-21)}` : id,
      tokens,
      tokensText: displayCompact(tokens),
      calls: Number.isFinite(totals.calls) ? totals.calls : 0,
      lastTime: Number.isFinite(record.lastTime) ? record.lastTime : 0,
    })
  }
  rows.sort((a, b) => b.lastTime - a.lastTime)
  return rows.slice(0, 24)
}

async function dashboardPayload(ctx, ledger, sessionId, locale, compactMode) {
  const usage = usageData(ledger, sessionId === '' ? {} : { sessionId }, locale)
  let context = null
  let contextError = ''
  if (sessionId !== '') {
    try {
      const result = await loadSessionContext(ctx, sessionId)
      context = buildPanelData(result, locale, Date.now(), compactMode)
      context.turnRows = usage.turnRows
    } catch (error) {
      contextError = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    ok: true,
    updatedAt: Date.now(),
    locale,
    compactMode,
    sessionId: sessionId === '' ? null : sessionId,
    usage,
    context,
    contextError,
    sessions: recentSessionsOf(ledger),
  }
}

export function apply(ctx, options = {}) {
  const ledger = new UsageLedger(options)
  const lastImages = new Map()
  const ledgerFeeds = new Set()
  const renderControllers = new Set()
  let pollTimer
  let scanTimer
  let disposed = false
  let compactMode = loadCompactMode()
  let magicReady = false

  const scanSoon = () => {
    if (disposed || scanTimer !== undefined) return
    scanTimer = setTimeout(() => {
      scanTimer = undefined
      void ledger.refresh()
    }, SCAN_DEBOUNCE_MS)
    if (typeof scanTimer.unref === 'function') scanTimer.unref()
  }

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  }

  const startPolling = () => {
    if (disposed || pollTimer !== undefined) return
    pollTimer = setInterval(() => void ledger.refresh(), POLL_MS)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  const rememberImage = (sessionId, image) => {
    lastImages.delete(sessionId)
    lastImages.set(sessionId, image)
    for (const key of lastImages.keys()) {
      if (lastImages.size <= IMAGE_CACHE_MAX) break
      lastImages.delete(key)
    }
  }

  const imageFor = (scope) => {
    const id = typeof scope?.sessionId === 'string' ? scope.sessionId : ''
    const image = lastImages.get(id)
    if (image === undefined) return null
    if (!existsSync(image.file)) {
      lastImages.delete(id)
      return null
    }
    return image
  }

  function ledgerFeed(scope, emit, build) {
    if (disposed) return () => {}
    const push = () => {
      if (disposed) return
      try {
        emit(build(scope))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-ran-scope: ledger feed failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const off = ledger.listen(push)
    ledgerFeeds.add(off)
    startPolling()
    push()
    void ledger.refresh()
    return () => {
      off()
      ledgerFeeds.delete(off)
      if (ledgerFeeds.size === 0) stopPolling()
    }
  }

  void ledger.refresh()

  // DSH 网页端看板：与催更姬相同，通过宿主 connection.fetch 暴露只读数据。
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: '/api/dsh-ran-scope/dashboard',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const locale = (url.searchParams.get('locale') || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh'
          const sessionId = (url.searchParams.get('sessionId') || '').trim().slice(0, 256)
          if (url.searchParams.get('refresh') === '1') await ledger.refresh()
          const payload = await dashboardPayload(scope, ledger, sessionId, locale, compactMode)
          return Response.json(payload, { headers: { 'cache-control': 'no-store' } })
        } catch (error) {
          return Response.json({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }, { status: 500, headers: { 'cache-control': 'no-store' } })
        }
      },
    }), 'dsh-ran-scope: web dashboard route')
  })

  // 每次模型调用（包括重试/失败尝试）都立即在账本中结算；
  // 周期性的文件扫描稍后按 seq 核对。
  ctx.on('session/event', (session, event) => {
    if (disposed) return
    if (event?.type === 'llm/retry-started') {
      ledger.noteRetryStarted(session?.id, event?.data?.turn, event?.data?.step)
      return
    }
    const settlement = settlementOf(event)
    if (settlement === undefined) return
    ledger.noteLive(
      session?.id,
      settlement.seq,
      settlement.time,
      settlement.totals,
      settlement.model,
      settlement.turn,
      settlement.provider,
      settlement.step,
      settlement.cacheCounters,
    )
    scanSoon()
  })

  ctx.effect(() => () => {
    disposed = true
    stopPolling()
    if (scanTimer !== undefined) clearTimeout(scanTimer)
    scanTimer = undefined
    for (const controller of renderControllers) controller.abort()
    renderControllers.clear()
    ledger.dispose()
  })

  // 移植的上下文宿主：历史摘要、工具结果回收/恢复、项目记忆、向量检索、
  // 命令、telemetry 与原生面板。保留宿主自己的压缩引擎（registerCompactionEngine: false）。
  const magicConfig = {
    enabled: true,
    registerCompactionEngine: false,
    ...(options.magic ?? {}),
  }
  ctx.inject(['tools', 'llm'], (scope) => {
    Promise.resolve(applyMagicContext(scope, magicConfig))
      .then(() => { magicReady = true })
      .catch((error) => {
        ctx.logger?.warn?.(`dsh-ran-scope: magic-context port failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  })

  ctx.inject(['dshGo'], (ctx) => {
    registerContextPanels(ctx)
    registerUsagePanels(ctx)
  })

  // ── 上下文 / 成本 / 压缩面板 ──────────────────────────────────────────

  function registerContextPanels(ctx) {
    const cache = new Map()
    const lastViewShare = new Map()

    function shareOf(result) {
      const p = result.context.parts
      const system = p.system ?? 0
      const tools = p.tools ?? 0
      const messages = Math.max(0, result.context.nextTokens - system - tools)
      return [system, tools, messages]
    }

    function remember(sessionId, revision, result) {
      cache.delete(sessionId)
      cache.set(sessionId, { revision, result, share: shareOf(result), at: Date.now() })
      while (cache.size > CACHE_MAX) {
        const oldest = cache.keys().next().value
        cache.delete(oldest)
        lastViewShare.delete(oldest)
      }
    }

    function pickLatest(events) {
      let header
      let contextWindow = 0
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (header === undefined && event?.type === 'request/header') {
          header = event.data?.header ?? event.data
        }
        if (contextWindow === 0 && event?.type === 'request/context'
          && typeof event.data?.contextWindow === 'number' && event.data.contextWindow > 0) {
          contextWindow = event.data.contextWindow
        }
        if (header !== undefined && contextWindow > 0) break
      }
      return { header, contextWindow }
    }

    function inheritedCutOf(events, inheritedEventCount = 0) {
      let cut = Number.isInteger(inheritedEventCount) ? inheritedEventCount : 0
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
          cut = Math.max(cut, i + 1)
          break
        }
      }
      return cut
    }

    async function load(sessionId) {
      const sessions = ctx.get('sessions')
      const live = sessions?.get(sessionId)
      const revision = live ? live.seq : null
      const cached = cache.get(sessionId)
      if (cached !== undefined && cached.revision === revision && Date.now() - cached.at < CACHE_MS) {
        return cached.result
      }

      let events
      let surfaceEvents
      let inheritedCut
      let header
      let contextWindow
      const query = ctx.get('sessionQuery')

      if (query !== undefined && typeof query?.readSession === 'function') {
        const [log, surface] = await Promise.all([
          query.readSession(sessionId),
          query.readSurface(sessionId),
        ])
        events = Array.isArray(log?.events) ? log.events : []
        surfaceEvents = Array.isArray(surface?.events) ? surface.events : []
        inheritedCut = inheritedCutOf(events, log?.inheritedEventCount)
        ;({ header, contextWindow } = pickLatest(events))
      } else if (live !== undefined) {
        events = await live.readEvents()
        surfaceEvents = live.surface.nodes
          .map((seq) => live.eventAt(seq))
          .filter((event) => event !== undefined)
        inheritedCut = inheritedCutOf(events, live.inheritedEventCount)
        ;({ header, contextWindow } = pickLatest(events))
        if (header === undefined) header = live.requestHeader()
        if (contextWindow === 0) contextWindow = live.requestContext()?.contextWindow ?? 0
      } else {
        throw new Error('session is not available')
      }

      const result = analyzeSession({ events, surfaceEvents, inheritedCut, header, contextWindow })
      remember(sessionId, revision, result)
      return result
    }

    function unavailableData(locale, reason) {
      const w = words(locale)
      const data = buildPanelData(null, locale)
      data.compact.mode = compactMode
      data.noteExtra = reason === 'no-session' ? w.noSession : w.readError
      return data
    }

    function summaryText(result, locale) {
      if (!result || !result.context || !result.tokens || !result.cost) return ''
      const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
      const c = result.context
      const t = result.tokens.totals
      const used = c.pressureTokens > 0 ? c.pressureTokens : c.nextTokens
      const pct = c.contextWindow > 0 ? percentText(used / c.contextWindow) : '—'
      const hit = t.input + t.cacheRead + t.cacheWrite
      const lines = en
        ? [
            `Context: ${compact(used)}${c.contextWindow > 0 ? ` / ${compact(c.contextWindow)}` : ''} (${pct})`,
            `Tokens: input ${compact(t.input)}, cache hit ${compact(t.cacheRead)}, cache write ${compact(t.cacheWrite)}, output ${compact(t.output)}, total ${compact(totalTokensOf(t))}`,
            `Cache hit rate: ${hit > 0 ? percentText(t.cacheRead / hit) : '—'}`,
            `Reasoning (${result.tokens.reasoning.approx ? 'est.' : 'reported'}): ${compact(result.tokens.reasoning.value)} · tool calls (est.): ${compact(result.tokens.toolCallTokens)}`,
            `Cost (est., peak/off-peak): ${result.cost.pricedCalls > 0 ? formatMoney(result.cost.total) : '—'} · cache savings ${result.cost.pricedCalls > 0 ? formatMoney(result.cost.savings) : '—'}`,
            `Cost by account: official ${result.cost.accounts?.official?.calls ? formatMoney(result.cost.accounts.official.cost) : '—'} · relay ${result.cost.accounts?.relay?.calls ? formatMoney(result.cost.accounts.relay.cost) : '—'}`,
            `Compactions: ${result.compaction?.count ?? 0} · released ${compact(result.compaction?.released ?? 0)} tokens`,
          ]
        : [
            `上下文：${compact(used)}${c.contextWindow > 0 ? ` / ${compact(c.contextWindow)}` : ''}（${pct}）`,
            `Token：未缓存输入 ${compact(t.input)}，缓存命中 ${compact(t.cacheRead)}，缓存写入 ${compact(t.cacheWrite)}，输出 ${compact(t.output)}，合计 ${compact(totalTokensOf(t))}`,
            `缓存命中率：${hit > 0 ? percentText(t.cacheRead / hit) : '—'}`,
            `思考（${result.tokens.reasoning.approx ? '估算' : '上报'}）：${compact(result.tokens.reasoning.value)} · 工具调用（估算）：${compact(result.tokens.toolCallTokens)}`,
            `费用（估算，峰谷价）：${result.cost.pricedCalls > 0 ? formatMoney(result.cost.total) : '—'} · 缓存节省 ${result.cost.pricedCalls > 0 ? formatMoney(result.cost.savings) : '—'}`,
            `账号费用：官方账号 ${result.cost.accounts?.official?.calls ? formatMoney(result.cost.accounts.official.cost) : '—'} · 中转站账号 ${result.cost.accounts?.relay?.calls ? formatMoney(result.cost.accounts.relay.cost) : '—'}`,
            `历史压缩：${result.compaction?.count ?? 0} 次 · 累计释放 ${compact(result.compaction?.released ?? 0)} Token`,
          ]
      return lines.join('\n')
    }

    function createFeed(scope, emit, caps) {
      const locale = caps?.locale
      const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : ''
      let stopped = false
      let timer
      let running = false
      let again = false

      const schedule = () => {
        if (stopped || timer !== undefined) return
        timer = setTimeout(() => {
          timer = undefined
          void push()
        }, DEBOUNCE_MS)
        if (typeof timer.unref === 'function') timer.unref()
      }

      const push = async () => {
        if (stopped) return
        if (running) {
          again = true
          return
        }
        running = true
        try {
          if (sessionId === '') {
            emit(unavailableData(locale, 'no-session'))
            return
          }
          const result = await load(sessionId)
          if (stopped) return
          const data = buildPanelData(result, locale, Date.now(), compactMode)
          data.turnRows = turnRowsData(ledger, sessionId)
          emit(data)
          const share = cache.get(sessionId)?.share ?? []
          const key = JSON.stringify(share)
          if (lastViewShare.get(sessionId) !== key) {
            lastViewShare.set(sessionId, key)
            setTimeout(() => {
              if (!stopped) ctx.dshGo.refresh('cc-main', scope)
            }, 0)
          }
        } catch (error) {
          if (!stopped) emit(unavailableData(locale, 'read-error'))
        } finally {
          running = false
          if (again && !stopped) {
            again = false
            schedule()
          }
        }
      }

      const off = ctx.on('session/event', (session) => {
        if (sessionId !== '' && session?.id === sessionId) schedule()
      })
      const offLedger = ledger.listen(schedule)

      if (sessionId === '') emit(unavailableData(locale, 'no-session'))
      else void push()

      return () => {
        stopped = true
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        off?.()
        offLedger?.()
      }
    }

    ctx.dshGo.panel('cc-main', {
      view: (scope, caps) => panelView(caps, cache.get(typeof scope?.sessionId === 'string' ? scope.sessionId : '')?.share),
      data: (scope, emit, caps) => createFeed(scope, emit, caps),
      actions: {
        'compact-mode': (scope, event) => {
          const w = words(event?.locale)
          const raw = event?.value !== null && typeof event?.value === 'object' ? event.value.value : event?.value
          const next = raw === 'official' ? 'official' : 'wrapup'
          compactMode = next
          saveCompactMode(next)
          return [
            { type: 'toast', text: next === 'official' ? w.modeSwitchedOfficial : w.modeSwitchedWrapup },
            { type: 'patch', id: 'cc-main', data: { compact: { mode: next } } },
          ]
        },
        compact: (scope, event) => {
          const w = words(event?.locale)
          if (event?.value?.confirmed !== true) return { toast: w.compactCancelled }
          if (compactMode === 'official') {
            return { command: 'compact', toast: w.officialStarted }
          }
          if (!magicReady) return { toast: w.compactError }
          return { command: 'ctx-wrapup', toast: w.wrapupStarted }
        },
        copy: (scope, event) => {
          const w = words(event?.locale)
          const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : ''
          const result = sessionId === '' ? undefined : cache.get(sessionId)?.result
          const text = summaryText(result, event?.locale)
          if (text === '') return { toast: w.readError }
          return { copy: text, toast: w.copied }
        },
        refresh: (scope) => {
          if (typeof scope?.sessionId === 'string') cache.delete(scope.sessionId)
          return { refresh: true }
        },
      },
    })
  }

  // ── dsh-ran-scope 风格账本面板 / strip / 回合注释 ──────────

  function registerUsagePanels(ctx) {
    const exportImage = (scope, event) => {
      const w = usageWords(event?.locale)
      const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : ''
      return {
        pending: { label: w.exportImage, timeoutMs: 60_000 },
        result: async (signal) => {
          if (disposed || signal?.aborted) return []
          const controller = new AbortController()
          const abort = () => controller.abort()
          renderControllers.add(controller)
          signal?.addEventListener('abort', abort, { once: true })
          try {
            const protectedFiles = [...lastImages.values()].map((item) => item.file).filter((file) => existsSync(file))
            const image = await renderUsageImage({
              ledger,
              scope,
              locale: event?.locale,
              outDir: options.imageDir,
              protectedFiles,
              signal: controller.signal,
            })
            if (controller.signal.aborted) {
              rmSync(image.file, { force: true })
              return []
            }
            rememberImage(sessionId, image)
            return [
              { type: 'toast', text: w.exportDone },
              { type: 'patch', id: 'cc-usage', data: imagePanelData(image, event?.locale) },
            ]
          } catch (error) {
            if (controller.signal.aborted) return []
            const message = String(error?.message || error)
            const text = message.includes('missing-python') ? w.exportNoPython : w.exportFailGeneric
            return { type: 'toast', text: text.slice(0, 40) }
          } finally {
            signal?.removeEventListener('abort', abort)
            renderControllers.delete(controller)
          }
        },
      }
    }

    ctx.dshGo.panel('cc-usage', {
      view: (scope, caps) => usageView(scope, caps),
      data: (scope, emit, caps) => ledgerFeed(scope, emit, (active) => ({
        ...usageData(ledger, active, caps?.locale),
        ...imagePanelData(imageFor(active), caps?.locale),
      })),
      actions: {
        refresh: (scope, event) => {
          const w = usageWords(event?.locale)
          return {
            pending: { label: w.refresh, timeoutMs: 15_000 },
            result: async (signal) => {
              if (signal?.aborted) return []
              await ledger.refresh()
              if (signal?.aborted) return []
              return { toast: w.refreshed }
            },
          }
        },
        export: (scope, event) => exportImage(scope, event),
        copy: (scope, event) => [
          { type: 'copy', text: usageSummaryText(ledger, scope, event?.locale) },
          { type: 'toast', text: usageWords(event?.locale).copied },
        ],
        verify: (scope, event) => {
          const w = usageWords(event?.locale)
          return {
            pending: { label: w.verify, timeoutMs: 60_000 },
            result: async (signal) => {
              try {
                if (signal?.aborted) return []
                await ledger.refresh()
                if (signal?.aborted) return []
                const recount = await ledger.recount()
                if (signal?.aborted) return []
                const line = verifyLine(ledger, recount, event?.locale)
                ledger.verifyNote = line
                return [
                  { type: 'toast', text: line },
                  { type: 'patch', id: 'cc-usage', data: { lastVerify: line } },
                ]
              } catch {
                return { type: 'toast', text: w.verifyFailGeneric }
              }
            },
          }
        },
      },
    })

    ctx.dshGo.turnNote('cc-turn', (scope, emit, caps) =>
      ledgerFeed(scope, emit, (active) => turnNoteData(ledger, active, caps?.locale)))
  }

}
