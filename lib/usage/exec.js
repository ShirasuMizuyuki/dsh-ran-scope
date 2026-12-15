// 可执行文件查找：已 root 的手机或由 `adb shell` 启动的主机无法
// 劫持它：相对路径或他人可写的 PATH 条目绝不被信任。
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

// 仅限原生 PE 二进制：`execFile` 无法原生运行 `.cmd`/`.bat`（Node
// 对它们需要 shell），也无法运行无扩展名的 npm bash shim，因此返回它们
// 会“成功”解析，然后执行失败。Windows 安装
// 因此在安装器增加 `shell: true` 路径之前不受支持。
const WINDOWS_EXTENSIONS = ['.exe', '.com']
/** 当前组或所有人可写：其他用户可能替换其内容。 */
const WRITABLE_MODE = 0o022
/**
 * 内核伪文件系统：在这些路径下调用 `mkdirSync(path, { recursive: true })`
 * 可能无限自旋（父目录已存在时 mkdir 返回 ENOENT），因此
 * 被投毒的 DSH_HOME/HOME 绝不能进入递归 mkdir。
 */
const PSEUDO_FS_ROOTS = ['/proc', '/sys', '/dev']

/** 当 `path` 解析到 /proc、/sys 或 /dev 下时为真。 */
export function isPseudoFsPath(path) {
  if (typeof path !== 'string' || path === '') return false
  let resolved
  try {
    resolved = resolve(path)
  } catch {
    return false
  }
  return PSEUDO_FS_ROOTS.some((root) => resolved === root || resolved.startsWith(`${root}/`))
}

/**
 * 像 shell 一样解析可执行文件，但跳过相对 PATH 条目和
 * 任何第三方可写路径（例如 Android 上的 /data/local/tmp、许多主机上的 /tmp、
 * 组可写的工具目录）。返回绝对路径，找不到安全项时返回 undefined。
 */
function trustedPath(path) {
  const uid = process.getuid?.()
  const check = (full) => {
    let current = resolve(full)
    for (;;) {
      const st = lstatSync(current)
      if (uid !== undefined && st.uid !== 0 && st.uid !== uid) return false
      if (st.isSymbolicLink()) {
        if (!check(realpathSync(current))) return false
      } else if ((st.mode & WRITABLE_MODE) !== 0) return false
      const parent = dirname(current)
      if (parent === current) return true
      current = parent
    }
  }
  return check(path) && check(realpathSync(path))
}

export function resolveExecutable(name) {
  if (typeof name !== 'string' || name === '') return undefined
  const isWindows = process.platform === 'win32'
  const extensions = isWindows ? WINDOWS_EXTENSIONS : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    // 相对条目会使返回路径也变成相对路径，而调用方
    // 会再次通过 PATH 执行它（依赖 cwd 的劫持）。
    if (!isAbsolute(dir)) continue
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch {
      continue
    }
    if (!dirStat.isDirectory()) continue
    if ((dirStat.mode & WRITABLE_MODE) !== 0) continue
    for (const extension of extensions) {
      const candidate = join(dir, name + extension)
      try {
        const fileStat = statSync(candidate)
        if (!fileStat.isFile()) continue
        if (!trustedPath(candidate)) continue
        if ((fileStat.mode & WRITABLE_MODE) !== 0) continue
        if (!isWindows) accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // 继续查找
      }
    }
  }
  return undefined
}

/**
 * 在不抛异常的情况下解析 `$DSH_HOME`：Android 应用 uid 可能没有 passwd
 * 条目（os.homedir() 会抛异常），且 HOME="" 或 "/" 不可用。
 */
export function resolveHome(explicit) {
  const pick = (value) => {
    const text = String(value ?? '').trim()
    if (text === '' || text === '/' || text === '\\') return ''
    // 位于 /proc、/sys 或 /dev 下的 home 会使下游每次递归 mkdir 都挂起。
    if (isPseudoFsPath(text)) return ''
    return text
  }
  const configured = pick(explicit ?? process.env.DSH_HOME)
  if (configured !== '') return configured
  for (const name of ['HOME', 'USERPROFILE']) {
    const value = pick(process.env[name])
    if (value !== '') return join(value, '.dsh')
  }
  try {
    const home = pick(os.homedir())
    if (home !== '') return join(home, '.dsh')
  } catch {
    // Android 应用 uid 上的 SystemError
  }
  try {
    const fallback = join(process.cwd(), '.dsh')
    if (!isPseudoFsPath(fallback)) return fallback
  } catch {
    // cwd 已消失：回退到相对路径
  }
  try {
    const temp = join(os.tmpdir(), '.dsh')
    if (!isPseudoFsPath(temp)) return temp
  } catch {
    // tmpdir 不可用
  }
  return '.dsh'
}
