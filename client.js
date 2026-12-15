// 蓝镜 DSH 网页端看板：左侧入口 + 全页数据面板。
(() => {
  const ID = 'dsh-ran-scope'

  const CSS = `
.ran-scope-page {
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
  padding: 24px 28px 48px;
  color: var(--dsw-alias-label-primary, #1f2937);
  background:
    radial-gradient(900px 420px at 8% -8%, rgba(59, 130, 246, .13), transparent 62%),
    var(--dsw-alias-bg-base, #ffffff);
  font-family: var(--dsw-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
}
.ran-scope-inner { max-width: 1180px; margin: 0 auto; }
.ran-scope-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 18px; }
.ran-scope-brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
.ran-scope-logo {
  width: 42px; height: 42px; flex: none; display: grid; place-items: center;
  border: 1px solid rgba(96, 165, 250, .38); border-radius: 13px; color: #2563eb;
  background: linear-gradient(145deg, rgba(59, 130, 246, .2), rgba(14, 165, 233, .08));
  box-shadow: 0 8px 22px -14px rgba(37, 99, 235, .85);
}
.ran-scope-title { margin: 0; font-size: 23px; line-height: 28px; letter-spacing: .02em; }
.ran-scope-subtitle { margin: 3px 0 0; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 12px; }
.ran-scope-actions { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 10px; }
.ran-scope-updated { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 11px; white-space: nowrap; }
.ran-scope-button {
  border: 1px solid var(--dsw-alias-border-l2, #dbe2ee); border-radius: 9px; padding: 6px 11px;
  color: var(--dsw-alias-label-primary, #1f2937); background: var(--dsw-alias-card-fill, rgba(255, 255, 255, .65));
  font: inherit; font-size: 12px; cursor: pointer;
  transition: border-color .16s ease, background .16s ease, color .16s ease;
}
.ran-scope-button:hover { border-color: rgba(59, 130, 246, .6); color: #2563eb; }
.ran-scope-button:disabled { opacity: .55; cursor: default; }
.ran-scope-error {
  margin: 0 0 14px; padding: 10px 12px; border: 1px solid rgba(239, 68, 68, .35);
  border-radius: 10px; color: #b91c1c; background: rgba(239, 68, 68, .08); font-size: 12px;
}
.ran-scope-stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 14px; }
.ran-scope-card {
  min-width: 0; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb);
  border-radius: 14px; padding: 15px;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-card-fill, #f8fafc));
  box-shadow: 0 1px 2px rgba(15, 23, 42, .04);
}
.ran-stat-card { position: relative; overflow: hidden; }
.ran-stat-card::after {
  content: ""; position: absolute; inset: 0 0 auto auto; width: 72px; height: 72px; border-radius: 50%;
  background: radial-gradient(circle, rgba(59, 130, 246, .15), transparent 68%); pointer-events: none;
}
.ran-stat-title { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 12px; font-weight: 600; letter-spacing: .04em; }
.ran-stat-value { margin: 8px 0 7px; color: #2563eb; font-size: 25px; line-height: 30px; font-weight: 700; font-variant-numeric: tabular-nums; }
.ran-stat-unit { margin-left: 4px; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 11px; font-weight: 500; }
.ran-stat-meta { color: var(--dsw-alias-label-secondary, #4b5563); font-size: 12px; line-height: 19px; }
.ran-scope-grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap: 14px; margin-bottom: 14px; }
.ran-scope-main-grid { display: grid; grid-template-columns: minmax(230px, .78fr) minmax(0, 2.1fr); gap: 14px; align-items: start; }
.ran-scope-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
.ran-scope-card-title { font-size: 14px; line-height: 20px; font-weight: 650; }
.ran-muted { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 12px; line-height: 18px; }
.ran-chart {
  display: flex; box-sizing: border-box; height: 186px; gap: 8px; padding: 8px 2px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1, #e8edf5);
}
.ran-chart-col { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 6px; height: 100%; }
.ran-chart-value { min-height: 15px; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 10px; white-space: nowrap; }
.ran-chart-track { width: 100%; flex: 1; display: flex; align-items: flex-end; justify-content: center; min-height: 0; }
.ran-chart-bar {
  width: min(30px, 72%); min-height: 2px; border-radius: 7px 7px 2px 2px;
  background: linear-gradient(180deg, #60a5fa, #2563eb); box-shadow: 0 -2px 10px rgba(59, 130, 246, .2);
  transition: height .25s ease;
}
.ran-chart-label { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 11px; line-height: 16px; white-space: nowrap; }
.ran-table-wrap { width: 100%; overflow-x: auto; }
.ran-table { width: 100%; border-collapse: collapse; font-size: 12px; line-height: 18px; }
.ran-table th { padding: 0 0 6px; color: var(--dsw-alias-label-tertiary, #6b7280); font-weight: 500; text-align: left; white-space: nowrap; }
.ran-table td { padding: 7px 0; border-top: 1px solid var(--dsw-alias-border-l1, #eef1f6); color: var(--dsw-alias-label-secondary, #4b5563); vertical-align: top; }
.ran-table th:last-child, .ran-table td:last-child { padding-left: 10px; }
.ran-numeric th:not(:first-child), .ran-numeric td:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
.ran-session-list { display: flex; flex-direction: column; gap: 4px; max-height: 420px; overflow: auto; padding-right: 2px; }
.ran-session {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; box-sizing: border-box;
  padding: 8px 9px; border: 1px solid transparent; border-radius: 9px; color: var(--dsw-alias-label-primary, #1f2937);
  background: transparent; text-align: left; font: inherit; font-size: 12px; cursor: pointer;
}
.ran-session:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(59, 130, 246, .07)); }
.ran-session[aria-pressed="true"] { border-color: rgba(59, 130, 246, .35); background: rgba(59, 130, 246, .1); }
.ran-session-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: 11px; }
.ran-session-side { flex: none; text-align: right; }
.ran-session-tokens { display: block; color: #2563eb; font-weight: 650; font-variant-numeric: tabular-nums; }
.ran-session-meta { display: block; margin-top: 2px; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 10px; }
.ran-scope-detail { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.ran-context-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.ran-context-value { font-size: 24px; line-height: 30px; font-weight: 700; font-variant-numeric: tabular-nums; }
.ran-context-percent {
  flex: none; min-width: 62px; padding: 5px 9px; border-radius: 999px; color: #2563eb;
  background: rgba(37, 99, 235, .11); text-align: center; font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums;
}
.ran-context-percent[data-tone="warn"] { color: #b45309; background: rgba(245, 158, 11, .13); }
.ran-context-percent[data-tone="bad"] { color: #be123c; background: rgba(244, 63, 94, .12); }
.ran-progress { height: 9px; margin: 13px 0 7px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-border-l1, #e8edf5); }
.ran-progress-fill { height: 100%; min-width: 2px; border-radius: inherit; background: linear-gradient(90deg, #38bdf8, #2563eb); transition: width .25s ease; }
.ran-progress-fill[data-tone="warn"] { background: linear-gradient(90deg, #fbbf24, #f97316); }
.ran-progress-fill[data-tone="bad"] { background: linear-gradient(90deg, #fb7185, #e11d48); }
.ran-scope-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
.ran-cost-total { margin: 2px 0 10px; color: #b45309; font-size: 22px; line-height: 28px; font-weight: 700; font-variant-numeric: tabular-nums; }
.ran-compact-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
.ran-compact-stat { padding: 8px 9px; border: 1px solid var(--dsw-alias-border-l1, #e8edf5); border-radius: 9px; background: rgba(59, 130, 246, .04); }
.ran-compact-stat b { display: block; margin-top: 3px; color: #2563eb; font-size: 17px; line-height: 22px; font-variant-numeric: tabular-nums; }
.ran-compact-list { display: flex; flex-direction: column; gap: 6px; }
.ran-compact-item { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px; padding-top: 7px; border-top: 1px solid var(--dsw-alias-border-l1, #eef1f6); font-size: 12px; }
.ran-empty { padding: 14px 2px; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 12px; line-height: 19px; }
.ran-scope-note { margin-top: 13px; padding: 9px 11px; border-left: 3px solid rgba(59, 130, 246, .5); border-radius: 0 8px 8px 0; color: var(--dsw-alias-label-tertiary, #6b7280); background: rgba(59, 130, 246, .045); font-size: 11px; line-height: 18px; }
.ran-current-link { border: 0; padding: 0; color: #2563eb; background: transparent; font: inherit; font-size: 11px; cursor: pointer; }
.ran-current-link:hover { text-decoration: underline; }
.ran-scope-loading { padding: 42px 0; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 13px; text-align: center; }
@media (max-width: 900px) {
  .ran-scope-page { padding: 18px 16px 36px; }
  .ran-scope-grid, .ran-scope-main-grid { grid-template-columns: 1fr; }
  .ran-scope-header { align-items: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .ran-chart-bar, .ran-progress-fill, .ran-scope-button { transition: none; }
}
`

  window.__ModuleLoader__.load({
    id: ID,
    factory: (require) => {
      const module = { exports: {} }
      const React = require('react')
      const h = React.createElement

      function compactNumber(value) {
        const n = Number(value)
        if (!Number.isFinite(n) || n < 0) return '—'
        if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
        if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
        if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
        return String(Math.round(n))
      }

      function formatTime(ms) {
        const n = Number(ms)
        if (!Number.isFinite(n) || n <= 0) return '—'
        const d = new Date(n)
        const p = (v) => String(v).padStart(2, '0')
        return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
      }

      function rowTable(columns, rows, numeric = false, emptyText = '—') {
        const list = Array.isArray(rows) ? rows : []
        if (list.length === 0) return h('div', { className: 'ran-empty' }, emptyText)
        const bodyRows = list.map((row, rowIndex) => {
          const cells = Array.isArray(row) ? row : [row]
          return h('tr', { key: rowIndex }, cells.map((cell, cellIndex) => h('td', { key: cellIndex },
            cell === undefined || cell === null || cell === '' ? '—' : String(cell))))
        })
        return h('div', { className: 'ran-table-wrap' },
          h('table', { className: `ran-table${numeric ? ' ran-numeric' : ''}` },
            h('thead', null, h('tr', null, columns.map((col, index) => h('th', { key: index }, col)))),
            h('tbody', null, bodyRows)
          )
        )
      }

      function panel(title, subtitle, children, className = '') {
        return h('section', { className: `ran-scope-card ${className}`.trim() },
          h('div', { className: 'ran-scope-card-head' },
            h('div', { className: 'ran-scope-card-title' }, title),
            subtitle ? h('div', { className: 'ran-muted' }, subtitle) : null),
          children)
      }

      function statCard(title, data) {
        const item = data || {}
        return h('div', { className: 'ran-scope-card ran-stat-card' },
          h('div', { className: 'ran-stat-title' }, title),
          h('div', { className: 'ran-stat-value' },
            item.total ?? '—',
            h('span', { className: 'ran-stat-unit' }, 'tokens')),
          h('div', { className: 'ran-stat-meta' }, `缓存命中 ${item.hit ?? '—'} · 调用 ${item.calls ?? '—'}`),
          h('div', { className: 'ran-stat-meta' }, `输入合计 ${item.inputTotal ?? '—'} · 输出 ${item.output ?? '—'}`))
      }

      function tokenChart(chart) {
        const labels = Array.isArray(chart?.labels) ? chart.labels : []
        const values = Array.isArray(chart?.values) ? chart.values.map((v) => Number(v) || 0) : []
        const max = Math.max(1, ...values)
        if (values.length === 0) return h('div', { className: 'ran-empty' }, '暂无每日用量')
        return h('div', { className: 'ran-chart', role: 'img', 'aria-label': '近 7 天 Token 用量柱状图' },
          values.map((value, index) => {
            const height = value > 0 ? Math.max(4, Math.round((value / max) * 100)) : 0
            return h('div', { className: 'ran-chart-col', key: index, title: `${labels[index] || ''} · ${value.toLocaleString()} tokens` },
              h('div', { className: 'ran-chart-value' }, value > 0 ? compactNumber(value) : ''),
              h('div', { className: 'ran-chart-track' },
                h('div', { className: 'ran-chart-bar', style: { height: `${height}%` } })),
              h('div', { className: 'ran-chart-label' }, labels[index] || ''))
          }))
      }

      function compactRows(rows) {
        const list = Array.isArray(rows) ? rows : []
        if (list.length === 0) return h('div', { className: 'ran-empty' }, '暂无压缩记录')
        return h('div', { className: 'ran-compact-list' }, list.map((item, index) => {
          if (item && typeof item === 'object') {
            return h('div', { className: 'ran-compact-item', key: index },
              h('span', null, item.title || '—'),
              item.subtitle ? h('span', { className: 'ran-muted' }, item.subtitle) : null,
              item.trailing ? h('span', { className: 'ran-muted' }, item.trailing) : null)
          }
          return h('div', { className: 'ran-compact-item', key: index }, String(item))
        }))
      }

      function contextDetail(context, usage, sessionId) {
        const turnTable = panel('每轮上下文与缓存', '最近 50 轮', rowTable(
          ['轮次', '上下文', '缓存命中', '未命中'], usage?.turnRows, true, '暂无逐轮数据'))
        if (!context) {
          return h(React.Fragment, null,
            panel('会话上下文', '当前会话', h('div', { className: 'ran-empty' }, '该会话暂无上下文分析结果。')),
            turnTable)
        }
        if (context.ok !== true) {
          return h(React.Fragment, null,
            panel('会话上下文', '当前会话', h('div', { className: 'ran-empty' }, '该会话暂无可分析的模型上下文。')),
            turnTable)
        }
        const ctx = context.context || {}
        const rawRatio = Number(ctx.value) / Number(ctx.max)
        const ratio = Number.isFinite(rawRatio) ? Math.max(0, Math.min(100, rawRatio * 100)) : 0
        const cost = context.cost || {}
        const compact = context.compact || {}
        const sessionUsage = usage?.session
        const contextCard = panel('上下文占用', sessionId,
          h('div', { className: 'ran-context-top' },
            h('div', null,
              h('div', { className: 'ran-context-value' }, ctx.usedPair || '—'),
              h('div', { className: 'ran-muted' }, `${ctx.percentLabel || ''} · ${ctx.windowText || ''}`)),
            h('div', { className: 'ran-context-percent', 'data-tone': ctx.tone || 'info' }, ctx.percent || '—')),
          h('div', { className: 'ran-progress' },
            h('div', { className: 'ran-progress-fill', 'data-tone': ctx.tone || 'info', style: { width: `${ratio}%` } })),
          h('div', { className: 'ran-muted' }, ctx.caption || ''),
          sessionUsage ? h('div', { className: 'ran-scope-note' },
            `本会话累计 ${sessionUsage.total || '—'} tokens · 缓存命中 ${sessionUsage.hit || '—'} · 调用 ${sessionUsage.calls || '—'} 次`) : null)
        const compositionCard = panel('上下文构成', `${context.contextRows?.length || 0} 项`,
          rowTable(['构成', 'Token', '占比'], context.contextRows, true, '暂无构成数据'))
        const tokenCard = panel('Token 明细', '当前会话', rowTable(['项目', '数值'], context.tokenRows, true))
        const outputCard = panel('输出构成', '当前会话', rowTable(['项目', '数值'], context.outputRows, true))
        const costCard = panel('费用估算', cost.caption || '按峰谷价估算',
          h('div', { className: 'ran-cost-total' }, cost.totalText || '—'),
          rowTable(['成本项', 'Token', '费用'], cost.rows, true),
          rowTable(['项目', '数值'], cost.summaryRows, true),
          rowTable(['账号', 'Token', '费用'], cost.accountRows, true),
          rowTable(['模型', 'Token', '费用'], cost.modelRows, true))
        const compactCard = panel('历史压缩', `模式 ${compact.mode === 'official' ? '官方 /compact' : '蓝镜 ctx-wrapup'}`,
          h('div', { className: 'ran-compact-stats' },
            h('div', { className: 'ran-compact-stat' }, h('div', { className: 'ran-muted' }, '次数'), h('b', null, compact.count || '—')),
            h('div', { className: 'ran-compact-stat' }, h('div', { className: 'ran-muted' }, '释放'), h('b', null, compact.released || '—')),
            h('div', { className: 'ran-compact-stat' }, h('div', { className: 'ran-muted' }, '摘要占用'), h('b', null, compact.current || '—'))),
          h('div', { className: 'ran-muted' }, `最近一次：${compact.last || '—'}`),
          compactRows(compact.rows))
        return h(React.Fragment, null,
          contextCard, compositionCard,
          h('div', { className: 'ran-scope-two-col' }, tokenCard, outputCard),
          h('div', { className: 'ran-scope-two-col' }, costCard, compactCard),
          turnTable)
      }

      function RanScopeIcon({ size = 18 }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
        },
        h('defs', null,
          h('linearGradient', { id: 'ran-scope-grad', x1: '3', y1: '3', x2: '21', y2: '21', gradientUnits: 'userSpaceOnUse' },
            h('stop', { stopColor: '#60a5fa' }),
            h('stop', { offset: '1', stopColor: '#2563eb' }))),
        h('rect', { x: '3', y: '4', width: '18', height: '16', rx: '4', stroke: 'url(#ran-scope-grad)', strokeWidth: '1.6' }),
        h('path', { d: 'M8 15V11M12 15V8M16 15V12', stroke: 'url(#ran-scope-grad)', strokeWidth: '2', strokeLinecap: 'round' }))
      }

      function RanScopePage(props) {
        const useMounted = typeof props.useMounted === 'function' ? props.useMounted : null
        const mounted = useMounted ? useMounted((value) => value) : null
        const manualRef = React.useRef(false)
        const [sessionId, setSessionId] = React.useState(() => mounted || '')
        const [data, setData] = React.useState(null)
        const [loading, setLoading] = React.useState(false)
        const [error, setError] = React.useState('')

        React.useEffect(() => {
          if (mounted && !manualRef.current && sessionId !== mounted) setSessionId(mounted)
        }, [mounted, sessionId])

        const load = React.useCallback(async (force = false) => {
          setLoading(true)
          setError('')
          try {
            const query = new URLSearchParams()
            if (sessionId) query.set('sessionId', sessionId)
            if (force) query.set('refresh', '1')
            const suffix = query.toString()
            const response = await fetch(`/api/dsh-ran-scope/dashboard${suffix ? `?${suffix}` : ''}`, {
              credentials: 'same-origin', cache: 'no-store',
            })
            const body = await response.json().catch(() => null)
            if (!response.ok || !body || body.ok !== true) throw new Error(body?.error || `HTTP ${response.status}`)
            setData(body)
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason))
          } finally {
            setLoading(false)
          }
        }, [sessionId])

        React.useEffect(() => { void load(false) }, [load])
        React.useEffect(() => {
          const timer = setInterval(() => {
            if (typeof document === 'undefined' || !document.hidden) void load(false)
          }, 60000)
          return () => clearInterval(timer)
        }, [load])

        const usage = data?.usage || null
        const sessions = Array.isArray(data?.sessions) ? data.sessions : []
        const selected = sessionId || ''
        const selectSession = (id) => { manualRef.current = true; setSessionId(id) }
        const useCurrent = () => { manualRef.current = false; if (mounted) setSessionId(mounted) }

        const header = h('header', { className: 'ran-scope-header' },
          h('div', { className: 'ran-scope-brand' },
            h('div', { className: 'ran-scope-logo' }, h(RanScopeIcon, { size: 25 })),
            h('div', null,
              h('h1', { className: 'ran-scope-title' }, '蓝镜'),
              h('p', { className: 'ran-scope-subtitle' }, '上下文、缓存命中、压缩与 Token 用量看板'))),
          h('div', { className: 'ran-scope-actions' },
            h('span', { className: 'ran-scope-updated' }, usage?.updated || '正在读取…'),
            loading ? h('span', { className: 'ran-scope-updated' }, '刷新中…') : null,
            h('button', { className: 'ran-scope-button', type: 'button', onClick: () => { void load(true) }, disabled: loading }, '刷新')))

        const stats = h('div', { className: 'ran-scope-stat-grid' },
          statCard('累计用量', usage?.all),
          statCard('今日', usage?.today),
          statCard('近 7 天', usage?.week),
          statCard('近 30 天', usage?.month))

        const charts = h('div', { className: 'ran-scope-grid' },
          panel('近 7 天 Token 用量', '按天汇总', tokenChart(usage?.chart)),
          panel('今日模型用量', usage?.updated || '', rowTable(['模型', '来源', 'Token'], usage?.modelRows, true, '今日暂无模型用量')))

        const sessionButtons = sessions.map((item) => h('button', {
          key: item.id, type: 'button', className: 'ran-session', 'aria-pressed': item.id === selected,
          onClick: () => selectSession(item.id),
        },
        h('span', { className: 'ran-session-name', title: item.id }, item.label || item.id),
        h('span', { className: 'ran-session-side' },
          h('span', { className: 'ran-session-tokens' }, item.tokensText || '—'),
          h('span', { className: 'ran-session-meta' }, `${item.calls || 0} 次 · ${formatTime(item.lastTime)}`))))

        const sessionsPanel = panel('最近会话', `${sessions.length} 个会话`,
          sessions.length === 0
            ? h('div', { className: 'ran-empty' }, '暂无会话记录，先用蓝镜聊一轮吧。')
            : h('div', { className: 'ran-session-list' }, sessionButtons))

        let statusNode
        if (!selected) {
          statusNode = h('div', { className: 'ran-empty' }, '选择一个会话，查看它的上下文占用、Token 成本与每轮缓存命中。')
        } else if (mounted && selected !== mounted) {
          statusNode = h('button', { className: 'ran-current-link', type: 'button', onClick: useCurrent }, '回到当前会话')
        } else {
          statusNode = h('div', { className: 'ran-muted' }, mounted === selected ? '正在查看当前对话' : '从左侧选择一个会话')
        }
        const detailPanel = panel('会话详情',
          selected ? `当前选择：${selected.length > 28 ? `…${selected.slice(-27)}` : selected}` : '未选择会话',
          statusNode)
        const detail = h('div', { className: 'ran-scope-detail' },
          detailPanel,
          selected ? contextDetail(data.context, usage, selected) : null,
          data.contextError ? h('div', { className: 'ran-empty' }, `上下文尚未生成：${data.contextError}`) : null,
          usage?.historyNote || usage?.lastVerify
            ? h('div', { className: 'ran-scope-note' }, [usage.historyNote, usage.lastVerify].filter(Boolean).join(' · '))
            : null)
        const mainGrid = h('div', { className: 'ran-scope-main-grid' }, sessionsPanel, detail)
        const content = data
          ? h(React.Fragment, null, stats, charts, mainGrid)
          : (error ? null : h('div', { className: 'ran-scope-loading' }, '正在读取蓝镜数据…'))
        return h('div', { className: 'ran-scope-page' },
          h('style', null, CSS),
          h('div', { className: 'ran-scope-inner' },
            header,
            error ? h('div', { className: 'ran-scope-error', role: 'alert' }, `读取失败：${error}`) : null,
            content))
      }

      function RanScopeIconExport(props) {
        return h(RanScopeIcon, { size: props?.size || 18 })
      }

      function apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: ID,
          inject: () => ({ hooks: { mounted: ctx.sidebarRight.mounted } }),
        }, RanScopePage))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: ID,
          order: 15,
          label: '蓝镜',
        }, RanScopeIconExport))
      }

      module.exports.apply = apply
      module.exports.inject = ['slots', 'sidebarRight']
      return module.exports
    },
  })
})()
