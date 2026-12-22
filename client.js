// 蓝镜 2.2 网页看板：TH-web-* 命名；压缩反馈、设置弹层、展开/导出/会话切换。
(() => {
  const ID = 'TH-web-root'
  const CSS = `
#TH-web-root.TH-web-page{box-sizing:border-box;height:100%;overflow:auto;padding:20px 24px 44px;color:var(--dsw-alias-label-primary,#1f2937);background:var(--dsw-alias-bg-base,#f8fafc);font-family:var(--dsw-font-family,system-ui,-apple-system,sans-serif)}
.TH-web-inner{max-width:1180px;margin:0 auto}
.TH-web-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.TH-web-title{margin:0;font-size:21px;font-weight:700}
.TH-web-sub{margin:3px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280)}
.TH-web-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.TH-web-btn{border:1px solid var(--dsw-alias-border-l2,#dbe2ee);border-radius:8px;padding:5px 10px;background:var(--dsw-alias-card-fill,transparent);color:inherit;font:inherit;font-size:12px;cursor:pointer;text-decoration:none;display:inline-block}
.TH-web-btn:hover{border-color:#3b82f6;color:#2563eb}
.TH-web-btn:disabled{opacity:.55;cursor:default}
.TH-web-select,.TH-web-input{border:1px solid var(--dsw-alias-border-l2,#dbe2ee);border-radius:8px;padding:5px 8px;background:var(--dsw-alias-bg-base,transparent);color:inherit;font:inherit;font-size:12px}
.TH-web-select{max-width:220px}
.TH-web-notice{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 12px;padding:8px 10px;border-radius:9px;font-size:12px;border:1px solid var(--dsw-alias-border-l2,#dbe2ee);background:var(--dsw-alias-bg-layer-1,rgba(59,130,246,.08))}
.TH-web-notice-good{border-color:rgba(34,197,94,.45);background:rgba(34,197,94,.10)}
.TH-web-notice-warn{border-color:rgba(245,158,11,.55);background:rgba(245,158,11,.12)}
.TH-web-notice-bad{border-color:rgba(239,68,68,.45);background:rgba(239,68,68,.10);color:#b91c1c}
.TH-web-settings{margin:0 0 14px;border:1px solid var(--dsw-alias-border-l2,#dbe2ee);border-radius:12px;padding:14px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04))}
.TH-web-settings h2{margin:0 0 10px;font-size:15px}
.TH-web-settings-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}
.TH-web-field{display:flex;flex-direction:column;gap:4px;font-size:12px}
.TH-web-field label{color:var(--dsw-alias-label-secondary,#4b5563)}
.TH-web-settings details{margin-top:12px}
.TH-web-settings summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563)}
.TH-web-settings-foot{display:flex;gap:8px;align-items:center;margin-top:12px;flex-wrap:wrap}
.TH-web-err{margin:0 0 12px;padding:8px 10px;border:1px solid rgba(239,68,68,.4);border-radius:9px;color:#b91c1c;background:rgba(239,68,68,.08);font-size:12px;display:flex;gap:8px;align-items:center}
.TH-web-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px}
.TH-web-card{border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:12px;padding:12px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));min-width:0}
.TH-web-label{font-size:11px;color:var(--dsw-alias-label-tertiary,#6b7280)}
.TH-web-value{font-size:20px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
.TH-web-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px}
@media(max-width:820px){.TH-web-cols{grid-template-columns:1fr}}
.TH-web-table{width:100%;border-collapse:collapse;font-size:12px}
.TH-web-table th{text-align:left;color:var(--dsw-alias-label-tertiary,#6b7280);font-weight:500;padding:0 6px 5px 0;white-space:nowrap}
.TH-web-table td{padding:5px 6px 5px 0;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6);vertical-align:top;word-break:break-word}
.TH-web-muted{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);line-height:18px}
.TH-web-chart{display:flex;align-items:flex-end;gap:6px;height:120px;padding-top:8px}
.TH-web-bar{flex:1 1 0;min-width:4px;border-radius:5px 5px 2px 2px;background:linear-gradient(180deg,#60a5fa,#2563eb);min-height:2px}
.TH-web-days{display:flex;gap:6px;margin-top:4px}.TH-web-day{flex:1 1 0;font-size:10px;text-align:center;color:var(--dsw-alias-label-tertiary,#6b7280);white-space:nowrap;overflow:hidden}
.TH-web-comp{display:flex;gap:8px;align-items:center;padding:5px 0;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6);font-size:12px}
.TH-web-comp:first-child{border-top:0}
.TH-web-comp-main{flex:1 1 auto;min-width:0}.TH-web-comp-sum{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.TH-web-original{max-height:260px;overflow:auto;border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:9px;padding:8px;margin-top:8px;font-size:12px;line-height:18px;white-space:pre-wrap}
.TH-web-original-node{padding:4px 0;border-top:1px dashed var(--dsw-alias-border-l1,#eef1f6)}
.TH-web-original-node:first-child{border-top:0}
.TH-web-donut-wrap{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:8px}
.TH-web-donut{width:120px;height:120px;flex:0 0 auto}
.TH-web-donut-track{stroke:var(--dsw-alias-border-l1,#e5e7eb)}
.TH-web-donut-seg-0{stroke:var(--dsw-alias-chart-1,#2563eb);background-color:var(--dsw-alias-chart-1,#2563eb)}
.TH-web-donut-seg-1{stroke:var(--dsw-alias-chart-2,#0891b2);background-color:var(--dsw-alias-chart-2,#0891b2)}
.TH-web-donut-seg-2{stroke:var(--dsw-alias-chart-3,#7c3aed);background-color:var(--dsw-alias-chart-3,#7c3aed)}
.TH-web-donut-seg-3{stroke:var(--dsw-alias-chart-4,#d97706);background-color:var(--dsw-alias-chart-4,#d97706)}
.TH-web-donut-seg-4{stroke:var(--dsw-alias-chart-5,#059669);background-color:var(--dsw-alias-chart-5,#059669)}
.TH-web-donut-legend{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--dsw-alias-label-secondary,#4b5563)}
.TH-web-donut-legend-item{display:flex;align-items:center;gap:5px;white-space:nowrap}
.TH-web-donut-dot{display:inline-block;width:8px;height:8px;border-radius:50%}
.TH-web-donut-empty{padding:12px 0}
.TH-web-balance-card{min-width:0}
.TH-web-balance-value{font-size:18px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums}
.TH-web-balance-caption{font-size:11px;color:var(--dsw-alias-label-tertiary,#6b7280);margin-top:2px;line-height:16px}
.TH-web-session{margin-top:14px;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6);padding-top:12px}
.TH-web-session h3{margin:0 0 6px;font-size:13px}
.TH-web-session-list{display:flex;flex-direction:column;gap:4px;margin:8px 0;max-height:260px;overflow:auto}
.TH-web-session-row{display:flex;gap:8px;align-items:flex-start;font-size:12px;padding:4px 0;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6)}
.TH-web-session-row:first-child{border-top:0}
.TH-web-session-row-main{flex:1 1 auto;min-width:0}
.TH-web-session-row-sub{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11px}
.TH-web-session-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:6px 0}
.TH-web-session-result{margin-top:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#4b5563);white-space:pre-wrap}
.TH-web-session-risky{font-size:11px;color:#b45309}
@media(prefers-color-scheme:dark){#TH-web-root.TH-web-page{color:var(--dsw-alias-label-primary,#e5e7eb);background:var(--dsw-alias-bg-base,#0f172a)}.TH-web-card,.TH-web-settings{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04))}
.TH-web-donut-seg-0{stroke:var(--dsw-alias-chart-1,#60a5fa);background-color:var(--dsw-alias-chart-1,#60a5fa)}
.TH-web-donut-seg-1{stroke:var(--dsw-alias-chart-2,#22d3ee);background-color:var(--dsw-alias-chart-2,#22d3ee)}
.TH-web-donut-seg-2{stroke:var(--dsw-alias-chart-3,#a78bfa);background-color:var(--dsw-alias-chart-3,#a78bfa)}
.TH-web-donut-seg-3{stroke:var(--dsw-alias-chart-4,#fbbf24);background-color:var(--dsw-alias-chart-4,#fbbf24)}
.TH-web-donut-seg-4{stroke:var(--dsw-alias-chart-5,#34d399);background-color:var(--dsw-alias-chart-5,#34d399)}
.TH-web-session-risky{color:#fbbf24}}
`
  const REASON_TEXT = {
    'too-small': '没有可压缩的段落', 'all-protected-tail': '尾部受保护，暂无可压段',
    'tools-protected': '最近工具结果受保护，暂无可压段', cooldown: '冷却中，请稍后再试',
    'no-eligible-nodes': '没有可压缩的节点', 'tool-pair-boundary': '工具调用边界不可切分',
    'empty-surface': '会话为空', 'no-context-window': '缺少上下文窗口信息',
    'single-flight': '压缩正在进行中', 'engine disabled': '压缩已关闭',
  }
  /** 纯函数：把 /action 压缩响应转换为页面提示。 */
  function describeActionResult(body) {
    if (!body || body.ok === false || body.status === 'error') {
      return { text: `压缩失败：${body?.message ?? body?.error?.message ?? '未知错误'}`, tone: 'bad' }
    }
    if (body.status === 'compressed' || body.published === true) {
      const plan = body.plan || {}
      const id = body.result?.compartment?.id ?? ''
      return { text: `已压缩 seq ${plan.startSeq ?? '?'}-${plan.endSeq ?? '?'}，≈${plan.coveredTokens ?? 0} tokens，隔间 ${id}`, tone: 'good' }
    }
    if (body.status === 'shadow' || body.mode === 'shadow') {
      return { text: '影子模式只计划不写会话，可点“设置”切到“开启”', tone: 'warn' }
    }
    const reason = body.reason ?? body.plan?.reason ?? ''
    return { text: `未压缩：${REASON_TEXT[reason] ?? (reason || '当前不需要')}`, tone: 'info' }
  }
  window.__ModuleLoader__.load({
    id: ID,
    factory: (require) => {
      const module = { exports: {} }
      const React = require('react')
      const h = React.createElement
      const compact = (n) => { const v = Number(n); if (!Number.isFinite(v) || v < 0) return '—'; if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`; if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`; if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`; return String(Math.round(v)) }
      const hashStr = (s) => { let a = 5381; for (let i = 0; i < s.length; i += 1) a = ((a << 5) + a + s.charCodeAt(i)) | 0; return String(a >>> 0) }
      const setIn = (obj, keys, value) => {
        const next = { ...obj }; let cur = next
        for (let i = 0; i < keys.length - 1; i += 1) { const k = keys[i]; cur[k] = cur[k] && typeof cur[k] === 'object' ? { ...cur[k] } : {}; cur = cur[k] }
        cur[keys[keys.length - 1]] = value
        return next
      }
      const getPath = (obj, path) => { let cur = obj; for (const k of String(path).split('.')) { if (cur === null || cur === undefined) return undefined; cur = cur[k] } return cur }
      function buildSettingsPatch(config, model, secretPatch) {
        const patch = {}
        for (const section of model?.sections || []) {
          for (const f of section.fields || []) {
            if (f.readOnly || f.secret || f.section === 'maintenance') continue
            let v = getPath(config, f.path)
            if (f.type === 'number' || f.type === 'integer') {
              if (v === '' || v === null || v === undefined) throw new Error(`${f.label} 不是有效数字`)
              v = Number(v)
              if (!Number.isFinite(v)) throw new Error(`${f.label} 不是有效数字`)
            } else if (f.type === 'boolean') v = Boolean(v)
            else v = String(v ?? '')
            let cur = patch
            const keys = f.path.split('.')
            for (let i = 0; i < keys.length - 1; i += 1) { cur[keys[i]] = cur[keys[i]] && typeof cur[keys[i]] === 'object' ? cur[keys[i]] : {}; cur = cur[keys[i]] }
            cur[keys[keys.length - 1]] = v
          }
        }
        for (const [path, value] of Object.entries(secretPatch || {})) {
          if (typeof value !== 'string') continue
          let cur = patch
          const keys = path.split('.')
          for (let i = 0; i < keys.length - 1; i += 1) { cur[keys[i]] = cur[keys[i]] && typeof cur[keys[i]] === 'object' ? cur[keys[i]] : {}; cur = cur[keys[i]] }
          cur[keys[keys.length - 1]] = value
        }
        return patch
      }
      function Icon(props) {
        const size = props?.size || 18
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
          h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 4, stroke: 'currentColor', strokeWidth: 1.6 }),
          h('path', { d: 'M8 15V11M12 15V8M16 15V12', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }))
      }
      function Chart(props) {
        const chart = props.chart || { categories: [], values: [] }
        const values = chart.values || []
        const max = Math.max(1, ...values.map((v) => Number(v) || 0))
        return h('div', null,
          h('div', { className: 'TH-web-chart' }, values.map((v, i) => h('div', { key: i, className: 'TH-web-bar', style: { height: `${Math.max(2, Math.round(((Number(v) || 0) / max) * 100))}%` }, title: `${chart.categories?.[i] || ''}: ${compact(v)}` }))),
          h('div', { className: 'TH-web-days' }, (chart.categories || []).map((c, i) => h('span', { key: i, className: 'TH-web-day' }, c))))
      }
      const bytesText = (n) => { const v = Number(n) || 0; if (v < 1024) return `${Math.round(v)} B`; if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`; return `${(v / 1024 / 1024).toFixed(1)} MiB` }
      function Donut(props) {
        const items = Array.isArray(props?.items) ? props.items : []
        const total = items.reduce((n, it) => n + (Number(it?.tokens) || 0), 0)
        if (!items.length || total <= 0) return h('div', { className: 'TH-web-donut-empty TH-web-muted' }, '暂无上下文构成数据')
        let offset = 0
        const circles = items.map((it, idx) => {
          const p = Number(it.percent) || 0
          if (p <= 0) return null
          const dash = `${p} ${100 - p}`
          const dashOffset = 25 - offset
          offset += p
          return h('circle', { key: it.key || idx, className: `TH-web-donut-seg TH-web-donut-seg-${idx % 5}`, cx: 21, cy: 21, r: 15.9155, fill: 'none', strokeWidth: 6, strokeDasharray: dash, strokeDashoffset: dashOffset })
        })
        return h('div', { className: 'TH-web-donut-wrap' },
          h('svg', { className: 'TH-web-donut', viewBox: '0 0 42 42', role: 'img', 'aria-label': '上下文构成饼图' },
            h('circle', { className: 'TH-web-donut-track', cx: 21, cy: 21, r: 15.9155, fill: 'none', strokeWidth: 6 }), circles),
          h('div', { className: 'TH-web-donut-legend' }, items.map((it, idx) => h('span', { key: it.key || idx, className: 'TH-web-donut-legend-item' },
            h('i', { className: `TH-web-donut-dot TH-web-donut-seg-${idx % 5}` }), `${it.label || ''} ${Number(it.percent) || 0}%`))))
      }
      function Field(props) {
        const id = `TH-web-field-${props.name}`
        return h('div', { className: 'TH-web-field' },
          h('label', { htmlFor: id }, props.label),
          props.children ? React.cloneElement ? React.cloneElement(props.children, { id }) : props.children : null)
      }
      function Page(props) {
        const useMounted = typeof props.useMounted === 'function' ? props.useMounted : null
        const mounted = useMounted ? useMounted((v) => v) : (props.sessionId || '')
        const [sessionId, setSessionId] = React.useState(() => mounted || '')
        const [data, setData] = React.useState(() => props.initialData || null)
        const [error, setError] = React.useState('')
        const [loading, setLoading] = React.useState(false)
        const [busy, setBusy] = React.useState('')
        const [expanded, setExpanded] = React.useState(false)
        const [original, setOriginal] = React.useState(null)
        const [notice, setNotice] = React.useState(null)
        const [settingsOpen, setSettingsOpen] = React.useState(false)
        const [settings, setSettings] = React.useState(null)
        const [settingsModel, setSettingsModel] = React.useState(null)
        const [settingsLoading, setSettingsLoading] = React.useState(false)
        const [settingsSaving, setSettingsSaving] = React.useState(false)
        const [settingsError, setSettingsError] = React.useState('')
        const [secretValues, setSecretValues] = React.useState({})
        const [secretDirty, setSecretDirty] = React.useState({})
        const [sessionsData, setSessionsData] = React.useState(null)
        const [residuesData, setResiduesData] = React.useState(null)
        const [sessionOffset, setSessionOffset] = React.useState(0)
        const [sessionsLoading, setSessionsLoading] = React.useState(false)
        const [selectedSessions, setSelectedSessions] = React.useState([])
        const [selectedResidues, setSelectedResidues] = React.useState([])
        const [sessionBusy, setSessionBusy] = React.useState('')
        const [sessionResult, setSessionResult] = React.useState(null)
        const [residueResult, setResidueResult] = React.useState(null)
        const [backupsData, setBackupsData] = React.useState(null)
        const [backupBusy, setBackupBusy] = React.useState('')
        const etagRef = React.useRef(''); const abortRef = React.useRef(null); const aliveRef = React.useRef(true); const manualRef = React.useRef(false); const noticeTimerRef = React.useRef(null); const residueTouchedRef = React.useRef(false)
        const showNotice = React.useCallback((text, tone = 'info') => {
          setNotice({ text, tone })
          if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
          noticeTimerRef.current = setTimeout(() => { noticeTimerRef.current = null; setNotice(null) }, 6000)
        }, [])
        React.useEffect(() => () => { aliveRef.current = false; abortRef.current?.abort?.(); if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current) }, [])
        React.useEffect(() => { if (mounted && !manualRef.current) setSessionId(mounted) }, [mounted])
        const load = React.useCallback(async (force = false) => {
          if (typeof document !== 'undefined' && document.hidden) return
          abortRef.current?.abort?.(); const ctrl = new AbortController(); abortRef.current = ctrl
          setLoading(true)
          try {
            const q = new URLSearchParams(); if (sessionId) q.set('sessionId', sessionId)
            const headers = {}; if (!force && etagRef.current) headers['If-None-Match'] = etagRef.current
            const res = await fetch(`/api/dsh-ran-scope/v2/dashboard?${q.toString()}`, { credentials: 'same-origin', headers, signal: ctrl.signal })
            if (res.status === 304) { if (aliveRef.current) setError(''); return false }
            const body = await res.json()
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.error?.message || body?.message || body?.error || `HTTP ${res.status}`)
            etagRef.current = res.headers.get('etag') || ''
            if (aliveRef.current) { setData(body); setError('') }
            return true
          } catch (reason) { if (reason?.name !== 'AbortError' && aliveRef.current) { setError(reason instanceof Error ? reason.message : String(reason)); return false } return false }
          finally { if (aliveRef.current) setLoading(false) }
        }, [sessionId])
        const act = React.useCallback(async (action, payload = {}) => {
          if (busy) return
          setBusy(action); setError('')
          let body = null
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/action', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, sessionId, ...payload }) })
            body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) {
              const msg = body?.message || body?.error?.message || `HTTP ${res.status}`
              if (action === 'compress') showNotice(describeActionResult(body && typeof body === 'object' ? { ...body, status: 'error', message: msg } : { status: 'error', message: msg }).text, 'bad')
              else setError(msg)
              return
            }
            if (action === 'compress') {
              const info = describeActionResult(body)
              showNotice(info.text, info.tone)
              if (body.status === 'compressed') setOriginal(null)
              await load(true)
              return
            }
            if (action === 'recompress') { showNotice('已重算最近隔间', 'good'); await load(true); return }
            if (action === 'flush') { showNotice('已落盘待处理任务', 'good'); await load(true); return }
            if (action === 'expand') setOriginal({ id: payload.compartmentId, nodes: body.original?.nodes || [], p1: body.compartment?.summary?.p1 || '' })
            await load(true)
          } catch (reason) {
            const msg = reason instanceof Error ? reason.message : String(reason)
            if (action === 'compress') showNotice(describeActionResult({ status: 'error', message: msg }).text, 'bad')
            else setError(msg)
          } finally { if (aliveRef.current) setBusy('') }
        }, [busy, load, sessionId, showNotice])
        const loadSessions = React.useCallback(async (offset = 0) => {
          setSessionsLoading(true)
          try {
            const res = await fetch(`/api/dsh-ran-scope/v2/sessions?offset=${Number(offset) || 0}&limit=20`, { credentials: 'same-origin' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            setSessionsData(body)
            setSessionOffset(Number(body.offset) || 0)
          } catch (reason) { showNotice(`会话列表读取失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setSessionsLoading(false) }
        }, [showNotice])
        const loadResidues = React.useCallback(async () => {
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/sessions/residues', { credentials: 'same-origin' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok === false) throw new Error(body?.message || `HTTP ${res.status}`)
            setResiduesData(body)
            const items = Array.isArray(body.items) ? body.items : []
            setSelectedResidues((prev) => {
              if (!residueTouchedRef.current) return items.filter((i) => i.level === 'L1' && i.kind !== 'ranscope-cache' && i.safe !== false).map((i) => i.id)
              return prev.filter((id) => items.some((i) => i.id === id && i.safe !== false))
            })
          } catch (reason) { showNotice(`残留体检失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
        }, [showNotice])
        const loadBackups = React.useCallback(async () => {
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings/backups', { credentials: 'same-origin' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            setBackupsData(body)
          } catch (reason) { showNotice(`备份盘点失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
        }, [showNotice])
        const backupNow = React.useCallback(async () => {
          if (backupBusy) return
          setBackupBusy('create')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings/backups/create', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            showNotice(`已生成 ${body.createdCount ?? 0} 份备份`, 'good')
            await loadBackups()
          } catch (reason) { showNotice(`备份失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setBackupBusy('') }
        }, [backupBusy, loadBackups, showNotice])
        const cleanBackups = React.useCallback(async () => {
          if (backupBusy) return
          setBackupBusy('clean')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings/backups', { credentials: 'same-origin' })
            const inv = await res.json().catch(() => null)
            if (!res.ok || !inv || inv.ok !== true) throw new Error(inv?.message || `HTTP ${res.status}`)
            const count = inv.totals?.deletableCount ?? 0
            if (count === 0) { showNotice('没有可清理的旧备份', 'info'); setBackupsData(inv); return }
            if (typeof confirm === 'function' && !confirm(`将清理 ${count} 个旧备份（保留最近 ${inv.keep} 份，当前配置/密钥/清单永不删除）。确认继续？`)) return
            const cleanRes = await fetch('/api/dsh-ran-scope/v2/settings/backups/clean', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apply: true, confirm: true }) })
            const body = await cleanRes.json().catch(() => null)
            if (!cleanRes.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${cleanRes.status}`)
            showNotice(`已清理 ${body.removed?.length ?? 0} 个旧备份，释放 ${bytesText(body.freedBytes)}`, 'good')
            await loadBackups()
          } catch (reason) { showNotice(`清理备份失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setBackupBusy('') }
        }, [backupBusy, loadBackups, showNotice])
        const restoreBackup = React.useCallback(async () => {
          if (backupBusy) return
          setBackupBusy('restore')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings/backups', { credentials: 'same-origin' })
            const inv = await res.json().catch(() => null)
            if (!res.ok || !inv || inv.ok !== true) throw new Error(inv?.message || `HTTP ${res.status}`)
            const candidates = (inv.items || []).filter((item) => item && !item.symlink
              && /^config.*\.json$/.test(String(item.name || ''))
              && ['config-backup', 'migration-backup', 'legacy-backup', 'legacy-active'].includes(item.kind))
            const item = candidates.find((x) => x.scope === 'vault' && x.kind === 'config-backup')
              || candidates.find((x) => x.scope === 'vault') || candidates[0]
            if (!item) { showNotice('没有可恢复的配置备份', 'info'); return }
            if (typeof confirm === 'function' && !confirm(`确认用备份 ${item.name} 恢复配置？当前配置会先自动备份。`)) return
            const restoreRes = await fetch('/api/dsh-ran-scope/v2/settings/backups/restore', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ backupId: item.id, confirm: true }) })
            const body = await restoreRes.json().catch(() => null)
            if (!restoreRes.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${restoreRes.status}`)
            showNotice('已恢复配置备份', 'good')
            const fresh = await fetch('/api/dsh-ran-scope/v2/settings', { credentials: 'same-origin' })
            const freshBody = await fresh.json().catch(() => null)
            if (freshBody?.ok) { setSettings(freshBody.config); setSettingsModel(freshBody.model) }
            etagRef.current = ''
            await load(true)
            await loadBackups()
          } catch (reason) { showNotice(`恢复备份失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setBackupBusy('') }
        }, [backupBusy, load, loadBackups, showNotice])
        const refreshBalance = React.useCallback(async () => {
          if (busy) return
          setBusy('balance'); setError('')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/usage/balance/refresh', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            showNotice('余额已更新', 'good')
            await load(true)
          } catch (reason) { showNotice(`余额查询：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setBusy('') }
        }, [busy, load, showNotice])
        const clearSecret = React.useCallback(async () => {
          if (typeof confirm === 'function' && !confirm('确认清除已保存的 API Key？')) return
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ usage: { balance: { apiKey: '' } } }) })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            setSettings(body.config); setSettingsModel(body.model); setSecretValues({}); setSecretDirty({}); etagRef.current = ''
            showNotice('已清除 API Key', 'good')
            await load(true)
          } catch (reason) { showNotice(`清除失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
        }, [showNotice, load])
        const deleteSelectedSessions = React.useCallback(async () => {
          if (sessionBusy) return
          if (selectedSessions.length === 0) { showNotice('请先选择要删除的会话', 'warn'); return }
          if (typeof confirm === 'function' && !confirm('删除不可恢复；仅由宿主安全接缝执行；运行中会话会被拒绝。确认删除所选会话？')) return
          setSessionBusy('delete')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/sessions/delete', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionIds: selectedSessions, confirm: true }) })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            const results = Array.isArray(body.results) ? body.results : []
            setSessionResult(results)
            const okIds = new Set(results.filter((r) => r.ok).map((r) => r.sessionId))
            setSelectedSessions((prev) => prev.filter((id) => !okIds.has(id)))
            const fail = results.find((r) => !r.ok)
            showNotice(okIds.size > 0 ? `已删除 ${okIds.size} 个会话` : (fail?.message || '删除失败'), okIds.size > 0 ? 'good' : 'bad')
            await loadSessions(sessionOffset)
          } catch (reason) { showNotice(`删除失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setSessionBusy('') }
        }, [sessionBusy, selectedSessions, sessionOffset, loadSessions, showNotice])
        const cleanSelectedResidues = React.useCallback(async () => {
          if (sessionBusy) return
          if (selectedResidues.length === 0) { showNotice('没有可清理的选项', 'warn'); return }
          const plan = residuesData || {}
          const chosen = (plan.items || []).filter((i) => selectedResidues.includes(i.id))
          const hasL2 = chosen.some((i) => i.level === 'L2'); const hasL3 = chosen.some((i) => i.level === 'L3')
          if (hasL2 && settings?.sessions?.allowTombstonePurge !== true) { showNotice('请先开启并保存「允许清理墓碑槽」', 'warn'); return }
          if (hasL3 && settings?.sessions?.allowWorkspaceFix !== true) { showNotice('请先开启并保存「允许修复 workspace.json」', 'warn'); return }
          if ((hasL2 || hasL3) && typeof confirm === 'function' && !confirm('危险操作：将清理墓碑槽 / workspace 孤儿 ID，可能失去已删会话不可复用保证。确认继续？')) return
          const force = Boolean((hasL2 || hasL3) && plan.dshRunning && ((hasL2 && settings?.sessions?.allowTombstonePurge === true) || (hasL3 && settings?.sessions?.allowWorkspaceFix === true)))
          setSessionBusy('clean')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/sessions/residues/clean', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemIds: selectedResidues, apply: true, confirm: true, force }) })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            setResidueResult(body)
            residueTouchedRef.current = false
            setSelectedResidues([])
            showNotice(`清理完成，释放 ${bytesText(body.freedBytes)}`, 'good')
            await loadResidues()
            await loadSessions(sessionOffset)
            await load(true)
          } catch (reason) { showNotice(`清理失败：${reason instanceof Error ? reason.message : String(reason)}`, 'bad') }
          finally { setSessionBusy('') }
        }, [sessionBusy, selectedResidues, residuesData, settings, sessionOffset, loadResidues, loadSessions, load, showNotice])
        const openSettings = React.useCallback(async () => {
          setSettingsOpen(true); setSettingsError(''); setSettingsLoading(true)
          setSessionResult(null); setResidueResult(null); setSelectedSessions([]); setSelectedResidues([]); setBackupsData(null)
          setSecretValues({}); setSecretDirty({}); residueTouchedRef.current = false
          void loadBackups()
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings', { credentials: 'same-origin' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || body?.error?.message || `HTTP ${res.status}`)
            setSettings(body.config); setSettingsModel(body.model)
            if (body.config?.sessions?.manage !== false) { void loadSessions(0); void loadResidues() }
          } catch (reason) { setSettingsError(reason instanceof Error ? reason.message : String(reason)) }
          finally { setSettingsLoading(false) }
        }, [loadSessions, loadResidues, loadBackups])
        const saveSettings = React.useCallback(async () => {
          if (!settings || !settingsModel || settingsSaving) return
          setSettingsSaving(true); setSettingsError('')
          try {
            const secretPatch = {}
            for (const [path, dirty] of Object.entries(secretDirty)) {
              if (!dirty) continue
              // 用户明确改过密钥框：留空保存即清除，和字段说明一致；没碰过则不改密钥。
              secretPatch[path] = String(secretValues[path] ?? '').trim()
            }
            const patch = buildSettingsPatch(settings, settingsModel, secretPatch)
            const res = await fetch('/api/dsh-ran-scope/v2/settings', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) {
              const detail = Array.isArray(body?.errors) && body.errors.length ? body.errors.join('；') : (body?.message || `HTTP ${res.status}`)
              throw new Error(detail)
            }
            setSettings(body.config); setSettingsModel(body.model); etagRef.current = ''
            setSecretValues({}); setSecretDirty({})
            showNotice('设置已保存', 'good')
            await load(true)
            void loadBackups()
          } catch (reason) { const msg = reason instanceof Error ? reason.message : String(reason); setSettingsError(msg); showNotice(`保存失败：${msg}`, 'bad') }
          finally { setSettingsSaving(false) }
        }, [settings, settingsModel, settingsSaving, secretValues, secretDirty, showNotice, load, loadBackups])
        const resetSettings = React.useCallback(async () => {
          if (settingsSaving) return
          if (typeof confirm === 'function' && !confirm('确认恢复默认设置？当前配置会先备份。')) return
          setSettingsSaving(true); setSettingsError('')
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings/reset', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            setSettings(body.config); setSettingsModel(body.model); etagRef.current = ''
            showNotice('已恢复默认设置', 'good')
            await load(true)
            void loadBackups()
          } catch (reason) { const msg = reason instanceof Error ? reason.message : String(reason); setSettingsError(msg); showNotice(`重置失败：${msg}`, 'bad') }
          finally { setSettingsSaving(false) }
        }, [settingsSaving, showNotice, load, loadBackups])
        const vectorAction = React.useCallback(async (action) => {
          setSettingsError('')
          try {
            const res = await fetch(`/api/dsh-ran-scope/v2/settings/${action}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || `HTTP ${res.status}`)
            showNotice(action === 'rebuild' ? '索引重建完成' : '向量测试通过', 'good')
            const r = await fetch('/api/dsh-ran-scope/v2/settings', { credentials: 'same-origin' })
            const data = await r.json().catch(() => null)
            if (data?.ok) { setSettings(data.config); setSettingsModel(data.model) }
          } catch (reason) { const msg = reason instanceof Error ? reason.message : String(reason); setSettingsError(msg); showNotice(`向量操作失败：${msg}`, 'bad') }
        }, [showNotice])
        React.useEffect(() => {
          if (props.initialData) return
          void load(false)
          let pollTimer; let sse; let disposed = false; let failures = 0
          const stopPolling = () => { if (pollTimer) { clearTimeout(pollTimer); pollTimer = undefined } }
          const schedulePoll = () => {
            stopPolling()
            const delay = Math.min(10000, 2000 * Math.pow(2, Math.min(3, failures)))
            pollTimer = setTimeout(async () => {
              if (disposed || (typeof document !== 'undefined' && document.hidden)) return
              const ok = await load(false)
              failures = ok ? 0 : failures + 1
              if (!disposed) schedulePoll()
            }, delay)
          }
          const closeSse = () => { try { sse?.close?.() } catch { /* ignore */ } sse = undefined }
          const connect = () => {
            if (typeof EventSource === 'undefined' || typeof document === 'undefined' || document.hidden) { failures = 0; schedulePoll(); return }
            try {
              sse = new EventSource(`/api/dsh-ran-scope/v2/events?sessionId=${encodeURIComponent(sessionId)}`)
              sse.addEventListener('dashboard', (ev) => { try { const body = JSON.parse(ev.data); if (body?.ok && aliveRef.current) { failures = 0; setData(body); setError('') } } catch { /* ignore */ } })
              sse.onerror = () => { closeSse(); failures += 1; schedulePoll() }
            } catch { failures = 0; schedulePoll() }
          }
          connect()
          const onVisibility = () => { if (typeof document === 'undefined') return; if (document.hidden) { stopPolling(); closeSse() } else { failures = 0; void load(false); connect() } }
          document?.addEventListener?.('visibilitychange', onVisibility)
          return () => { disposed = true; stopPolling(); closeSse(); document?.removeEventListener?.('visibilitychange', onVisibility); abortRef.current?.abort?.() }
        }, [load, sessionId, props.initialData])
        const chartEl = React.useMemo(() => h(Chart, { chart: data?.usage?.chart }), [hashStr(JSON.stringify(data?.usage?.chart || {}))])
        const breakdownItems = data?.main?.breakdown?.items || []
        const breakdownHash = hashStr(JSON.stringify(breakdownItems))
        const donutEl = React.useMemo(() => h(Donut, { items: breakdownItems }), [breakdownHash])
        const noticeEl = notice ? h('div', { className: `TH-web-notice TH-web-notice-${notice.tone || 'info'}`, role: 'status' },
          h('span', null, notice.text),
          h('button', { type: 'button', className: 'TH-web-btn', 'aria-label': '关闭提示', onClick: () => setNotice(null) }, '关闭')) : null
        if (!data) return h('div', { id: 'TH-web-root', className: 'TH-web-page' }, h('style', null, CSS),
          h('div', { className: 'TH-web-muted' }, loading ? '正在读取蓝镜数据…' : '暂无数据'),
          noticeEl,
          error ? h('div', { className: 'TH-web-err', role: 'alert' }, `读取失败：${error}`, h('button', { type: 'button', className: 'TH-web-btn', onClick: () => void load(true) }, '重试')) : null)
        const main = data.main || {}; const usage = data.usage || {}; const comps = data.compartments || []; const sessions = data.sessions || []
        const totals = usage.totals || []
        const balance = usage.balance || data.balance || {}
        const options = []
        if (mounted) options.push({ id: mounted, label: `当前会话 ${mounted.slice(-12)}` })
        for (const s of sessions) if (!options.some((o) => o.id === s.id)) options.push({ id: s.id, label: s.label || s.id })
        const updateSetting = (keys, value) => setSettings((prev) => setIn(prev || {}, keys, value))
        const renderField = (f) => {
          if (f.readOnly || f.section === 'maintenance') {
            return h('div', { key: f.path, className: 'TH-web-field' },
              h('span', { className: 'TH-web-muted' }, f.label),
              h('span', null, String(f.value ?? getPath(settings, f.path) ?? '—')))
          }
          const id = `TH-web-field-${String(f.path).replace(/[^A-Za-z0-9_-]/g, '-')}`
          if (f.secret) {
            const configured = f.configured === true
            const secretValue = secretValues[f.path] ?? ''
            return h('div', { key: f.path, className: 'TH-web-field' },
              h('label', { htmlFor: id }, f.label),
              h('input', { className: 'TH-web-input', id, type: 'text', autoComplete: 'off', ...(f.maxLength ? { maxLength: f.maxLength } : {}),
                value: secretValue, placeholder: configured ? `已配置 · ${f.masked || '已保存'}` : '未配置（输入后保存）',
                onChange: (e) => { const v = e.target.value; setSecretValues((prev) => ({ ...prev, [f.path]: v })); setSecretDirty((prev) => ({ ...prev, [f.path]: true })) } }),
              configured ? h('button', { type: 'button', id: 'TH-web-secret-clear', className: 'TH-web-btn', onClick: () => void clearSecret() }, '清除已存密钥') : null,
              h('span', { className: 'TH-web-muted' }, configured ? `已配置 · ${f.masked || '已保存'}（只写不回显）` : '未配置'),
              f.description ? h('span', { className: 'TH-web-muted' }, f.description) : null)
          }
          const value = getPath(settings, f.path)
          let control
          if (f.type === 'enum') {
            if (!Array.isArray(f.options) || f.options.length === 0) {
              control = h('input', { className: 'TH-web-input', id, type: 'text', readOnly: true, value: '', placeholder: '未配置 Provider（不可用）' })
            } else {
              control = h('select', { className: 'TH-web-select', id, value: String(value ?? ''), onChange: (e) => updateSetting(f.path.split('.'), e.target.value) },
                (f.options || []).map((o) => h('option', { key: o.value, value: o.value }, o.label)))
            }
          } else if (f.type === 'boolean') {
            control = h('input', { id, type: 'checkbox', checked: Boolean(value), onChange: (e) => updateSetting(f.path.split('.'), e.target.checked) })
          } else if (f.type === 'number' || f.type === 'integer') {
            control = h('input', {
              className: 'TH-web-input', id, type: 'number', ...(f.min !== undefined ? { min: f.min } : {}),
              ...(f.max !== undefined ? { max: f.max } : {}), ...(f.step !== undefined ? { step: f.step } : {}),
              value: value === undefined || value === null ? '' : value,
              onChange: (e) => updateSetting(f.path.split('.'), e.target.value),
            })
          } else {
            control = h('input', {
              className: 'TH-web-input', id, type: 'text', ...(f.maxLength ? { maxLength: f.maxLength } : {}),
              value: String(value ?? ''), onChange: (e) => updateSetting(f.path.split('.'), e.target.value),
            })
          }
          return h('div', { key: f.path, className: 'TH-web-field' },
            h('label', { htmlFor: id }, f.label), control,
            f.description ? h('span', { className: 'TH-web-muted' }, f.description) : null)
        }
        let settingsPanel = null
        if (settingsOpen) {
          let body = settingsLoading ? h('div', { className: 'TH-web-muted' }, '正在读取配置…') : null
          if (!body && settings && settingsModel) {
            const status = settingsModel.status?.vector || {}
            const sections = (settingsModel.sections || []).map((sec) => h('div', { key: sec.id, className: 'TH-web-settings-section', 'data-section': sec.id },
              h('h3', { className: 'TH-web-settings-heading' }, sec.title),
              sec.description ? h('div', { className: 'TH-web-muted' }, sec.description) : null,
              sec.id === 'vector' ? h('div', { className: 'TH-web-vector-status', role: 'status' },
                h('div', { className: 'TH-web-muted' }, status.text || '未配置 Provider（向量检索不可用）'),
                h('div', { className: 'TH-web-actions', style: { marginTop: 6 } },
                  h('button', { type: 'button', id: 'TH-web-vector-test-btn', className: 'TH-web-btn', onClick: () => void vectorAction('test') }, '测试向量'),
                  h('button', { type: 'button', id: 'TH-web-vector-rebuild-btn', className: 'TH-web-btn', onClick: () => void vectorAction('rebuild') }, '重建索引'))) : null,
              h('div', { className: 'TH-web-settings-grid' }, (sec.fields || []).map(renderField))))
            const sessionList = sessionsData && Array.isArray(sessionsData.sessions) ? sessionsData.sessions : []
            const sessionManage = settings?.sessions?.manage === false
              ? h('div', { className: 'TH-web-session', id: 'TH-web-session-manage' },
                  h('h3', { className: 'TH-web-settings-heading' }, '会话管理'),
                  h('div', { className: 'TH-web-muted' }, '会话管理已关闭，可在上方「启用会话管理」开启并保存。'))
              : h('div', { className: 'TH-web-session', id: 'TH-web-session-manage' },
              h('h3', { className: 'TH-web-settings-heading' }, '会话管理'),
              h('div', { className: 'TH-web-muted' }, '删除不可恢复；仅由宿主安全接缝执行；运行中会话会被拒绝。'),
              h('div', { className: 'TH-web-session-actions' },
                h('button', { type: 'button', id: 'TH-web-session-refresh', className: 'TH-web-btn', disabled: sessionsLoading, onClick: () => void loadSessions(sessionOffset) }, sessionsLoading ? '读取中…' : '刷新会话列表')),
              sessionsData ? h(React.Fragment, null,
                h('div', { className: 'TH-web-muted' }, sessionsData.deleteAvailable === false ? '当前宿主不支持安全删除会话（仅可查看列表）' : `共 ${sessionsData.total ?? 0} 个会话 · 第 ${Math.floor((sessionsData.offset || 0) / 20) + 1} 页`),
                sessionList.length === 0 ? h('div', { className: 'TH-web-muted' }, '没有可管理的会话') :
                  h('div', { className: 'TH-web-session-list' }, sessionList.map((s) => h('label', { key: s.sessionId, className: 'TH-web-session-row' },
                    h('input', { type: 'checkbox', checked: selectedSessions.includes(s.sessionId), disabled: s.deletable === false || sessionsData.deleteAvailable === false,
                      onChange: (e) => { const on = e.target.checked; setSelectedSessions((prev) => on ? [...new Set([...prev, s.sessionId])] : prev.filter((x) => x !== s.sessionId)) } }),
                    h('span', { className: 'TH-web-session-row-main' },
                      h('div', null, `${s.title || '无标题'} · ${String(s.sessionId).slice(-8)}`),
                      h('div', { className: 'TH-web-session-row-sub' }, `${s.workspace || '未知工作区'} · ${new Date(s.updatedAt || 0).toLocaleString('zh-CN', { hour12: false })} · ${bytesText(s.sizeBytes)}${s.deletable === false ? ` · ${s.reason || '不可删除'}` : ''}`))))),
                h('div', { className: 'TH-web-session-actions' },
                  h('button', { type: 'button', id: 'TH-web-session-prev', className: 'TH-web-btn', disabled: sessionsLoading || (sessionsData.offset || 0) <= 0, onClick: () => void loadSessions(Math.max(0, (sessionsData.offset || 0) - 20)) }, '上一页'),
                  h('button', { type: 'button', id: 'TH-web-session-next', className: 'TH-web-btn', disabled: sessionsLoading || ((sessionsData.offset || 0) + 20 >= (sessionsData.total || 0)), onClick: () => void loadSessions((sessionsData.offset || 0) + 20) }, '下一页'),
                  h('button', { type: 'button', id: 'TH-web-session-delete', className: 'TH-web-btn', disabled: sessionBusy !== '' || selectedSessions.length === 0 || (sessionsData && sessionsData.deleteAvailable === false), onClick: () => void deleteSelectedSessions() }, sessionBusy === 'delete' ? '正在删除…' : '删除所选会话')),
                sessionResult ? h('div', { className: 'TH-web-session-result' }, sessionResult.map((r) => `${String(r.sessionId).slice(-12)}：${r.ok ? '已删除' : `${r.message || r.code || '失败'}`}`).join('\n')) : null) : h('div', { className: 'TH-web-muted' }, '尚未读取会话列表'),
              h('h3', { className: 'TH-web-settings-heading', style: { marginTop: 12 } }, '已删除会话残留清理'),
              h('div', { className: 'TH-web-muted' }, '残留体检默认只看不改；L2/L3 需先开启上方授权并在危险确认后执行；risky 项只报告不清理。'),
              h('div', { className: 'TH-web-session-actions' },
                h('button', { type: 'button', id: 'TH-web-session-residue-scan', className: 'TH-web-btn', onClick: () => { residueTouchedRef.current = false; setSelectedResidues([]); void loadResidues() } }, '重新体检'),
                h('button', { type: 'button', id: 'TH-web-session-residue-clean', className: 'TH-web-btn', disabled: sessionBusy !== '' || selectedResidues.length === 0, onClick: () => void cleanSelectedResidues() }, sessionBusy === 'clean' ? '正在清理…' : '清理所选')),
              residuesData ? h(React.Fragment, null,
                h('div', { className: 'TH-web-muted' }, `${residuesData.dshRunning ? 'DSH 运行中（L2/L3 需强制确认）' : 'DSH 未运行'} · 活会话 ${residuesData.liveSessions ?? 0} · 墓碑 ${residuesData.tombstones ?? 0}`),
                (residuesData.items || []).length === 0 ? h('div', { className: 'TH-web-muted' }, '没有可清理的残留') :
                  h('div', { className: 'TH-web-session-list' }, (residuesData.items || []).filter((i) => i.safe !== false).map((i) => h('label', { key: i.id, className: 'TH-web-session-row' },
                    h('input', { type: 'checkbox', checked: selectedResidues.includes(i.id), onChange: (e) => { const on = e.target.checked; residueTouchedRef.current = true; setSelectedResidues((prev) => on ? [...new Set([...prev, i.id])] : prev.filter((x) => x !== i.id)) } }),
                    h('span', { className: 'TH-web-session-row-main' },
                      h('div', null, `${i.level} · ${i.kind} · ${i.count ?? 1} 项`),
                      h('div', { className: 'TH-web-session-row-sub' }, `${i.target || ''}${i.detail ? ` · ${i.detail}` : ''} · ${bytesText(i.bytes)}`))))),
                (residuesData.risky || []).length ? h('div', { className: 'TH-web-session-risky' }, `需人工核对 ${residuesData.risky.length} 项（只报告、不清理）：${residuesData.risky.slice(0, 3).map((r) => r.target || r.id).join('；')}`) : null,
                residueResult ? h('div', { className: 'TH-web-session-result' }, `已清理 · 释放 ${bytesText(residueResult.freedBytes)} · 空目录 ${residueResult.removedDirs} · token ${residueResult.tokenStaleRemoved} · projcache ${residueResult.projcacheRemoved} · 蓝镜缓存 ${residueResult.ranscopeCacheRemoved} · 墓碑 ${residueResult.tombstonesRemoved} · workspace ${residueResult.workspaceFixed}\n清单日志：${String(residueResult.logFile || '').split(/[\\/]/).pop() || '—'}\n备份：${(residueResult.backups || []).length} 个`) : null) : h('div', { className: 'TH-web-muted' }, '尚未体检'))
            const invTotals = backupsData?.totals || {}
            const backupManage = h('div', { className: 'TH-web-session', id: 'TH-web-backup-manage' },
              h('h3', { className: 'TH-web-settings-heading' }, '设置备份'),
              h('div', { className: 'TH-web-muted' }, backupsData
                ? `设置保险库：保留最近 ${backupsData.keep} 份 · 轮换备份 ${invTotals.backupCount ?? 0} 份（${bytesText(invTotals.backupBytes ?? 0)}） · 可清理 ${invTotals.deletableCount ?? 0} 项（${bytesText(invTotals.deletableBytes ?? 0)}） · 旧路径遗留 ${invTotals.legacyCount ?? 0} 个`
                : '正在盘点设置备份…'),
              h('div', { className: 'TH-web-session-actions' },
                h('button', { type: 'button', id: 'TH-web-backup-now', className: 'TH-web-btn', disabled: backupBusy !== '', onClick: () => void backupNow() }, backupBusy === 'create' ? '正在备份…' : '立即备份'),
                h('button', { type: 'button', id: 'TH-web-backup-clean', className: 'TH-web-btn', disabled: backupBusy !== '' || (invTotals.deletableCount ?? 0) === 0, onClick: () => void cleanBackups() }, backupBusy === 'clean' ? '正在清理…' : '清理旧备份'),
                h('button', { type: 'button', id: 'TH-web-backup-restore', className: 'TH-web-btn', disabled: backupBusy !== '', onClick: () => void restoreBackup() }, backupBusy === 'restore' ? '正在恢复…' : '恢复最近配置备份'),
                h('button', { type: 'button', id: 'TH-web-backup-refresh', className: 'TH-web-btn', disabled: backupBusy !== '', onClick: () => void loadBackups() }, '刷新盘点')),
              h('div', { className: 'TH-web-muted' }, '清理与恢复都会先确认；当前 config.json / secrets.json / manifest.json 与最近保留备份永不删除。'))
            const foot = h('div', { className: 'TH-web-settings-foot' },
              h('button', { type: 'button', id: 'TH-web-settings-save-btn', className: 'TH-web-btn', disabled: settingsSaving, onClick: () => void saveSettings() }, settingsSaving ? '保存中…' : '保存设置'),
              h('button', { type: 'button', id: 'TH-web-settings-reset-btn', className: 'TH-web-btn', disabled: settingsSaving, onClick: () => void resetSettings() }, '恢复默认'),
              h('button', { type: 'button', className: 'TH-web-btn', disabled: settingsSaving, onClick: () => setSettingsOpen(false) }, '取消'))
            body = h(React.Fragment, null, sections, sessionManage, backupManage, foot)
          }
          settingsPanel = h('section', { className: 'TH-web-settings', id: 'TH-web-settings', role: 'dialog', 'aria-label': '蓝镜总体设置' },
            h('h2', null, '蓝镜设置'),
            settingsError ? h('div', { className: 'TH-web-err', role: 'alert' }, `设置读取/保存失败：${settingsError}`) : null,
            body)
        }
        return h('div', { id: 'TH-web-root', className: 'TH-web-page' },
          h('style', null, CSS),
          h('div', { className: 'TH-web-inner' },
            h('header', { className: 'TH-web-header' },
              h('div', null, h('h1', { className: 'TH-web-title' }, '蓝镜'), h('p', { className: 'TH-web-sub' }, `上下文、三档压缩与用量看板 · ${usage.updatedText || ''}`)),
              h('div', { className: 'TH-web-actions' },
                h('select', { className: 'TH-web-select', value: sessionId, onChange: (e) => { manualRef.current = true; setSessionId(e.target.value); setOriginal(null) }, 'aria-label': '切换会话' },
                  h('option', { value: '' }, '不选会话'),
                  options.map((o) => h('option', { key: o.id, value: o.id }, o.label))),
                h('button', { type: 'button', className: 'TH-web-btn', disabled: Boolean(busy) || !sessionId, onClick: () => void act('compress'), title: '手动压缩当前会话' }, busy === 'compress' ? '压缩中…' : '手动压缩'),
                h('button', { type: 'button', className: 'TH-web-btn', disabled: Boolean(busy) || !sessionId, onClick: () => void act('recompress'), title: '重算最近隔间摘要' }, busy === 'recompress' ? '重算中…' : '重算摘要'),
                h('button', { type: 'button', id: 'TH-web-settings-btn', className: 'TH-web-btn', onClick: () => void openSettings(), 'aria-expanded': settingsOpen ? 'true' : 'false' }, '设置'),
                data.config?.exportImage === false ? null : h('a', { className: 'TH-web-btn', href: '/api/dsh-ran-scope/v2/export?range=all', download: 'ran-scope-usage.png' }, '导出 PNG'),
                h('button', { type: 'button', className: 'TH-web-btn', disabled: loading, onClick: () => void load(true) }, loading ? '刷新中…' : '刷新'))),
            noticeEl,
            settingsPanel,
            error ? h('div', { className: 'TH-web-err', role: 'alert' }, `读取失败：${error}`, h('button', { type: 'button', className: 'TH-web-btn', onClick: () => void load(true) }, '重试')) : null,
            h('div', { className: 'TH-web-grid' },
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '上下文压力'), h('div', { className: 'TH-web-value' }, main.pressureText || '—')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '上下文'), h('div', { className: 'TH-web-value' }, `${main.usedText || '—'} / ${main.windowText || '—'}`)),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '档位'), h('div', { className: 'TH-web-value' }, main.profileText || '—')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '状态'), h('div', { className: 'TH-web-value' }, main.stateText || '—')),
              h('div', { className: 'TH-web-card TH-web-balance-card', id: 'TH-web-balance' },
                h('div', { className: 'TH-web-label' }, balance.titleText || '账户余额'),
                h('div', { className: 'TH-web-balance-value' }, balance.valueText || '—'),
                h('div', { className: 'TH-web-balance-caption' }, balance.caption || ''),
                balance.detailText ? h('div', { className: 'TH-web-balance-caption' }, balance.detailText) : null,
                h('div', { className: 'TH-web-session-actions' },
                  h('button', { type: 'button', id: 'TH-web-balance-refresh', className: 'TH-web-btn', disabled: Boolean(busy) || balance.canRefresh === false, onClick: () => void refreshBalance() }, busy === 'balance' ? '查询中…' : '刷新余额')),
                h('div', { className: 'TH-web-muted' }, balance.note || '估算/余额以账单为准'))),
            h('div', { className: 'TH-web-cols' },
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '用量总览'),
                h('table', { className: 'TH-web-table' }, h('tbody', null, totals.map((r, i) => h('tr', { key: i }, h('td', null, r[0]), h('td', null, r[1]))))),
                usage.sessionCacheHint ? h('div', { className: 'TH-web-muted' }, `本对话缓存：${usage.sessionCacheHint}`) : null,
                (usage.sourceRows && usage.sourceRows.length ? h('table', { className: 'TH-web-table', style: { marginTop: 8 } },
                  h('thead', null, h('tr', null, ['来源', '调用', 'Token', '费用'].map((c) => h('th', { key: c }, c)))),
                  h('tbody', null, usage.sourceRows.map((r, i) => h('tr', { key: i }, r.map((cell, j) => h('td', { key: j }, String(cell ?? '—'))))))) : null),
                h('div', { className: 'TH-web-muted' }, usage.note || '')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '近 14 天 Token'), chartEl)),
            h('div', { className: 'TH-web-cols', style: { marginTop: 12 } },
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '隔间'),
                comps.length === 0 ? h('div', { className: 'TH-web-muted' }, '暂无隔间') : comps.slice(0, expanded ? 50 : 8).map((c) => h('div', { key: c.id, className: 'TH-web-comp' },
                  h('div', { className: 'TH-web-comp-main' }, h('div', null, `${String(c.id).slice(0, 18)} · ${c.profile} · ${c.seqStart}-${c.seqEnd}`), h('div', { className: 'TH-web-comp-sum' }, c.p1 || '—')),
                  h('button', { type: 'button', className: 'TH-web-btn', disabled: Boolean(busy), onClick: () => void act('expand', { compartmentId: c.id }) }, c.expanded ? '已展开 · 查看' : '展开'))),
                comps.length > 8 ? h('button', { type: 'button', className: 'TH-web-btn', onClick: () => setExpanded((v) => !v) }, expanded ? '收起' : `展开更多（${comps.length}）`) : null),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '模型用量'),
                h('table', { className: 'TH-web-table' }, h('thead', null, h('tr', null, ['模型', '调用', 'Token', '费用'].map((c) => h('th', { key: c }, c)))),
                  h('tbody', null, (usage.modelRows || []).slice(0, 6).map((r, i) => h('tr', { key: i }, r.map((cell, j) => h('td', { key: j }, String(cell ?? '—'))))))),
                h('div', { className: 'TH-web-muted', style: { marginTop: 8 } }, usage.ledgerText || '')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '档位要点'),
                h('table', { className: 'TH-web-table' }, h('tbody', null, (main.profileRows || []).map((r, i) => h('tr', { key: i }, h('td', null, r[0]), h('td', null, r[1]))))),
                h('div', { className: 'TH-web-muted' }, main.memoryText || '')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '上下文构成'),
                h('table', { className: 'TH-web-table' },
                  h('thead', null, h('tr', null, ['构成', 'Token', '占比'].map((c) => h('th', { key: c }, c)))),
                  h('tbody', null, (main.breakdown?.items || []).map((it, i) => h('tr', { key: it.key || i },
                    h('td', null, it.label), h('td', null, compact(it.tokens)), h('td', null, `${Number(it.percent) || 0}%`))))),
                donutEl,
                h('div', { className: 'TH-web-muted' }, main.summaryText || ''))),
            original ? h('div', { className: 'TH-web-card', style: { marginTop: 12 } },
              h('div', { className: 'TH-web-label' }, `隔间原文 ${String(original.id).slice(0, 18)}`),
              h('div', { className: 'TH-web-muted' }, original.p1 || ''),
              h('div', { className: 'TH-web-original' }, (original.nodes || []).slice(0, 30).map((n, i) => h('div', { key: i, className: 'TH-web-original-node' },
                `#${n.seq} ${n.role}: ${String(n.text || '').slice(0, 500)}`))),
              h('button', { type: 'button', className: 'TH-web-btn', style: { marginTop: 8 }, onClick: () => setOriginal(null) }, '关闭原文')) : null))
      }
      function NavIcon(props) { return h(Icon, { size: props?.size || 18 }) }
      function apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: ID, inject: () => ({ hooks: { mounted: ctx.sidebarRight.mounted } }) }, Page))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'TH-web-nav', order: 15, label: '蓝镜' }, NavIcon))
      }
      module.exports.apply = apply
      module.exports.inject = ['slots', 'sidebarRight']
      module.exports.Page = Page
      module.exports.describeActionResult = describeActionResult
      module.exports.buildSettingsPatch = buildSettingsPatch
      return module.exports
    },
  })
})()
