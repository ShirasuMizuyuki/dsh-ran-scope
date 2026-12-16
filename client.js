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
@media(prefers-color-scheme:dark){#TH-web-root.TH-web-page{color:var(--dsw-alias-label-primary,#e5e7eb);background:var(--dsw-alias-bg-base,#0f172a)}.TH-web-card,.TH-web-settings{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04))}}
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
      function buildSettingsPatch(config, model) {
        const patch = {}
        for (const section of model?.sections || []) {
          for (const f of section.fields || []) {
            if (f.readOnly || f.section === 'maintenance') continue
            let v = getPath(config, f.path)
            if (f.type === 'number' || f.type === 'integer') {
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
        const etagRef = React.useRef(''); const abortRef = React.useRef(null); const aliveRef = React.useRef(true); const manualRef = React.useRef(false); const noticeTimerRef = React.useRef(null)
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
        const openSettings = React.useCallback(async () => {
          setSettingsOpen(true); setSettingsError(''); setSettingsLoading(true)
          try {
            const res = await fetch('/api/dsh-ran-scope/v2/settings', { credentials: 'same-origin' })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.message || body?.error?.message || `HTTP ${res.status}`)
            setSettings(body.config); setSettingsModel(body.model)
          } catch (reason) { setSettingsError(reason instanceof Error ? reason.message : String(reason)) }
          finally { setSettingsLoading(false) }
        }, [])
        const saveSettings = React.useCallback(async () => {
          if (!settings || !settingsModel || settingsSaving) return
          setSettingsSaving(true); setSettingsError('')
          try {
            const patch = buildSettingsPatch(settings, settingsModel)
            const res = await fetch('/api/dsh-ran-scope/v2/settings', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
            const body = await res.json().catch(() => null)
            if (!res.ok || !body || body.ok !== true) {
              const detail = Array.isArray(body?.errors) && body.errors.length ? body.errors.join('；') : (body?.message || `HTTP ${res.status}`)
              throw new Error(detail)
            }
            setSettings(body.config); setSettingsModel(body.model); etagRef.current = ''
            showNotice('设置已保存', 'good')
            await load(true)
          } catch (reason) { const msg = reason instanceof Error ? reason.message : String(reason); setSettingsError(msg); showNotice(`保存失败：${msg}`, 'bad') }
          finally { setSettingsSaving(false) }
        }, [settings, settingsModel, settingsSaving, showNotice, load])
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
          } catch (reason) { const msg = reason instanceof Error ? reason.message : String(reason); setSettingsError(msg); showNotice(`重置失败：${msg}`, 'bad') }
          finally { setSettingsSaving(false) }
        }, [settingsSaving, showNotice, load])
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
        const noticeEl = notice ? h('div', { className: `TH-web-notice TH-web-notice-${notice.tone || 'info'}`, role: 'status' },
          h('span', null, notice.text),
          h('button', { type: 'button', className: 'TH-web-btn', 'aria-label': '关闭提示', onClick: () => setNotice(null) }, '关闭')) : null
        if (!data) return h('div', { id: 'TH-web-root', className: 'TH-web-page' }, h('style', null, CSS),
          h('div', { className: 'TH-web-muted' }, loading ? '正在读取蓝镜数据…' : '暂无数据'),
          noticeEl,
          error ? h('div', { className: 'TH-web-err', role: 'alert' }, `读取失败：${error}`, h('button', { type: 'button', className: 'TH-web-btn', onClick: () => void load(true) }, '重试')) : null)
        const main = data.main || {}; const usage = data.usage || {}; const comps = data.compartments || []; const sessions = data.sessions || []
        const totals = usage.totals || []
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
            const foot = h('div', { className: 'TH-web-settings-foot' },
              h('button', { type: 'button', id: 'TH-web-settings-save-btn', className: 'TH-web-btn', disabled: settingsSaving, onClick: () => void saveSettings() }, settingsSaving ? '保存中…' : '保存设置'),
              h('button', { type: 'button', id: 'TH-web-settings-reset-btn', className: 'TH-web-btn', disabled: settingsSaving, onClick: () => void resetSettings() }, '恢复默认'),
              h('button', { type: 'button', className: 'TH-web-btn', disabled: settingsSaving, onClick: () => setSettingsOpen(false) }, '取消'))
            body = h(React.Fragment, null, sections, foot)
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
                h('a', { className: 'TH-web-btn', href: '/api/dsh-ran-scope/v2/export?range=all', download: 'ran-scope-usage.png' }, '导出 PNG'),
                h('button', { type: 'button', className: 'TH-web-btn', disabled: loading, onClick: () => void load(true) }, loading ? '刷新中…' : '刷新'))),
            noticeEl,
            settingsPanel,
            error ? h('div', { className: 'TH-web-err', role: 'alert' }, `读取失败：${error}`, h('button', { type: 'button', className: 'TH-web-btn', onClick: () => void load(true) }, '重试')) : null,
            h('div', { className: 'TH-web-grid' },
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '上下文压力'), h('div', { className: 'TH-web-value' }, main.pressureText || '—')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '上下文'), h('div', { className: 'TH-web-value' }, `${main.usedText || '—'} / ${main.windowText || '—'}`)),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '档位'), h('div', { className: 'TH-web-value' }, main.profileText || '—')),
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '状态'), h('div', { className: 'TH-web-value' }, main.stateText || '—'))),
            h('div', { className: 'TH-web-cols' },
              h('div', { className: 'TH-web-card' }, h('div', { className: 'TH-web-label' }, '用量总览'),
                h('table', { className: 'TH-web-table' }, h('tbody', null, totals.map((r, i) => h('tr', { key: i }, h('td', null, r[0]), h('td', null, r[1]))))),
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
                h('table', { className: 'TH-web-table' }, h('tbody', null, (main.breakdown?.rows || []).map((r, i) => h('tr', { key: i }, h('td', null, r[0]), h('td', null, r[1]))))),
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
