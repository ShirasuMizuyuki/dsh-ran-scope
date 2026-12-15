import { dirname, join } from 'node:path';
import { errText } from "../core/types.js";
import { openMemoryBridge, DEFAULT_SHARE_CATEGORIES, resolveIdentitySpec } from "../core/memory-bridge.js";
import { openMemoryWriter } from "../core/memory-write.js";
import { ensureOwnCorpusStore } from "../core/corpus-store.js";
import { syncMachineDomain } from "../core/machine-domain.js";
import { openProfileWriter } from "../core/profile-write.js";
import { measureVectorLane, planBackfill } from "../core/vector-lane.js";
import { runVectorBackfill } from "../core/vector-backfill.js";
import { openMemorySearch } from "../core/memory-search.js";
import { cosineSimilarity } from "../core/embedding-local.js";
import { openEmbeddingLane } from "./embedding-lane.js";
import { defineCtxMemoryTool } from "./tool-bridge.js";
import { liveBoolean, liveNumber, liveValue } from "./volatile.js";
import { DEFAULT_MEMORY_SCORING } from "../core/memory-scoring.js";
/**
 * WP3——激活函数，导出它是为了让通道与测试不会彼此偏离。
 * 回答读者位于哪些域内，读取适配器自己的表；`undefined` 表示“尚未配置任何内容”（
 * 没有任何已启用的域）。自 2026-10-13 语料库切换以来，该答案直接解析为空对等方
 * ——跨项目共享完全由域驱动。
 */
