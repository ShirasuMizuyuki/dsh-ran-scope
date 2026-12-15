/**
 * 活动日志——适配器在验证期的可观测性层。
 *
 * 存在原因：宿主的 `ctx.logger` 输出不会被
 * Desktop 应用持久化（之后没有可检查的插件日志文件），而
 * 适配器的其他表保存的是*状态*，不是*历史*——它们能说明现在
 * 什么是真的，却永远说不清某次处理为何延迟或某次请求耗费多少。日志是
 * 决策与结果的仅追加记录，写入适配器自己的
 * SQLite 数据库，与状态放在一起，另加一个可选的供人阅读的镜像
 * 文件，供 `tail`/grep 使用。
 *
 * 隐私与大小纪律：绝不记录消息文本。调用于点传入
 * 计数、标签编号、token 估算、原因和时长；每个字符串都会
 * 被截断，每个数组都会由 {@link redactData} 限制上限，因此长会话
 * 不会让存储膨胀。
 *
 * 审阅端位于 `scripts/mc-report.mjs`，它以只读方式读取这张表，
 * 并打印每日汇总、关键指标和健康提示。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { errText } from "./types.js";
/**
 * 关闭上一次挂载遗留为打开状态的 historian 运行。hmr 重新挂载（或
 * 应用重启）会在运行进行中销毁存储，因此它的 `start`
 * 行永远不会有终止兄弟行——这与卡住的运行无法区分，
 * 并且是持续的验收失败。挂载时，新组合的
 * 运行不可能已经在进行中，因此每个仍打开的 start 都早于本进程，
 * 并且会得到恰好一个合成终止（`kind: 'adapter-remount'`）。审计
 * 不变量——start + 恰好一个终止——被恢复，而不是重写：
 * 原始 start 行保持不动。
 *
 * @returns 恢复的运行数量。
 */
export function recoverOrphanHistorianRuns(stores, journal) {
    const recovered = [];
    try {
        const rows = stores.listJournal({ kinds: ['historian'], limit: 10_000 });
        // Pass 1：已由上一次挂载入账的 start 会在合成终止上带有
        // `recoveredStartAt`。这些标记位于
        // 日志尾部——在它们修复的历史行之后——因此必须
        // 在配对之前收集，否则 supersede 分支会重新报告
        // 每次重新挂载时同一历史上的双重 start。
        const alreadyRecovered = new Set();
        for (const row of rows) {
            const data = row.data;
            if (data?.phase === 'failed' && typeof data.recoveredStartAt === 'number') {
                alreadyRecovered.add(`${row.sessionId ?? '-'}:${String(data.recoveredStartAt)}`);
            }
        }
        // Pass 2：配对扫描（按时间顺序）。
        const open = new Map();
        for (const row of [...rows].reverse()) {
            const phase = row.data?.phase;
            const key = row.sessionId ?? '-';
            if (phase === 'start') {
                // 一个会话中出现第二个 start 意味着第一个在仍打开时
                // 被取代了——配对映射会悄无声息地覆盖它（同样的
                // 形状被验收审计计为静默蒸发），所以
                // 被取代的 start 就在这里恢复。
                const previous = open.get(key);
                if (previous !== undefined && !alreadyRecovered.has(`${key}:${String(previous.at)}`)) {
                    recovered.push({ entry: previous, sessionId: row.sessionId });
                }
                open.set(key, row);
            }
            else if (phase === 'done' || phase === 'failed') {
                open.delete(key);
            }
        }
        for (const [key, start] of open) {
            if (!alreadyRecovered.has(`${key}:${String(start.at)}`)) {
                recovered.push({ entry: start, sessionId: key === '-' ? undefined : key });
            }
        }
    }
    catch {
        return 0;
    }
    let count = 0;
    for (const { entry: start, sessionId } of recovered) {
        try {
            journal.error('historian', 'historian run failed (adapter-remount): a previous mount was disposed before this run finished', {
                phase: 'failed',
                kind: 'adapter-remount',
                reason: 'the adapter remounted (hmr or restart) while the run was in flight',
                recovered: true,
                recoveredStartAt: start.at,
            }, sessionId);
            count += 1;
        }
        catch {
            /* 恢复失败绝不能阻塞挂载 */
        }
    }
    return count;
}
const LEVEL_RANK = { info: 0, warn: 1, error: 2 };
const MAX_STRING = 300;
const MAX_ARRAY = 20;
const MAX_DEPTH = 3;
/**
 * 限制一条记录的结构化负载：截断长字符串、限制数组、
 * 限制嵌套。消息内容一开始就绝不应传给这里；
 * 这是防止失误让存储膨胀的安全网。
 */
