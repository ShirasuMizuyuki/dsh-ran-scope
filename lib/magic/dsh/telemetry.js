import { SCHEMA_VERSION } from "../core/stores.js";
const DAY_MS = 24 * 60 * 60_000;
/**
 * 规范化 `?session=` 查询值。
 * @param raw - 请求 URL 的第一个 `session` 参数。
 * @returns Session id，若缺失/为空则返回 undefined（全存储范围）。
 */
export function sessionOf(raw) {
    if (raw === null || raw === undefined)
        return undefined;
    const value = raw.trim();
    return value === '' ? undefined : value;
}
/** 规范化服务端消息拆分：限制到 messageTokens，保留 null。 */
export function normalizeMessageComposition(raw, messageTokens) {
    if (raw === undefined)
        return null;
    if (!Number.isFinite(messageTokens) || messageTokens <= 0)
        return null;
    const num = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    const rows = {
        conversation: num(raw?.conversation),
        toolCalls: num(raw?.toolCalls),
        compartments: num(raw?.compartments),
        memories: num(raw?.memories),
        profile: num(raw?.profile),
        other: num(raw?.other),
    };
    const classified = ['conversation', 'toolCalls', 'compartments', 'memories', 'profile'];
    const sum = classified.reduce((total, key) => total + (rows[key] ?? 0), 0);
    if (sum > messageTokens) {
        const ratio = messageTokens / sum;
        const scaled = {};
        const fractions = [];
        let used = 0;
        for (const key of classified) {
            const value = rows[key];
            if (value === null)
                continue;
            const exact = value * ratio;
            const base = Math.floor(exact);
            scaled[key] = base;
            used += base;
            fractions.push({ key, fraction: exact - base });
        }
        fractions.sort((a, b) => b.fraction - a.fraction);
        let remaining = Math.max(0, messageTokens - used);
        for (const entry of fractions) {
            if (remaining <= 0)
                break;
            scaled[entry.key] = (scaled[entry.key] ?? 0) + 1;
            remaining -= 1;
        }
        for (const key of classified) {
            if (rows[key] !== null)
                rows[key] = scaled[key] ?? 0;
        }
        return { ...rows, other: 0, residualTokens: Math.max(0, Math.round(sum - messageTokens)) };
    }
    // `other` 和 `residualTokens` 由宿主总量推导，绝不
    // 信任调用方：契约是 classified + other <=
    // messageTokens，而 residualTokens 只报告实际运行过的缩放。
    return {
        ...rows,
        other: Math.max(0, messageTokens - sum),
        residualTokens: 0,
    };
}
export function createTelemetryService(deps) {
    const now = deps.now ?? Date.now;
    const pollMs = deps.pollMs ?? 2_000;
    const streams = new Set();
    /**
     * 曾接入的浏览器端，以及最新一个接入的时间。
     *
     * 摘要中的 `sseClients` 是浏览器端确实连接并接收日志行的
     * 唯一机器可读证据——没有它，
     * “UI 显示了什么吗？”只能靠看屏幕回答。
     */
    let attachedTotal = 0;
    let lastAttachedAt;
    /** 某范围最新的日志行，或 undefined。 */
    const newestOf = (sessionId) => {
        try {
            return deps.stores.listJournal({
                limit: 1,
                ...sessionId === undefined ? {} : { sessionId },
            })[0];
        }
        catch {
            return undefined;
        }
    };
    /** 某范围内某一类的最新日志行，或 undefined。 */
    const latestKind = (kind, sessionId) => {
        try {
            return deps.stores.listJournal({
                kinds: [kind],
                limit: 1,
                ...sessionId === undefined ? {} : { sessionId },
            })[0];
        }
        catch {
            return undefined;
        }
    };
    /** 最新某类行中的一个数值字段，不可用时为 null。 */
    const latestNumber = (kind, field, sessionId) => {
        const value = latestKind(kind, sessionId)?.data?.[field];
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
    };
    /** 某范围最新的 `memory-recall` 行，或 undefined。 */
    const latestRecall = (sessionId) => latestKind('memory-recall', sessionId);
    /**
     * 此范围正在处理的项目，从最新召回读取：
     * 若指定了 Session，用该 Session 自己的；否则用全局最近的一条。
     */
    const project = (sessionId) => {
        const recall = latestRecall(sessionId);
        const identity = recall?.data?.identity;
        const memories = recall?.data?.rows;
        return {
            ...typeof identity === 'string' ? { identity } : {},
            ...typeof memories === 'number' ? { memories } : {},
        };
    };
    const health = (sessionId) => {
        const since = now() - DAY_MS;
        // RUNNING 进程报告的错误，而不是过去一天的错误。该胶囊是
        // 实时健康徽章：重启后绝不能继续标出当前构建
        // 已经修复的失败（historian token 上限失败曾保持
        // 红色一整天，直到有了这个）。
        const bootSince = deps.startedAt === undefined ? since : Math.max(deps.startedAt, since);
        /** 首次命中即捕获：日志行按最新优先迭代，因此某字段的
         * 最新读数会最先到达。 */
        const firstNum = (current, value) => current === undefined && typeof value === 'number' ? value : current;
        // 24h 计数器：kind → 聚合字段（单次扫描；错误级别内联处理）。
        const KIND_COUNTS = {
            pass: 'passes24h',
            'drop-landed': 'drops24h',
            'compartment-published': 'compartments24h',
            'emergency-reclaim': 'emergency24h',
            'memory-promote': 'promote24h',
        };
        const h = { passes24h: 0, drops24h: 0, compartments24h: 0, emergency24h: 0, promote24h: 0 };
        let errors24h = 0;
        let errorsSinceBoot = 0;
        let reclaimed24h = 0;
        let lastPressure;
        let lastTokens;
        let lastContextWindow;
        let surfaceTokens;
        let surfaceWindow;
        try {
            for (const row of deps.stores.journalByKind(since, sessionId)) {
                if (row.level === 'error')
                    errors24h += row.count;
                const field = KIND_COUNTS[row.kind];
                if (field !== undefined)
                    h[field] = (h[field] ?? 0) + row.count;
            }
            for (const row of deps.stores.journalByKind(bootSince, sessionId)) {
                if (row.level === 'error')
                    errorsSinceBoot += row.count;
            }
            // 胶囊的那个数字：最新压力读数，加上 24h 净
            // execute 带实际产生的回收（负增量之和）。
            for (const entry of deps.stores.listJournal({ limit: 300, ...(sessionId === undefined ? {} : { sessionId }) })) {
                if (entry.kind === 'context-pressure' && entry.data !== undefined) {
                    // 原生计量器自己的数字（contextPressure 投影）：
                    // 投影占用率回答下一个请求，而下面的 pass
                    // 账本只会在管理处理运行时变化。只要存在读数
                    // 就优先使用——最新行按迭代顺序胜出。
                    lastTokens = firstNum(lastTokens, entry.data.projectedTokens);
                    lastContextWindow = firstNum(lastContextWindow, entry.data.contextWindow);
                    if (lastPressure === undefined && typeof entry.data.projectedTokens === 'number' && typeof entry.data.contextWindow === 'number' && entry.data.contextWindow > 0) {
                        lastPressure = entry.data.projectedTokens / entry.data.contextWindow * 100;
                    }
                    continue;
                }
                if (entry.kind !== 'pass' || entry.data === undefined)
                    continue;
                lastPressure = firstNum(lastPressure, entry.data.pressure);
                // 压缩后的 SURFACE 账目（仅 execute 处理），与
                // 上面的投影占用分开：真实性的分母不同。
                if (entry.data.decision === 'execute') {
                    surfaceTokens = firstNum(surfaceTokens, entry.data.tokensBefore);
                    surfaceWindow = firstNum(surfaceWindow, entry.data.contextWindow);
                    const delta = entry.data.tokensDelta;
                    if (typeof delta === 'number' && delta < 0)
                        reclaimed24h += -delta;
                }
                lastTokens = firstNum(lastTokens, entry.data.tokensBefore);
                lastContextWindow = firstNum(lastContextWindow, entry.data.contextWindow);
            }
        }
        catch {
            /* 锁住或缺失的表绝不能破坏 UI */
        }
        // 边界是全存储事实：读取一次，同时服务限定范围和
        // 全存储字段（读取失败则保持为零——仅用于诊断）。
        let boundsRows = 0;
        let boundsNewest;
        try {
            const bounds = deps.stores.journalBounds();
            boundsRows = bounds.rows;
            boundsNewest = bounds.newest;
        }
        catch {
            /* 诊断字段降级为零 */
        }
        const journalRows = sessionId === undefined
            ? boundsRows
            : (() => {
                try {
                    return deps.stores.journalByKind(undefined, sessionId).reduce((total, row) => total + row.count, 0);
                }
                catch {
                    return 0;
                }
            })();
        const lastEventAt = sessionId === undefined ? boundsNewest : newestOf(sessionId)?.at;
        let memoryStats;
        let maintenanceLast;
        try {
            // KPI 必须统计头部报告的同一个项目，否则全局
            // 摘要会在一个项目的身份上方显示另一个项目的总数
            //（实测：身份 git:93eea8… 带着 101 行，却属于
            // git:a81f6372…，因为回退路径选择了服务多个会话的进程中
            // 最先见到的身份）。`project()` 从该范围的
            // 最新召回解析它——来源与 `project.identity` 相同。
            const scopeIdentity = project(sessionId).identity;
            memoryStats = deps.memoryStats?.(sessionId, typeof scopeIdentity === 'string' ? scopeIdentity : undefined);
            maintenanceLast = deps.maintenanceLast?.();
        }
        catch {
            /* stats 只是面板装饰；绝不能让它们破坏摘要 */
        }
        // ── v2 增量字段 ────────────────────────────────────────────────
        // 每个字段都失败放行。会话派生字段在全局范围内
        // 被省略；会话在其来源缺失时会得到显式 null。
        let adapterVersion;
        try {
            adapterVersion = deps.adapterVersion?.();
        }
        catch {
            adapterVersion = undefined;
        }
        let policy;
        try {
            policy = deps.policy?.();
        }
        catch {
            policy = undefined;
        }
        let contextBreakdown = null;
        let messageComposition = null;
        let historian = null;
        let queue = null;
        let memory = null;
        let surface = null;
        if (sessionId !== undefined) {
            try {
                const raw = deps.projection?.(sessionId)?.contextBreakdown;
                if (typeof raw?.systemTokens === 'number'
                    && typeof raw.toolsTokens === 'number'
                    && typeof raw.messageTokens === 'number') {
                    contextBreakdown = {
                        systemTokens: raw.systemTokens,
                        toolsTokens: raw.toolsTokens,
                        messageTokens: raw.messageTokens,
                    };
                    messageComposition = normalizeMessageComposition(deps.messageComposition?.(sessionId, raw.messageTokens), raw.messageTokens);
                }
            }
            catch {
                contextBreakdown = null;
                messageComposition = null;
            }
            try {
                const raw = deps.historian?.(sessionId);
                historian = raw === undefined ? null : {
                    running: raw.running === true,
                    compartments: typeof raw.compartments === 'number' ? raw.compartments : null,
                    coveredTokens: typeof raw.coveredTokens === 'number' ? raw.coveredTokens : null,
                    lastPublishedAt: typeof raw.lastPublishedAt === 'number' ? raw.lastPublishedAt : null,
                };
            }
            catch {
                historian = null;
            }
            try {
                const pending = deps.stores.listPendingDrops(sessionId);
                queue = { pendingDrops: pending.length, tags: pending };
            }
            catch {
                queue = null;
            }
            memory = memoryStats === undefined ? null : {
                total: typeof memoryStats.total === 'number' ? memoryStats.total : null,
                injected: latestNumber('memory-recall', 'rows', sessionId),
                estTokens: latestNumber('memory-recall', 'estTokens', sessionId),
                profileEstTokens: latestNumber('profile-recall', 'estTokens', sessionId),
            };
            try {
                const raw = deps.surface?.(sessionId);
                surface = raw === undefined ? null : {
                    tagged: typeof raw.tagged === 'number' ? raw.tagged : null,
                    dropped: typeof raw.dropped === 'number' ? raw.dropped : null,
                    reclaimableTokens: typeof raw.reclaimableTokens === 'number' ? raw.reclaimableTokens : null,
                };
            }
            catch {
                surface = null;
            }
        }
        return {
            journalRows,
            journalRowsAll: boundsRows,
            lastEventAt,
            passes24h: h.passes24h,
            errors24h,
            errorsSinceBoot,
            drops24h: h.drops24h,
            compartments24h: h.compartments24h,
            emergency24h: h.emergency24h,
            promote24h: h.promote24h,
            reclaimed24h,
            lastPressure,
            lastTokens,
            lastContextWindow,
            // 冻结的摘要形状（telemetry.spec 断言它）：值与
            // project.memories 相同，保留以兼容 JSON 消费者。
            memoriesRecalled: typeof latestRecall(sessionId)?.data?.rows === 'number'
                ? latestRecall(sessionId)?.data?.rows
                : 0,
            // 压缩后的 SURFACE 账目（最新 execute 处理），与
            // 投影占用分开：面板会明确标注两者。
            ...(surfaceTokens !== undefined ? { surfaceLedger: { tokens: surfaceTokens, ...(surfaceWindow !== undefined ? { window: surfaceWindow } : {}) } } : {}),
            ...(memoryStats !== undefined ? { memoryStats } : {}),
            ...(maintenanceLast !== undefined ? { maintenanceLast } : {}),
            ...(adapterVersion === undefined ? {} : { adapterVersion }),
            ...(policy === undefined ? {} : { policy }),
            ...(sessionId === undefined ? {} : {
                contextBreakdown,
                messageComposition,
                historian,
                queue,
                memory,
                surface,
            }),
        };
    };
    const recent = (limit, sessionId) => {
        try {
            // 从存储读取时最新优先；UI 需要时间顺序。
            return deps.stores.listJournal({
                limit,
                ...sessionId === undefined ? {} : { sessionId },
            })
                .map(entry => ({
                at: entry.at,
                level: entry.level,
                kind: entry.kind,
                summary: entry.summary,
                ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
                // 记录模型从 `data` 读取数字（inserted/ms/pressure）；
                // 没有它，快照条会回退到原始英文
                // 摘要，而实时流能正常渲染。
                ...entry.data === undefined ? {} : { data: entry.data },
            }))
                .reverse();
        }
        catch {
            return [];
        }
    };
    const summary = (sessionId) => ({
        scope: sessionId === undefined ? 'global' : 'session',
        ...sessionId === undefined ? {} : { sessionId },
        adapter: {
            schemaVersion: SCHEMA_VERSION,
            uptimeMs: deps.startedAt === undefined ? undefined : now() - deps.startedAt,
            sseClients: streams.size,
            sseAttachedTotal: attachedTotal,
            ...lastAttachedAt === undefined ? {} : { sseLastAttachedAt: lastAttachedAt },
            ...deps.meta(),
        },
        project: project(sessionId),
        health: health(sessionId),
        recent: recent(20, sessionId),
    });
    const sendJson = (res, status, payload) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
    };
    const openStream = (res, sessionId) => {
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
        });
        const write = (chunk) => {
            try {
                res.write?.(chunk);
            }
            catch {
                /* 客户端已离开 */
            }
        };
        write(`event: snapshot\ndata: ${JSON.stringify(summary(sessionId))}\n\n`);
        // 轮询日志，而不是让查询一直挂着：读取很便宜，
        // 写入器是不同的连接，而且存储重启不可见。
        // 游标从该范围最新的行开始，因此 Session 流绝不会
        // 重放另一个 Session 的历史。
        let lastSeen = 0;
        try {
            lastSeen = Number((sessionId === undefined
                ? deps.stores.journalBounds().newest
                : newestOf(sessionId)?.at) ?? 0);
        }
        catch {
            lastSeen = 0;
        }
        const timer = setInterval(() => {
            try {
                const fresh = deps.stores.listJournal({
                    since: lastSeen + 1,
                    limit: 20,
                    ...sessionId === undefined ? {} : { sessionId },
                });
                for (const entry of [...fresh].reverse()) {
                    lastSeen = Math.max(lastSeen, entry.at);
                    write(`event: journal\ndata: ${JSON.stringify({
                        at: entry.at,
                        level: entry.level,
                        kind: entry.kind,
                        summary: entry.summary,
                        ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
                        data: entry.data,
                    })}\n\n`);
                }
            }
            catch {
                /* 在暂时性读取失败时保持流存活 */
            }
        }, pollMs);
        const keepAlive = setInterval(() => write(': keep-alive\n\n'), 15_000);
        const stop = () => {
            clearInterval(timer);
            clearInterval(keepAlive);
            streams.delete(stream);
            try {
                res.end();
            }
            catch {
                /* 已经关闭 */
            }
        };
        const stream = { stop };
        streams.add(stream);
        attachedTotal += 1;
        lastAttachedAt = now();
        res.on?.('close', stop);
    };
    return {
        get openStreams() {
            return streams.size;
        },
        summary,
        handle: (req, res) => {
            const base = '/mc-telemetry';
            // 一次性基地址让 `new URL` 能处理 origin-form 请求目标。
            const requestUrl = new URL(req.url ?? '/', 'http://telemetry.invalid');
            const url = requestUrl.pathname;
            const path = url.startsWith(base) ? url.slice(base.length) || '/' : url;
            const sessionId = sessionOf(requestUrl.searchParams.get('session'));
            if (path === '/summary' || path === '/' || path === '') {
                sendJson(res, 200, summary(sessionId));
                return;
            }
            if (path === '/events') {
                openStream(res, sessionId);
                return;
            }
            sendJson(res, 404, { error: 'unknown telemetry route', routes: ['/summary', '/events'] });
        },
        close: () => {
            for (const stream of [...streams])
                stream.stop();
        },
    };
}