export function makeDomainResolver(stores) {
    return (identity) => {
        const domains = stores.activeDomainIdentities(identity);
        // 尚未配置任何内容：返回 `undefined`（不同于 `[]`）。
        if (stores.listDomains().every(domain => !domain.enabled))
            return undefined;
        return domains.map(domain => ({
            identity: domain.identity,
            shareCategories: stores.getDomain(domain.domainId)?.shareCategories ?? [],
            kind: domain.kind,
        }));
    };
}
export function openMemoryLane(ctx, config, stores, credentials) {
    const memorySettings = config.memory;
    // 0.9.0：门控默认开启——旧的 `memorySettings !== undefined &&`
    // 保守存在性门控早于分发默认值，导致
    // 全新的 `dsh plugin add` 安装启动时 ctx_memory 悄然缺失。
    // 显式退出使用 `memory.enabled: false`。
    const memoryEnabled = liveBoolean(memorySettings?.enabled, true);
    // 语料库默认位于适配器存储旁边（profile 的 dataDir），
    // 而非固定的 homedir 路径：为分发安装提供按 profile 隔离，
    // 且在 profile 已将 dataDir 指向
    // ~/.local/share/cortexkit/magic-context-dsh-poc 的地方仍使用同一目录。桥接层自己的
    // `defaultMemoryDbPath()`（固定 homedir 路径）仅保留作为
    // 直接调用方回退值；lane 始终显式解析，使桥接层
    // 从不猜测。
    const fallbackCorpusPath = () => join(dirname(stores.dbPath), 'memories.db');
    // WP3：桥接层内部每个消费者（召回、
    // 可见性水位线、搜索空间、变更通道、纪元
    // 指纹）的唯一激活来源。域解析器读取适配器自己的表
    //（设计 v2：不接管 workspace；`contract` 来源开关已随
    // 2026-10-13 语料库切换退役）。
    // D1，切换之后：没有此次引导，全新机器将没有语料库
    // 文件，下方每个打开器都会静默降级（0 字节文件、无
    // schema_migrations、通道失效）。先建立自有语料库模式；
    // 已存在的存储——无论有效、异形还是被隔离——绝不被触碰
    //（`exists`），打开器的拒绝保护机制继续守护它。
    let corpusBootstrap;
    if (memoryEnabled) {
        const target = memorySettings?.dbPath ?? fallbackCorpusPath();
        const boot = ensureOwnCorpusStore(target);
        if (boot.outcome !== 'exists') {
            corpusBootstrap = boot.detail === undefined ? boot.outcome : `${boot.outcome} (${boot.detail})`;
            ctx.logger.info(`magic-context dsh adapter: own corpus ${corpusBootstrap} at ${target}`);
            try {
                stores.setMeta('corpus_bootstrap', JSON.stringify({ outcome: boot.outcome, detail: boot.detail, at: Date.now() }));
            }
            catch {
                // 仅尽力而为——元数据行属于可观测性，而非门控
            }
        }
    }
    // WP10 在挂载时的投影：machine 域行的存在与启用
    // 标志是配置投影，而非通过产物——前置步骤同步位于
    // 执行带内，因此新拨动的开关会一直不可见，直到
    // 压力越过阈值（2026-10-12 实测：12:31 启用，12:32 压力 40% 时行
    // 仍不存在）。成员关系仍按每次执行
    // 轮次同步，此时进程实际服务过的标识是已知的。
    if (memoryEnabled) {
        try {
            syncMachineDomain(stores, {
                identities: [],
                config: {
                    enabled: liveBoolean(config.memory?.global?.machine?.enabled, true),
                    ...config.memory?.global?.machine?.excludeProjects === undefined
                        ? {}
                        : { excludeProjects: config.memory.global.machine.excludeProjects },
                },
                now: Date.now(),
            });
        }
        catch {
            // 仅投影——前置步骤同步会在下一次执行轮次自愈
        }
    }
    const memoryRecall = !memoryEnabled
        ? undefined
        : openMemoryBridge({
            dbPath: memorySettings?.dbPath ?? fallbackCorpusPath(),
            logger: ctx.logger,
            domainResolver: makeDomainResolver(stores),
        });
    if (memoryRecall !== undefined) {
        ctx.logger.info(`magic-context dsh adapter: memory bridge at ${memoryRecall.dbPath} `
            + `(${memoryRecall.status.ok ? `schema v${String(memoryRecall.status.schemaVersion)}` : `unavailable: ${String(memoryRecall.status.detail)}`})`);
    }
    // 写入器与读取器一同打开，使事实能够成为持久
    // 记忆。local-context-cost 的默认值是自动提升开启；我们照此执行，
    // 且每次写入仍会经过权限守卫（模块管理的项目
    // 绝不直接写入）。
    const memoryWriter = memoryRecall === undefined || (memorySettings?.autoPromote === false && memorySettings?.write === false)
        ? undefined
        : openMemoryWriter({
            // 写入器自身没有默认值（它绝不能猜测要写入的数据库），
            // 因此由调用方在此解析共享路径。
            dbPath: memoryRecall.dbPath,
            logger: ctx.logger,
        });
    if (memoryWriter !== undefined) {
        const status = memoryWriter.status;
        ctx.logger.info(`magic-context dsh adapter: memory writer at ${memoryWriter.dbPath} `
            + `(${status.ok ? (status.readOnly === true ? 'read-only' : 'read-write') : `unavailable: ${String(status.detail)}`})`);
    }
    // WP5：`user` 域的候选汇。只要记忆通道
    // 可用就会打开——候选是否实际被记录由实时配置
    // 决定（`memory.global.user.collect`，默认关闭），每次轮次读取，因此
    // 开关无需重新打开存储即可拨动。
    const profileWriter = memoryRecall === undefined
        ? undefined
        : openProfileWriter({
            dbPath: memoryRecall.dbPath,
            logger: ctx.logger,
        });
    if (profileWriter !== undefined) {
        ctx.logger.info(`magic-context dsh adapter: profile candidate writer at ${profileWriter.dbPath} `
            + `(${profileWriter.status.ok ? 'read-write' : `unavailable: ${String(profileWriter.status.detail)}`})`);
    }
    // ── 记忆搜索通道（ctx_memory action `search`） ───────────────────
    // MC ctx_search 记忆半区的只读孪生：FTS5 + 已存向量
    // 余弦，采用 MC 的 0.7/0.3 融合（memory-search.ts）。嵌入器
    // 在首次使用时惰性加载；任何失败都会把通道降级为仅 FTS，而不是
    // 令工具调用失败。
    const memorySearch = memoryEnabled && memoryRecall?.status.ok === true
        ? openMemorySearch({ dbPath: memorySettings?.dbPath ?? memoryRecall.dbPath, logger: ctx.logger })
        : undefined;
    if (memorySearch !== undefined) {
        ctx.logger.info('magic-context dsh adapter: memory search lane open (FTS + local MiniLM)');
    }
    // B4 仅控制下方的回填通道；嵌入器本身仍可用于
    // 查询侧嵌入，以对已存储向量评分。
    // 自 WASM 嵌入栈随包发布以来，填充通道默认开启
    //（0.3.0）：运行时成本受 memory-search 的
    // MAX_IN_MEMORY_EMBEDDINGS 上限约束，持久化不受影响（通道只填充
    // 内存中的分数——从不写入存储行）。
    const embedBackfill = liveBoolean(config.memory?.embedBackfill, true);
    const embedding = openEmbeddingLane({
        config,
        corpusDbPath: memorySettings?.dbPath ?? fallbackCorpusPath(),
        dataDir: dirname(stores.dbPath),
        logger: { info: (message) => ctx.logger.info(message), warn: (message) => ctx.logger.warn(message) },
        ...credentials === undefined ? {} : { credentials },
    });
    const localEmbedder = () => (memorySearch === undefined ? undefined : embedding.localEmbedder());
    let sharedSpacePromise;
    // 在工具注册移交日志时捕获（此闭包
    // 只会通过工具到达，因此那总是先发生）。把它
    // 放在这里，可以避免为一行日志扩大 openMemoryLane 的签名。
    let laneJournal;
    const resolveSharedSpace = () => {
        if (embedding.isRemote()) {
            // 只有带目标行的武装重建完成后，远程查询才启用。
            return Promise.resolve({ modelId: embedding.remoteQueryModelId() });
        }
        if (embedding.providerKind() === 'off')
            return Promise.resolve({ modelId: null });
        if (memorySearch === undefined || localEmbedder() === undefined)
            return Promise.resolve({ modelId: null });
        if (sharedSpacePromise === undefined) {
            sharedSpacePromise = (async () => {
                // 此前门控结果只能通过 ctx.logger 观察，
                // 而它无法到达日志——因此语义通道处于
                // 活跃、降级还是失效状态，从存储中无从得知。现在每个退出路径
                // 每进程只记入日志一次：`vector-lane` 永久
                // 回答该问题，而静默的永久降级（此通道最容易
                // 发生的失败）会表现为重复的 parity-fail/embed-failed。
                const record = (outcome, modelId, detail = {}, bootstrapModelId) => {
                    laneJournal?.info('vector-lane', `shared-space gate: ${outcome}`, {
                        outcome,
                        ...detail,
                        ...bootstrapModelId === undefined ? {} : { bootstrapModelId },
                    });
                    return bootstrapModelId === undefined ? { modelId } : { modelId, bootstrapModelId };
                };
                const dominant = memorySearch.dominantEmbeddingModel();
                // T20：本地目标是显式的本地标识，而不是拥有
                // 最多行的空间。远程重建可能比本地行更多；
                // 它绝不能成为本地查询空间。旧的占主导
                // 回退仅允许用于本地（非命名空间化的）空间。
                const localTarget = embedding.localTargetModelId();
                const target = localTarget !== undefined
                    ? localTarget
                    : dominant !== undefined && !dominant.modelId.startsWith('embedding-remote:')
                        ? dominant.modelId
                        : undefined;
                if (target === undefined) {
                    // 尚不存在本地空间。这是嵌入器唯一可以
                    // 创建空间的场景；下方的维度不匹配和一致性失败仍保持关闭。
                    return record('gate-closed', null, { reason: 'no local embedding space' }, localEmbedder().modelId);
                }
                if (dominant !== undefined && dominant.dims !== localEmbedder().dims && target === dominant.modelId) {
                    return record('gate-closed', null, {
                        reason: 'dims mismatch',
                        dominantDims: dominant.dims,
                        embedderDims: localEmbedder().dims,
                    });
                }
                const sample = memorySearch.paritySample(target);
                if (sample === undefined) {
                    // 维度一致且没有可比较对象：仅凭
                    // 维度匹配就使用该通道，并将此记录下来。
                    return record('no-sample', target, { modelId: target });
                }
                try {
                    const [vector] = await localEmbedder().embed([sample.content]);
                    if (vector === undefined)
                        return record('embed-empty', null, { modelId: target });
                    const parity = cosineSimilarity(vector, sample.embedding);
                    ctx.logger.info(`magic-context memory search: shared-space parity ${parity.toFixed(4)} `
                        + `against ${target.slice(0, 48)}`);
                    return parity >= 0.99
                        ? record('parity-pass', target, { modelId: target, parity: Number(parity.toFixed(6)) })
                        : record('parity-fail', null, { modelId: target, parity: Number(parity.toFixed(6)) });
                }
                catch (error) {
                    return record('embed-failed', null, { modelId: target, error: errText(error) });
                }
            })();
        }
        return sharedSpacePromise;
    };
    /** A2：注入块当前渲染的每会话记忆 id
     *  （MC getVisibleMemoryIds，存于内存：缺失表示不过滤）。 */
    const visibleMemoryIdsBySession = new Map();
    /**
     * WP11：填充向量通道。当通道完全无法填充时返回 `undefined`
     * （无读取器、无嵌入器、无可写写入器）——调用方随后
     * 什么都不做，而不是猜测原因。
     *
     * 共享空间门控在此处通过查询侧使用的同一个记忆化
     * `resolveSharedSpace` 调用，因此对于读取和写入，
     * “此适配器能否复现存储的向量空间”只有一个答案。
     */
    const vectorBackfill = async (limit, journal) => {
        if (memorySearch === undefined || memoryRecall === undefined)
            return undefined;
        if (memoryWriter === undefined || memoryWriter.status.ok !== true)
            return undefined;
        laneJournal = journal;
        if (embedding.isRemote()) {
            const target = embedding.targetModelId();
            if (target === null) {
                journal.info('vector-lane', 'remote backfill skipped: target is not probed', {
                    outcome: 'remote-unprobed',
                    created: 0, present: 0, skipped: 0, failed: 0, total: 0,
                });
                return { created: 0, present: 0, skipped: 0, failed: 0, total: 0, reason: 'remote-unprobed' };
            }
            if (!embedding.remoteWritable()) {
                journal.info('vector-lane', 'remote backfill skipped: rebuild is not running', {
                    outcome: 'remote-not-started',
                    created: 0, present: 0, skipped: 0, failed: 0, total: 0,
                });
                return { created: 0, present: 0, skipped: 0, failed: 0, total: 0, reason: 'remote-not-started' };
            }
            const dims = embedding.dimensions();
            if (dims === null) {
                return { created: 0, present: 0, skipped: 0, failed: 0, total: 0, reason: 'remote-unprobed' };
            }
            const outcome = await runVectorBackfill({
                plan: () => {
                    const plan = planBackfill(memoryRecall.dbPath, {
                        limit,
                        targetModelId: target,
                        includePermanent: true,
                    });
                    return plan === undefined
                        ? undefined
                        : { modelId: plan.modelId, candidates: plan.candidates, total: plan.total };
                },
                contents: (ids) => memoryWriter.readContents(ids),
                embed: (texts) => embedding.embedPassages(texts),
                dims,
                store: (input) => memoryWriter.storeEmbedding(input),
                journal,
                limit,
                parityModelId: target,
                isCancelled: () => !embedding.remoteWritable(),
            });
            embedding.afterBackfill(outcome);
            return outcome;
        }
        if (embedding.providerKind() === 'off')
            return undefined;
        if (localEmbedder() === undefined)
            return undefined;
        const space = await resolveSharedSpace();
        const outcome = await runVectorBackfill({
            plan: () => {
                const plan = planBackfill(memoryRecall.dbPath, {
                    limit,
                    ...space.modelId === null ? {} : { targetModelId: space.modelId },
                    ...space.bootstrapModelId === undefined ? {} : { bootstrapModelId: space.bootstrapModelId },
                });
                return plan === undefined
                    ? undefined
                    : { modelId: plan.modelId, candidates: plan.candidates, total: plan.total };
            },
            contents: (ids) => memoryWriter.readContents(ids),
            embed: (texts) => localEmbedder().embed(texts),
            dims: localEmbedder().dims,
            store: (input) => memoryWriter.storeEmbedding(input),
            journal,
            limit,
            parityModelId: space.modelId,
            ...space.bootstrapModelId === undefined ? {} : { bootstrapModelId: space.bootstrapModelId },
        });
        // 该进程的记忆值为 `gate-closed / no space`。一旦第一批
        // 行存在，就重新解析，让查询侧能够测量一致性并读取
        // 它们；否则写入成功但只有重启后才会被使用。
        if (space.bootstrapModelId !== undefined && outcome.created > 0)
            sharedSpacePromise = undefined;
        return outcome;
    };
    /** ctx_memory `search` 闭包：bridge space + 共享空间门控。 */
    const memorySearchForTool = memorySearch === undefined
        ? undefined
        : async (request) => {
            const bridge = memoryRecall;
            if (bridge === undefined)
                return { ok: false, reason: 'memory search is not available' };
            const space = bridge.searchSpace(request.identity);
            if (space === undefined) {
                return { ok: false, reason: 'no project identity could be resolved for this session' };
            }
            const { modelId } = await resolveSharedSpace();
            const remote = embedding.isRemote();
            let queryEmbedding = null;
            if (remote && modelId !== null) {
                queryEmbedding = await embedding.embedQuery(request.query);
                if (queryEmbedding === null) {
                    laneJournal?.warn('vector-lane', 'remote query embedding failed; FTS-only', {
                        outcome: 'embedding-query-failed',
                        modelId,
                    });
                }
            }
            else if (!remote && localEmbedder() !== undefined && modelId !== null) {
                try {
                    const [vector] = await localEmbedder().embed([request.query]);
                    queryEmbedding = vector ?? null;
                }
                catch {
                    queryEmbedding = null;
                }
            }
            const outcome = await memorySearch.search({
                query: request.query,
                ...request.limit === undefined ? {} : { limit: request.limit },
                now: Date.now(),
                space: {
                    ownIdentities: space.ownIdentities,
                    foreignIdentities: space.foreignIdentities,
                    shareCategories: space.shareCategories ?? [...DEFAULT_SHARE_CATEGORIES],
                },
                queryEmbedding,
                queryModelId: modelId,
                ...request.visibleMemoryIds === undefined ? {} : { visibleMemoryIds: request.visibleMemoryIds },
                // 内存填充通道为缺少已存向量的候选评分；
                // 默认开启（WASM 栈随包发布），受
                // 搜索通道的 MAX_IN_MEMORY_EMBEDDINGS 上限约束。`memory.embedBackfill:
                // false` 可在延迟敏感的配置中将其关闭。
                ...!remote && embedBackfill && localEmbedder() !== undefined ? {
                    embedTexts: async (texts) => {
                        const vectors = await localEmbedder().embed(texts);
                        return vectors.length === texts.length ? vectors : null;
                    },
                } : {},
            });
            if (!outcome.ok)
                return { ok: false, reason: outcome.reason };
            // S(t) 附属记录：搜索命中会增强该行以供未来注入
            //（mon3stera 在 ctx_search 路径上的 recordMemoryHit）。失败开放——
            // 评分统计仅供参考，绝不能让工具调用失败。
            try {
                const now = Date.now();
                for (const hit of outcome.hits)
                    stores.recordMemoryEvent(request.identity, hit.id, 'hit', now);
            }
            catch {
                /* 评分统计仅供参考 */
            }
            return { ok: true, text: outcome.text, hits: outcome.hits.map(hit => ({ id: hit.id })) };
        };
    /**
     * 用统一的措辞描述写入器状态，同时供启动日志和
     * GUI（插件页/遥测徽章）读取的 `memory_write` 元数据使用。
     * 契约版本围栏会让 `status.ok === true` 保持成立，因为读取仍然
     * 可用，因此必须显式检查 `readOnly`——否则完全
     * 只读的写入器会自称 `read-write`（在一个真实存储副本上实测，
     * 其 schema_migrations 已提升至 v95）。
     */
    const describeMemoryWrite = () => {
        const status = memoryWriter?.status;
        if (status === undefined) {
            return memoryEnabled ? 'off' : 'disabled-by-config';
        }
        if (!status.ok)
            return `unavailable: ${String(status.detail)}`;
        if (status.readOnly === true) {
            return `read-only: ${String(status.detail ?? 'corpus version is newer than the adapter understands')}`;
        }
        return `read-write${memorySettings?.autoPromote === false ? ' (promotion off)' : ' auto-promote'}`;
    };
    /**
     * 自动搜索提示通道的搜索（上游 `auto-search-runner`）。空间与共享空间门控
     * 与工具的 `search` 相同，但标识来自会话——preStep 没有工具执行——
     * 且查询仅运行 FTS：提示只是一次轻推，等待本地嵌入模型加载会拖延
     * 它本应提示的那个回合。
     * @param session - 其 cwd/配置解析标识的会话。
     * @param query - 用户自己的话。
     * @param limit - 要考虑的命中数量。
     * @returns 排序后的命中，或通道不可用时为空列表。
     */
    const searchForSession = memorySearch === undefined || memoryRecall === undefined
        ? undefined
        : async (session, query, limit) => {
            const spec = config.memory?.project ?? session.header?.cwd;
            if (spec === undefined)
                return [];
            const space = memoryRecall.searchSpace(resolveIdentitySpec(spec));
            if (space === undefined)
                return [];
            // 仅限 FTS：不发起嵌入请求，因此回合路径上不会加载模型。
            // 已存向量通道仍可供 ctx_search 使用，那是代理主动请求的地方。
            const outcome = await memorySearch.search({
                query,
                limit,
                now: Date.now(),
                space: {
                    ownIdentities: space.ownIdentities,
                    foreignIdentities: space.foreignIdentities,
                    shareCategories: space.shareCategories ?? [...DEFAULT_SHARE_CATEGORIES],
                },
                queryEmbedding: null,
                queryModelId: null,
            });
            return outcome.ok ? outcome.hits : [];
        };
    /**
     * 每次读取时解包易变的 `memory.scoring` 覆盖项（嵌套的
     * schemastery 引用会在每一层包装——见 volatile.ts 实测的
     * 双重解包说明）。未知键回退到 mon3stera 默认值。
     */
    const resolveScoringConfig = () => {
        const raw = memorySettings?.scoring;
        const numberOf = (value, fallback) => {
            const resolved = liveValue(value);
            return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : fallback;
        };
        const halfLives = { ...DEFAULT_MEMORY_SCORING.halfLives };
        const rawHalfLives = liveValue(raw?.halfLives);
        if (rawHalfLives !== null && typeof rawHalfLives === 'object') {
            for (const [category, value] of Object.entries(rawHalfLives)) {
                const resolved = liveValue(value);
                if (resolved === null)
                    halfLives[category] = null;
                else if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0) {
                    halfLives[category] = resolved;
                }
            }
        }
        const enabled = liveValue(raw?.enabled);
        return {
            enabled: typeof enabled === 'boolean' ? enabled : DEFAULT_MEMORY_SCORING.enabled,
            alpha: numberOf(raw?.alpha, DEFAULT_MEMORY_SCORING.alpha),
            beta: numberOf(raw?.beta, DEFAULT_MEMORY_SCORING.beta),
            archiveThreshold: numberOf(raw?.archiveThreshold, DEFAULT_MEMORY_SCORING.archiveThreshold),
            halfLives,
        };
    };
    const memoryScoring = (identity) => {
        let stats = [];
        try {
            stats = stores.listMemoryStats(identity);
        }
        catch {
            // 重新挂载过程中已关闭的存储会降级为无统计（优先冷启动）。
        }
        return {
            config: resolveScoringConfig(),
            statsById: new Map(stats.map(row => [row.memoryId, {
                    hits: row.hits,
                    ...row.lastHitAt === undefined ? {} : { lastHitAt: row.lastHitAt },
                    localArchived: row.localArchived,
                }])),
        };
    };
    return {
        memoryEnabled,
        memorySettings,
        memoryRecall,
        memoryWriter,
        profileWriter,
        vectorBackfill,
        embedding,
        memorySearch,
        visibleMemoryIdsBySession,
        corpusBootstrap,
        memorySearchForTool,
        searchForSession,
        memoryScoring,
        describeMemoryWrite,
        ctxMemoryRegistration: ({ activePolicy, defineTool, journal, reviewGlobal, promoteGlobal }) => {
            // 共享空间门控在下方搜索闭包内运行，因此它需要
            // 本次注册携带的日志。
            laneJournal = journal;
            if (journal !== undefined) {
                embedding.setRunner(async () => vectorBackfill(Math.max(1, Math.floor(liveNumber(config.memory?.vectorBackfillLimit, 24))), journal));
            }
            // 只有桥接层打开时才会到达注册处（index.ts 将其接在
            // 相同条件之后）；在此收窄可避免下方的闭包
            // 重复三次测试桥接层是否已定义。
            if (memoryRecall === undefined) {
                throw new Error('ctx_memory registration without a memory bridge');
            }
            const bridge = memoryRecall;
            return {
                defineTool: defineTool,
                ...journal === undefined ? {} : { journal },
                ...memoryWriter === undefined || config.memory?.write === false ? {} : { writer: memoryWriter },
                ...memorySearchForTool === undefined ? {} : { search: memorySearchForTool },
                ...reviewGlobal === undefined ? {} : { reviewGlobal },
                ...promoteGlobal === undefined ? {} : { promoteGlobal },
                // A2：ctx_memory search 会抑制本次会话注入
                // 块已渲染的行（MC getVisibleMemoryIds）。
                visibleMemoryIdsOf: exec => {
                    const sessionId = exec?.agent?.session?.id;
                    return sessionId === undefined ? undefined : visibleMemoryIdsBySession.get(sessionId);
                },
                resolveIdentity: exec => {
                    const spec = config.memory?.project ?? exec?.agent?.session.header?.cwd;
                    return spec === undefined ? undefined : resolveIdentitySpec(spec);
                },
                // `project` 参数的解析器：显式绝对路径（模型正在处理的另一个
                // 项目）经过同一个规范化器。DSH 没有
                // 每回合工作目录，因此由模型点名项目，是我们
                // 仅有的跨项目作用域信号。
                resolveIdentityOf: spec => {
                    try {
                        return resolveIdentitySpec(spec);
                    }
                    catch {
                        return undefined;
                    }
                },
                recall: (request, exec) => {
                    // 读取路径必须解析与写入相同的标识。
                    // 工具会交给我们它已经解析好的标识（`request.identity`，
                    // 由 tool-bridge 设置）；否则回退到配置的项目
                    // 或本次运行的 cwd，经由同一规范化器解析。
                    //
                    // 此闭包过去引用了一个自由的 `exec`——而且因为 `&&`
                    // 比 `?:` 结合更紧，`config.memory?.project === undefined &&
                    // exec.agent...` 会在默认配置下计算右侧，
                    // 导致每次 ctx_memory 调用都抛出 `ReferenceError: exec is not defined`
                    //（实测）。配置 memory.project
                    // 会短路它，这正是测试从未发现该问题的原因。
                    const spec = request.identity
                        ?? config.memory?.project
                        ?? (exec === undefined ? undefined : exec.agent?.session.header?.cwd);
                    const project = spec === undefined ? undefined : resolveIdentitySpec(spec);
                    // 被隔离/不可读的存储必须明确说明：`{ empty: true }` 会被
                    // 读作“此项目没有记忆”，这是另一个事实。
                    if (!bridge.status.ok) {
                        return { lines: [], digest: 'unavailable', reason: String(bridge.status.detail) };
                    }
                    const recalled = bridge.recall({
                        ...project === undefined ? {} : { project },
                        domainProjects: config.memory?.domainProjects,
                        shareCategories: config.memory?.shareCategories,
                        budgetTokens: activePolicy().memoryBudgetTokens,
                        limit: request.limit ?? activePolicy().memoryLimit,
                        now: Date.now(),
                        ...request.query === undefined ? {} : { query: request.query },
                    });
                    if (recalled === undefined)
                        return undefined;
                    // 显式检索遥测（契约 §9.1）：交回代理实际收到的 id，
                    // 以便工具递增 `retrieval_count`。
                    // 自动 m[0]/m[1] 注入不会经过这里，因此它
                    // 绝不能虚增计数器。
                    return {
                        lines: recalled.lines,
                        digest: recalled.digest,
                        ids: [...recalled.rows, ...recalled.newRows].map(row => row.id),
                    };
                },
            };
        },
    };
}