export function redactData(value, depth = 0) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean')
        return value;
    if (typeof value === 'string') {
        return value.length <= MAX_STRING ? value : `${value.slice(0, MAX_STRING)}…(${String(value.length)} chars)`;
    }
    if (value === undefined)
        return undefined;
    if (depth >= MAX_DEPTH)
        return '[depth]';
    if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ARRAY).map(item => redactData(item, depth + 1));
        return value.length > MAX_ARRAY ? [...items, `…(${String(value.length)} items)`] : items;
    }
    if (typeof value === 'object') {
        const source = value;
        const result = {};
        let index = 0;
        for (const [key, item] of Object.entries(source)) {
            if (index >= MAX_ARRAY) {
                result['…'] = 'more keys omitted';
                break;
            }
            if (item === undefined)
                continue;
            result[key] = redactData(item, depth + 1);
            index += 1;
        }
        return result;
    }
    return String(value);
}
/** 一条镜像行：`ISO LEVEL kind [session] summary {json}`。 */
export function formatJournalLine(entry) {
    const iso = new Date(entry.at).toISOString();
    const session = entry.sessionId === undefined ? '' : ` ${entry.sessionId.slice(0, 12)}`;
    const data = entry.data === undefined || Object.keys(entry.data).length === 0
        ? ''
        : ` ${JSON.stringify(entry.data)}`;
    return `${iso} ${entry.level.toUpperCase().padEnd(5)} ${entry.kind}${session} ${entry.summary}${data}\n`;
}
/** 打开时轮转一次镜像，使其不会无限增长。 */
function rotateMirror(path, maxBytes) {
    try {
        const size = statSync(path).size;
        if (size > maxBytes)
            renameSync(path, `${path}.1`);
    }
    catch {
        /* 文件缺失是正常的首次打开情况 */
    }
}
/**
 * 打开日志。清理和镜像轮转只在这里发生一次；之后每次
 * 写入都是单条小插入。日志失败绝不传播：它们
 * 通过宿主日志器报告，适配器继续工作（
 * 日志绝不能破坏一个回合）。
 */
export function openJournal(options) {
    const now = options.now ?? (() => Date.now());
    const retentionDays = options.retentionDays ?? 30;
    const mirrorMaxBytes = options.mirrorMaxBytes ?? 5 * 1024 * 1024;
    const resolveLevel = () => {
        if (typeof options.level !== 'function')
            return options.level ?? 'info';
        return options.level() ?? 'info';
    };
    const resolveMirror = () => {
        const path = typeof options.mirrorPath === 'function' ? options.mirrorPath() : options.mirrorPath;
        return typeof path === 'string' && path.length > 0 ? path : undefined;
    };
    /** 每个不同的镜像路径只准备一次（mkdir + 轮转）。 */
    const preparedMirrors = new Set();
    const prepareMirror = (path) => {
        if (preparedMirrors.has(path))
            return;
        preparedMirrors.add(path);
        try {
            mkdirSync(dirname(path), { recursive: true });
            rotateMirror(path, mirrorMaxBytes);
        }
        catch (error) {
            options.logger?.warn(`magic-context journal: mirror unavailable: ${errText(error)}`);
        }
    };
    try {
        const pruned = options.stores.pruneJournal(now() - retentionDays * 24 * 60 * 60_000);
        if (pruned > 0)
            options.logger?.info(`magic-context journal: pruned ${String(pruned)} entries past retention`);
    }
    catch (error) {
        options.logger?.warn(`magic-context journal: retention prune failed: ${errText(error)}`);
    }
    const write = (entry) => {
        try {
            options.stores.appendJournal(entry);
        }
        catch (error) {
            options.logger?.warn(`magic-context journal: write failed (${entry.kind}): ${errText(error)}`);
        }
        const mirror = resolveMirror();
        if (mirror !== undefined) {
            prepareMirror(mirror);
            try {
                appendFileSync(mirror, formatJournalLine(entry));
            }
            catch {
                /* 镜像是便利设施；数据库才是权威 */
            }
        }
    };
    const record = (level, kind, summary, data, sessionId) => {
        if (LEVEL_RANK[level] < LEVEL_RANK[resolveLevel()])
            return;
        const entry = {
            at: now(),
            level,
            kind,
            summary,
            ...sessionId === undefined ? {} : { sessionId },
            ...data === undefined ? {} : { data: redactData(data) },
        };
        write(entry);
        if (level === 'error')
            options.logger?.warn(`magic-context [${kind}] ${summary}`);
    };
    return {
        enabled: true,
        record,
        info: (kind, summary, data, sessionId) => record('info', kind, summary, data, sessionId),
        warn: (kind, summary, data, sessionId) => record('warn', kind, summary, data, sessionId),
        error: (kind, summary, data, sessionId) => record('error', kind, summary, data, sessionId),
        tail: (limit = 50, sessionId) => options.stores.listJournal({
            limit,
            ...sessionId === undefined ? {} : { sessionId },
        }),
        byKind: since => options.stores.journalByKind(since),
        /** 实时：无需重新打开即可跟随 getter 支持的 `mirrorPath` 选项。 */
        get mirrorPath() { return resolveMirror(); },
    };
}
