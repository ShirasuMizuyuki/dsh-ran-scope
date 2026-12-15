/**
 * 跨项目漂移检测（DSH 对 OpenCode 拥有而
 * DSH 没有的信号——per-turn working directory——的答案）。
 *
 * OpenCode 会话携带 `directory`，宿主随工作移动而更新；Magic
 * Context 据此键控其 session→project 绑定。DSH 会话在创建时冻结 `cwd`
 * 且从不说明工作现在发生在哪里——在 project1 中打开的 agent
 * 开始编辑 project2 时，产生的事实完全没有宿主侧作用域信号。
 * 我们无法在写入时修复（`ctx_memory` 上的 `project`
 * 参数是模型作用域的逃生口），但我们可以
 * OBSERVE 它：本轮自身的文本会提到正在处理的路径，且
 * 每个路径解析到一个 git 根。与会话自身
 * 根不同的根即为漂移——值得一条 warn 级 journal 行，以便报告量化
 * 跨项目会话实际发生的频率。
 *
 * 成本纪律：轮次文本只用一次正则扫描；仅对
 * 本进程中前所未见的目录前缀启动一次同步的
 * `git rev-parse --show-toplevel`（3s 超时，永久缓存——项目
 * 在此进程生命期间不会改变根）。一切 fail-open：
 * 任何错误都意味着“未观察到漂移”，绝不抛出错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
const rootCache = new Map();
/** 每轮最多探测这么多个未见目录的 git（噪音防护）。 */
const MAX_PROBES_PER_TURN = 8;
/** 绝对路径候选：Windows 盘符/UNC，或 POSIX 绝对路径。 */
const PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'`<>|;*?]{2,180}|\/(?:home|Users|mnt|data|srv|opt)[^\s"'`<>|;*?]{2,180})/g;
/** 对目录执行 `git rev-parse --show-toplevel`，在进程内缓存。 */
function gitRootOf(dir) {
    const key = dir.replace(/\\/g, '/').replace(/[/\\]+$/, '');
    const cached = rootCache.get(key);
    if (cached !== undefined)
        return cached;
    // 提到的路径可能是假设性的（文本计划创建的文件），
    // 因此其所在目录可能不存在——向上走到最近的存在祖先
    // 并从此解析；git 自身会找到包含它的根。
    let probeDir = null;
    let cursor = dir;
    for (let hops = 0; hops < 8; hops += 1) {
        if (existsSync(cursor)) {
            probeDir = cursor;
            break;
        }
        const parent = dirname(cursor);
        if (parent === cursor)
            break;
        cursor = parent;
    }
    let root = null;
    if (probeDir !== null) {
        try {
            const probe = spawnSync('git', ['rev-parse', '--show-toplevel'], {
                cwd: probeDir,
                timeout: 3000,
                windowsHide: true,
                encoding: 'utf8',
            });
            const stdout = typeof probe.stdout === 'string' ? probe.stdout.trim() : '';
            if (probe.status === 0 && stdout !== '')
                root = stdout.replace(/\\/g, '/');
        }
        catch {
            root = null;
        }
    }
    rootCache.set(key, root);
    return root;
}
function isInside(candidate, root) {
    const c = candidate.replace(/\\/g, '/').toLowerCase();
    const r = root.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    return c === r || c.startsWith(r + '/');
}
/**
 * 扫描一轮文本中的绝对路径，解析每个路径的 git 根
 * （带缓存），并报告对会话自身而言外来的根。返回
 * `undefined` 表示无可报告内容：没有路径、没有会话 cwd，
 * 或每个观察到的根都是会话自身的。
 */
export function detectProjectDrift(text, sessionCwd) {
    if (typeof text !== 'string' || text.length < 8)
        return undefined;
    if (sessionCwd === undefined || sessionCwd === '')
        return undefined;
    const sessionRoot = gitRootOf(sessionCwd);
    if (sessionRoot === null)
        return undefined;
    let probes = 0;
    const foreign = new Set();
    for (const match of text.matchAll(PATH_RE)) {
        if (probes >= MAX_PROBES_PER_TURN)
            break;
        const raw = match[0].replace(/[.,;:)\]]+$/, '');
        // 向上走几层父目录：提到的可能是仓库深处的文件，
        // 其更近的目录反正已以另一种拼写缓存在别处。
        const dir = raw.replace(/[\\/][^\\/]+$/, '');
        if (dir === '' || rootCache.has(dir.replace(/\\/g, '/'))) {
            // 已知的：直接查询缓存，不花费探测。
            const known = rootCache.get(dir.replace(/\\/g, '/'));
            if (known !== null && known !== undefined && !isInside(known, sessionRoot) && !isInside(sessionRoot, known)) {
                foreign.add(known);
            }
            continue;
        }
        probes += 1;
        const root = gitRootOf(dir);
        if (root !== null && !isInside(root, sessionRoot) && !isInside(sessionRoot, root)) {
            foreign.add(root);
        }
    }
    if (foreign.size === 0)
        return undefined;
    return { sessionRoot, foreignRoots: [...foreign].sort() };
}
