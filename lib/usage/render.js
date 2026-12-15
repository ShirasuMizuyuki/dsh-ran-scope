// 主机侧出图：把面板上的数字画成一张 PNG，写进包的 assets/ 目录，
// 通过桥接的 /dsh-go/v1/assets/<包名>/<文件> 给 App 显示（点开是图片页）。
//
// 画图用 Python + Pillow（系统自带或 pip 装上即可）。没有它时按钮给一句
// 人话提示，其余功能不受影响。
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { totalTokens } from './tally.js'
import { displayCompact, hitRateText, sanitizeLabel, sourceLabel, words } from './view.js'
import { resolveExecutable } from './exec.js'

const PKG_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const SCRIPT = join(PKG_DIR, 'scripts', 'render.py')
const ASSETS_DIR = join(PKG_DIR, 'assets')
const KEEP_IMAGES = 3
const execFileAsync = promisify(execFile)

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' })

/** execFile + 真实取消：杀掉确切的子进程并等待其 close 后再清理。 */
function execFileWithSignal(bin, args, options, signal) {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let child
    let aborted = false
    const onAbort = () => {
      aborted = true
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
    }
    const done = (error, stdout, stderr) => {
      signal?.removeEventListener('abort', onAbort)
      if (aborted) reject(abortError())
      else if (error) reject(error)
      else resolve({ stdout, stderr })
    }
    try {
      child = execFile(bin, args, options, done)
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
  })
}

const COLORS = { all: '#3D6FD6', session: '#258051', today: '#CA6328', week: '#167F84', month: '#8554BB' }

// PNG 的模型/来源两列比面板窄；先清洗换行/控制字符，再裁到这两列放得下的长度。
const IMAGE_MODEL_MAX = 28
const IMAGE_SOURCE_MAX = 18
/** 崩溃的渲染可能留下其 0700 临时目录；在下次绘制时清理它。 */
const STALE_TEMP_MS = 60 * 60 * 1000
/** Node 的递归 mkdir 在这些路径上可能永远打转；绝不要给它传它们下面的路径。 */
const PSEUDO_FS_ROOTS = process.platform === 'win32' ? [] : ['/proc', '/sys', '/dev']

const isPseudoFsPath = (target) => {
  let resolved
  try {
    resolved = resolve(target)
  } catch {
    return true
  }
  return PSEUDO_FS_ROOTS.some((root) => resolved === root || resolved.startsWith(root + sep))
}

/**
 * 创建 `dir`，绝不调用 `mkdirSync({ recursive: true })`。在某些
 * 伪文件系统上，Node 的递归 mkdir 会在同步循环中永远打转
 * （审计 V-02：TMPDIR 下的 /proc 路径把整个宿主卡在 95% CPU），因此
 * 我们走到第一个存在的祖先，然后逐段创建。
*/
export function safeEnsureDir(dir) {
  if (typeof dir !== 'string' || dir === '') return false
  let target
  try {
    target = resolve(dir)
  } catch {
    return false
  }
  if (isPseudoFsPath(target)) return false
  const missing = []
  let cursor = target
  while (true) {
    let stat
    try {
      stat = statSync(cursor)
    } catch {
      stat = undefined
    }
    if (stat !== undefined) {
      if (!stat.isDirectory()) return false
      break
    }
    missing.push(cursor)
    const parent = dirname(cursor)
    if (parent === cursor || missing.length > 32) return false
    cursor = parent
  }
  for (const segment of missing.reverse()) {
    try {
      mkdirSync(segment)
    } catch (error) {
      if (error?.code !== 'EEXIST') return false
    }
    try {
      if (!statSync(segment).isDirectory()) return false
    } catch {
      return false
    }
  }
  return true
}

/** 删除超过一小时的遗留 `dsh-usage-*` 临时目录（崩溃的渲染）。 */
function cleanStaleTempDirs(root, now = Date.now()) {
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith('dsh-usage-')) continue
      const path = join(root, name)
      try {
        if (now - statSync(path).mtimeMs > STALE_TEMP_MS) rmSync(path, { recursive: true, force: true })
      } catch {
        // 尽力而为 
      }
    }
  } catch {
    // 根目录不可读：下次绘制直接使用另一个候选 
  }
}

/** 在第一个可用的候选下创建一个私有（0700）临时目录。 */
export function pickTempDir(ledger, now = Date.now()) {
  const candidates = [tmpdir(), process.env.TMPDIR, process.env.TMP, process.env.TEMP]
  if (typeof ledger?.home === 'string' && ledger.home !== '') {
    candidates.push(join(ledger.home, 'cache', 'dsh-ran-scope-usage', 'tmp'))
  }
  const seen = new Set()
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    let root
    try {
      root = resolve(candidate)
    } catch {
      continue
    }
    if (seen.has(root)) continue
    seen.add(root)
    if (!safeEnsureDir(root)) continue
    cleanStaleTempDirs(root, Date.now())
    try {
      return mkdtempSync(join(root, 'dsh-usage-'))
    } catch {
      // 试下一个候选 
    }
  }
  return undefined
}

let pythonState
let pythonFailedAt = 0
/** 解析得到的解释器（"python3" 或 "python"）；一旦可用即缓存。 */
let pythonBin
/** 进行中的异步探测，让并发绘制共享同一次快速检查。 */
let rendererPromise

/** 候选解释器，按探测顺序排列。 */
function pythonCandidates() {
  const candidates = []
  const override = String(process.env.DSH_TOKEN_USAGE_PYTHON ?? '').trim()
  if (override !== '') candidates.push(override)
  for (const fixed of ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3', '/system/bin/python3']) {
    candidates.push(fixed)
  }
  // PATH 查找会拒绝全局可写目录（adb shell 的 PATH 可能包含它们）。
  for (const name of ['python3', 'python']) {
    const resolved = resolveExecutable(name)
    if (resolved !== undefined) candidates.push(resolved)
  }
  return [...new Set(candidates)]
}

/**
 * 此宿主是否能绘制卡片（python3 + Pillow）。同步探测保留
 * 用于测试和兼容性；图像导出使用 ensureRenderer()，这样缓慢/挂起的
 * 解释器不会阻塞宿主的事件循环。
*/
export function canRender() {
  if (pythonState === true) return true
  // 探测可能阻塞到超时；不要每次点击都重复探测。
  if (pythonFailedAt !== 0 && Date.now() - pythonFailedAt < 60_000) return false
  for (const bin of pythonCandidates()) {
    try {
      execFileSync(bin, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL' })
      pythonBin = bin
      pythonState = true
      return true
    } catch {
      // 试下一个名称
    }
  }
  pythonState = false
  pythonFailedAt = Date.now()
  return false
}

/**
 * canRender() 的异步版本：同样的候选/超时，但挂起的解释器
 * 只会延迟待处理的导出，而不会冻结插件宿主。失败的
 * 探测不会缓存太久：安装 Pillow 后应无需重启即可生效。
*/
export function ensureRenderer() {
  if (pythonState === true && typeof pythonBin === 'string') return Promise.resolve(pythonBin)
  if (rendererPromise === undefined) {
    rendererPromise = probeAsync().finally(() => {
      rendererPromise = undefined
    })
  }
  return rendererPromise
}

async function probeAsync() {
  for (const bin of pythonCandidates()) {
    try {
      await execFileAsync(bin, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL' })
      pythonBin = bin
      pythonState = true
      return bin
    } catch {
      // 试下一个名称
    }
  }
  pythonState = false
  pythonFailedAt = Date.now()
  throw new Error('missing-python')
}

const clock = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const stamp = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Python 渲染器绘制的 JSON。 */
export function cardData({ ledger, scope, locale, now = Date.now() }) {
  const w = words(locale)
  const en = words('en-US')
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const sessionCoverage = sessionId !== null ? ledger.sessionCacheCoverage(sessionId) : undefined
  const today = ledger.window(1)
  const week = ledger.window(7)
  const month = ledger.window(30)
  const all = ledger.allTime()
  const weekCovered = ledger.coveredDays(7)
  const monthCovered = ledger.coveredDays(30)
  const todayCoverage = ledger.windowCacheCoverage(1)
  const weekCoverage = ledger.windowCacheCoverage(7)
  const monthCoverage = ledger.windowCacheCoverage(30)
  const average = (totals, covered) => (totals.calls === 0 ? '—' : displayCompact(Math.round(totalTokens(totals) / Math.max(1, covered))))
  const hit = (totals, coverage) => hitRateText(totals, coverage)
  const row = (wordsFor, label, totals, color, extra, coverage) => ({
    label,
    value: totals === undefined ? '—' : displayCompact(totalTokens(totals)),
    unit: wordsFor.tokens,
    meta: `${wordsFor.hit} ${hit(totals, coverage)}`,
    extra,
    color,
  })
  const buildRows = (wordsFor) => {
    const rows = [
      row(
        wordsFor,
        wordsFor.all,
        all,
        COLORS.all,
        `${wordsFor.inputTotal} ${displayCompact(all.input + all.cached + all.cacheWrite)} · ${wordsFor.output} ${displayCompact(all.output)}`,
        ledger.allCacheCoverage(),
      ),
    ]
    if (sessionId !== null) {
      const extra = session !== undefined
        ? `${wordsFor.inputTotal} ${displayCompact(session.input + session.cached + session.cacheWrite)} · ${wordsFor.output} ${displayCompact(session.output)}`
        : ''
      rows.push(row(wordsFor, wordsFor.session, session, COLORS.session, extra, sessionCoverage))
    }
    rows.push(
      row(
        wordsFor,
        wordsFor.today,
        today,
        COLORS.today,
        `${wordsFor.inputTotal} ${displayCompact(today.input + today.cached + today.cacheWrite)} · ${wordsFor.output} ${displayCompact(today.output)}`,
        todayCoverage,
      ),
      row(wordsFor, wordsFor.week, week, COLORS.week, `${wordsFor.daily} ${average(week, weekCovered)} · ${wordsFor.days} ${weekCovered}`, weekCoverage),
      row(wordsFor, wordsFor.month, month, COLORS.month, `${wordsFor.daily} ${average(month, monthCovered)} · ${wordsFor.days} ${monthCovered}`, monthCoverage),
    )
    return rows
  }
  const localeFor = (wordsFor) => (wordsFor === en ? 'en-US' : locale ?? 'zh-CN')
  const buildModels = (wordsFor) =>
    ledger.todayModels(6).map(([provider, model, tokens]) => ({
      name: sanitizeLabel(model, IMAGE_MODEL_MAX),
      source: sanitizeLabel(sourceLabel(provider, localeFor(wordsFor)), IMAGE_SOURCE_MAX),
      value: displayCompact(tokens),
    }))
  const rows = buildRows(w)
  const models = buildModels(w)
  const data = {
    title: w.title,
    subtitle: clock(now),
    rows,
    modelsTitle: w.models,
    models,
    modelCol: w.modelCol,
    sourceCol: w.sourceCol,
    tokensCol: w.tokensCol,
    footer: w.imageFooter,
  }
  // 如果宿主没有 CJK 字体，render.py 会绘制这组英文标签，而不是
  // 默默把卡片填满豆腐块（审计 V-04）。
  if (w !== en) {
    const enRows = buildRows(en)
    const enModels = buildModels(en)
    data.fallback = {
      title: en.title,
      modelsTitle: en.models,
      modelCol: en.modelCol,
      sourceCol: en.sourceCol,
      tokensCol: en.tokensCol,
      footer: en.imageFooter,
      rows: enRows.map((item) => ({ label: item.label, meta: item.meta, extra: item.extra })),
      models: enModels.map((item) => ({ source: item.source })),
    }
  }
  return data
}

/** 拒绝通过符号链接的 assets 目录写入卡片图片。 */
function assertAssetsInsidePackage() {
  const pkg = realpathSync(PKG_DIR)
  let assets
  try {
    assets = realpathSync(ASSETS_DIR)
  } catch {
    return // 尚未创建：下面的 safeEnsureDir 会创建一个真实目录
  }
  if (assets !== pkg && !assets.startsWith(pkg + sep)) throw new Error('assets-dir-outside-package')
}

function prune(current, protectedNames = [], keep = KEEP_IMAGES) {
  try {
    // 旧版本命名文件时没有随机后缀；保留两者可匹配，这样
    // 上一版本的陈旧图片仍会被清理。
    const entries = readdirSync(ASSETS_DIR)
      .filter((name) => /^usage-\d{8}-\d{6}(-[a-z0-9]+)?\.png$/.test(name))
      .map((name) => ({ name, mtime: statSync(join(ASSETS_DIR, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    const keepNames = new Set(entries.slice(0, keep).map((entry) => entry.name))
    if (current !== undefined) keepNames.add(current)
    // 其他聊天的面板可能仍在显示自己的卡片。
    for (const name of protectedNames) keepNames.add(name)
    for (const entry of entries) if (!keepNames.has(entry.name)) rmSync(join(ASSETS_DIR, entry.name), { force: true })
  } catch {
    // 没有目录或删不掉都不影响这次出图
  }
}

/**
 * 渲染一张卡片并返回面板所需的内容：桥接 URL、其宽高比
 * 以及一行说明文字。宿主无法绘制时抛出。
 * @param {{ ledger: any, scope?: any, locale?: string, now?: number, outDir?: string, protectedFiles?: string[], signal?: AbortSignal }} options
*/
export async function renderUsageImage({ ledger, scope, locale, now = Date.now(), outDir = ASSETS_DIR, protectedFiles = [], signal }) {
  if (signal?.aborted) throw abortError()
  let bin
  try {
    bin = await ensureRenderer()
  } catch {
    throw new Error('missing-python')
  }
  if (signal?.aborted) throw abortError()
  const data = cardData({ ledger, scope, locale, now })
  if (outDir === ASSETS_DIR) assertAssetsInsidePackage()
  if (!safeEnsureDir(outDir)) throw new Error('assets-dir-unwritable')
  // 始终是六个小写 base36 字符：prune/prepack 模式依赖这一点。
  const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  const base = `usage-${stamp(now)}-${suffix}`
  const file = join(outDir, `${base}.png`)
  const tempDir = pickTempDir(ledger, now)
  if (tempDir === undefined) throw new Error('no-temp-dir')
  const input = join(tempDir, 'card.json')
  writeFileSync(input, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 })
  let size = { width: 1080, height: 1500 }
  try {
    // 不写 .pyc：渲染脚本在包目录里，别让每次出图往 scripts/__pycache__ 塞字节码。
    const { stdout } = await execFileWithSignal(bin, [SCRIPT, input, file], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1 << 20,
      killSignal: 'SIGKILL',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    }, signal)
    try { chmodSync(file, 0o600) } catch { /* 在某些没有权限模式的文件系统上尽力而为 */ }
    if (stdout) size = JSON.parse(stdout)
  } catch (error) {
    rmSync(file, { force: true }) // 绝不留下写了一半的卡片
    throw error
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  if (outDir === ASSETS_DIR) {
    const protectedNames = []
    for (const item of protectedFiles) {
      const name = basename(String(item))
      if (name !== '' && name !== `${base}.png`) protectedNames.push(name)
    }
    prune(basename(file), protectedNames)
  }
  const today = ledger.window(1)
  const tokens = displayCompact(totalTokens(today))
  const hit = hitRateText(today, ledger.windowCacheCoverage(1))
  const w = words(locale)
  // App 只认两种 image src：data:image 内联，或 asset:<包内 assets 下的路径>；
  // 后者由 App 自己拼成 /dsh-go/v1/assets/<包名>/<路径> 并带凭据去取。
  return {
    src: `asset:${basename(file)}`,
    aspect: Math.round((size.width / size.height) * 1000) / 1000,
    caption: `${w.today} ${tokens} tokens · ${w.hit} ${hit}`,
    // 语言无关的元数据，让 imagePanelData() 能在
    // app 切换语言后重建说明文字（PNG 本身保留旧语言）。
    tokens,
    hit,
    file,
  }
}
