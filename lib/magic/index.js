import { readFileSync } from 'node:fs';
import { CONTEXT_WINDOW_EXCEEDED_CODE, DSH_EVENTS, enumerateSurfaceNodes, enumerateSurfaceToolResults, probeDshSeams, readUsageFields, requestContextOf, tagToolResultContent, } from "./dsh/seams.js";
import { estimateTokens, estimateTokensFromLength, renderCompartment, stripBaseline } from "./core/compartments.js";
import { reclaimForEmergency } from "./dsh/emergency.js";
import { historianInFlight } from "./dsh/historian.js";
import { publishReadyCompartments, surfaceTokens } from "./dsh/management-pass.js";
import { defineCtxExpandTool, defineCtxReduceTool, defineCtxMemoryTool } from "./dsh/tool-bridge.js";
import { ReduceNudgeTracker } from "./dsh/reduce-guidance.js";
import { registerCtxStatusCommand } from "./dsh/status-command.js";
import { registerCtxFlushCommand } from "./dsh/flush-command.js";
import { registerCtxRecompCommand } from "./dsh/recomp.js";
import { registerCtxWrapupCommand } from "./dsh/wrapup-command.js";
import { registerCtxGlobalCommand, registerCtxProfileCommand } from "./dsh/command-surface.js";
import { reviewGlobalCandidates } from "./dsh/global-review.js";
import { promoteMemoryToCandidate } from "./core/global-domains.js";
import { SearchHintTracker } from "./dsh/search-hint.js";
import { registerMagicCompactionEngine } from "./dsh/compaction-engine.js";
import { liveJournal } from "./dsh/live-journal.js";
import { createTelemetryService } from "./dsh/telemetry.js";
import { attachOptionalGoNative, installVolatileDisarm } from "./dsh/go-native.js";
import { openMemoryLane } from "./dsh/memory-lane.js";
import { injectReduceGuidance, preStepListener } from "./dsh/pre-step.js";
import { wireMaintenance } from "./dsh/maintenance-wiring.js";
import { SWITCH_SNAPSHOT_META_KEY, buildSwitchSnapshot, diffSwitches } from "./dsh/config-switches.js";
import { isQuotaExhaustedDetail, RouteHealth } from "./core/route-health.js";
import { legacyTagsRetentionWarning, } from "./dsh/config.js";
import { DEFAULT_POLICY } from "./core/policy.js";
import z from '@deepseek-ai/schemastery';
import { ensureTag, tagPrefix } from "./core/tagger.js";
import { recoverOrphanHistorianRuns } from "./core/journal.js";
import { defaultDataDir, openStores, SCHEMA_VERSION } from "./core/stores.js";
import { errText } from "./core/types.js";
import { liveBoolean, liveNumber, liveRoute, liveString, policyOf } from "./dsh/volatile.js";
import { pressureUsedTokens, shouldLogContextPressure, } from "./dsh/context-pressure.js";
export const name = 'magic-context-dsh-poc';
/**
 * 必需的主机服务。声明注入会让加载器等待这些服务可用（只调用 `ctx.get()` 不会），
 * 并解锁 apply 内部受保护的属性访问。没有工具注册表或 LLM 接缝的主机会
 * 让此插件显式挂起，而不是半挂载。
 */
export const inject = ['tools', 'llm'];
/** 每进程一条旧配置提示，而不是每次挂载一条。 */
let legacyTagsWarningEmitted = false;
/** 缓存的包版本，用于遥测头；读取一次，失败开放。 */
let adapterVersionCache;
let adapterVersionRead = false;
function adapterVersionOf() {
    if (adapterVersionRead)
        return adapterVersionCache;
    adapterVersionRead = true;
    try {
        const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
        if (typeof parsed.version === 'string' && parsed.version !== '')
            adapterVersionCache = parsed.version;
    }
    catch {
        /* 读取版本绝不能破坏摘要 */
    }
    return adapterVersionCache;
}
/**
 * 服务端的 `contextBreakdown.messageTokens` 拆分。
 *
 * 这里位于组合根，因为它需要实时的 `Session`
 * 接口；遥测服务只能看到计数。计数用户/助手文本前会剥离基线块，
 * 因此 Compartments、Memories 和 Profile 不会被重复计数。Compartments 仅在其
 * 已落地的占位符仍存在于当前表面时才计数。
 */
export function messageCompositionOf(session, compartments, now, memories, profile) {
    const surfaceSeqs = new Set(session.surface.nodes);
    const nodes = enumerateSurfaceNodes(session);
    let conversation = 0;
    let toolCalls = 0;
    for (const node of nodes) {
        if (node.isPlaceholder)
            continue;
        if (node.role === 'user' || node.role === 'assistant') {
            const text = stripBaseline(node.text);
            if (text.trim() !== '')
                conversation += estimateTokens(text);
        }
        else if (node.role === 'tool') {
            toolCalls += estimateTokens(node.text);
        }
    }
    const compartmentTokens = compartments.reduce((total, compartment) => {
        if (compartment.landedEventSeq === undefined || compartment.landedReason !== undefined)
            return total;
        if (!surfaceSeqs.has(compartment.landedEventSeq))
            return total;
        return total + estimateTokens(renderCompartment(compartment, now));
    }, 0);
    return {
        conversation,
        toolCalls,
        compartments: compartmentTokens,
        memories,
        profile,
        other: null,
        residualTokens: 0,
    };
}
export async function apply(ctx, config = {}) {
    if (config.enabled === false) {
        ctx.logger.info('magic-context dsh adapter: disabled by config');
        return;
    }
    const probe = probeDshSeams(ctx);
    if (!probe.ok) {
        // 大声失败，而非静默失败：看不到自身接缝的适配器不得
        // 假装在管理上下文（local-context-cost 的失败关闭准则）。
        throw new Error(`magic-context dsh adapter: DSH seam probe failed on this host build: ${probe.problems.join('; ')}`);
    }
    const policy = policyOf(config.policy);
    /** 每轮重新求值，因此设置表单的编辑会立即生效。 */
    const activePolicy = () => policyOf(config.policy);
    /**
     * 生成路由固定（historian + `/compact` 摘要），每次使用时重新读取，
     * 因此设置表单的编辑无需重新挂载就能作用于下一次运行。
     * `undefined` = 跟随会话自己的路由（pre-step 通道将其作为
     * 回退传入；引擎/命令通道不传覆盖值）。
     */
    const historianRouteOf = () => liveRoute(config.historian?.provider, config.historian?.model);
    /**
     * 推理强度独立于路由固定：当 historian 跟随会话路由时它也必须生效。
     * 每个通道将它与其实际解析的路由合并（pre-step 有实时会话路由；引擎和
     * /ctx-recomp 将其合并到活动/回退路由中）。
     */
    const historianEffortOf = () => {
        const effort = liveString(config.historian?.reasoningEffort, '').trim();
        return effort === '' ? undefined : effort;
    };
    /** 进程启动时间，用于遥测运行时长读数。 */
    const startedAt = Date.now();
    const storeDir = config.dataDir ?? defaultDataDir();
    const stores = openStores(storeDir);
    ctx.logger.info(`magic-context dsh adapter: stores at ${stores.dbPath}`);
    // §N§ 标记不会因时间久远而被删除。该 fork 挂载时的 30 天清理已
    // 移除；消息/会话删除和压缩是原模型的
    // 保留路径，但此适配器不在这里实现删除。
    const legacyTagsWarning = legacyTagsRetentionWarning(config);
    if (legacyTagsWarning !== undefined && !legacyTagsWarningEmitted) {
        legacyTagsWarningEmitted = true;
        ctx.logger.warn(legacyTagsWarning);
    }
    // 易变配置叶子以实时引用形式到达（见 `Config`），因此每个
    // 消费者通过 `live*` 辅助函数读取，而不是比较原始
    // 值：`config.registerCompactionEngine !== false` 对引用恒为 TRUE，
    // 这会挂载用户已显式禁用的引擎。
    //
    // 组合以 journal 启动时，`journal` 是一个实时包装器
    // 开启：enabled/level/mirror/retention 在写入时读取，因此
    // 设置表单的编辑作用于下一条记录（易变提交从不
    // 重新挂载，旧的挂载时构造让每次 journal 编辑都成为
    // 直到重启才失效的选项——审计，2026-10-10）。以
    // `journal.enabled: false` 启动仍然接线 `undefined`：维护周期
    // 将缺失的 journal 读作“不运行”，启动时的退出选择保持
    // 这一含义（重新开启则需要应用重启，
    // 表单提示中如此说明）。
    const journal = liveBoolean(config.journal?.enabled, true) === false
        ? undefined
        : liveJournal({ config, stores, storeDir, logger: ctx.logger });
    /** 已宣告的会话，因此 journal 恰好得到一行首次出现记录。 */
    const seenSessions = new Set();
    // Journal 修复：HMR 重新挂载会在运行中途释放存储，留下一个
    // 没有终止兄弟记录的 historian `start`。挂载时
    // 新组合尚未有运行在途，因此每个仍处于打开状态的 start 都早于
    // 此进程，并得到一条合成的 `adapter-remount` 终止记录（journal.ts）。
    const recoveredHistorianRuns = journal === undefined ? 0 : recoverOrphanHistorianRuns(stores, journal);
    /** 解析出的工具构造函数路径，启动时记录以供审查。 */
    let toolMode = 'skipped';
    /** LLM 接缝（声明的注入）；historian 的辅助调用使用它。 */
    const llm = ctx.llm;
    /** 每个会话的减少引导状态（Channel 1/2 粘性区间、回合计数）。 */
    const reduceTracker = new ReduceNudgeTracker();
    // ── 记忆通道 ────────────────────────────────────────────────────────
    // `memory` 故意不在导出的 Config 中声明：schemastery
    // 键会被物化到每个 profile 中。它以普通对象形式到达，
    // 并且自分发默认值（0.9.0）以来，门控是：
    //   缺少配置        → 开启    （默认；语料库位于适配器存储旁）
    //   enabled: false       → 关闭   （显式退出；报告为 disabled-by-config）
    //   其他任何情况        → 开启
    // 该 bundle 出现在 `dsh.profile.bundles` 中即是同意：在
    // `dsh plugin add` 之后，这些功能必须无需手工编辑 profile 即可工作。
    // 在通道内读取一次，因此禁用的适配器绝不会半开启。
    // 凭据存储是可选的：扁平/无头组合可以省略它。
    // `ctx.inject` 会等待它，而不将其设为必需插件服务，并且
    // 通道惰性读取该引用，因此稍后挂载的服务仍可见。
    let credentialsRef;
    ctx.inject(['credentials'], (scope) => {
        credentialsRef = scope.credentials;
        return () => { credentialsRef = undefined; };
    });
    const credentials = () => credentialsRef;
    const lane = openMemoryLane(ctx, config, stores, credentials);
    const { memoryRecall, memoryWriter, profileWriter, memorySearch, describeMemoryWrite } = lane;
    const { memorySettings } = lane;
    if (journal !== undefined) {
        // T20：显式的 Start 必须运行一个有界轮次，即使没有注册任何 agent 工具
        //（registerTools: false），或维护周期已关闭。
        lane.embedding.setRunner(() => lane.vectorBackfill(Math.max(1, Math.floor(liveNumber(memorySettings?.vectorBackfillLimit, 24))), journal));
    }
    const disposers = [];
    const on = (name, listener) => {
        disposers.push(ctx.on.call(ctx, name, listener));
    };
    // T23：提交本地/关闭嵌入提供者会立即解除武装，即使
    // 没有任何原生面板或 Web 状态读取观察到新状态。已发布的
    // 加载器在引用提交后同步发出 `loader/volatile-update`；
    // 此监听器随父级一起关闭（disposers）。
    disposers.push(installVolatileDisarm(ctx, lane.embedding, ctx.logger));
    // ── 压缩接缝 ────────────────────────────────────────────────────
    // 占用 `ctx.compaction` 使此适配器对
    // 回收具有权威性。该接缝是抢占式的——在真实主机
    // 栈上测得（tests/compaction-conflict.spec.ts，2026-10-14）：当 compaction-
    // basic 先挂载（扁平/无头默认组合——基础 bundle
    // 自带它），我们的引擎注册被拒绝，适配器
    // 停用（警告日志 + `unavailable:` 元数据；compaction-basic 保留压缩；
    // 适配器的其他一切不受影响）。当适配器先挂载时，
    // compaction-basic 根本无法挂载。因此接管需要一个
    // 不挂载 compaction-basic 的扁平/无头 profile——将
    // 开关默认开启无法在默认组合上胜出，因此保持需选择开启。在 DSH Web 和 Desktop 上，
    // agent 在各自拥有压缩组的 per-agent 预设中运行；这个
    // 根开关不会替换预设引擎。
    // `registerCompactionEngine` 是实时开关：pre-step 区间会
    // 在每一步调用 `reconcileEngine`，因此设置表单的切换无需重启
    // 即可挂载或卸载引擎。该开关是易变的，而
    // 易变提交从不重新挂载插件——旧的挂载时分支
    // 让表单的切换成为失效选项：它保存了，但直到应用重启前
    // 什么都没有改变（审计，2026-10-10）。状态放在这里，
    // 位于 apply 中任何 `await` 之前，因此 pre-step 在 apply 中途触发时（在
    // tools 部分的动态导入期间）不会遇到暂时性死区读取。
    let adapterDisposed = false;
    let engineHandle;
    let engineBusy = false;
    /** 每次 ON 转换只尝试挂载一次：失败的挂载不得在每一步重试。 */
    let engineFailed = false;
    const reconcileEngine = () => {
        const wanted = liveBoolean(config.registerCompactionEngine, false);
        if (engineBusy || adapterDisposed || wanted === (engineHandle !== undefined))
            return;
        if (wanted && engineFailed)
            return;
        engineBusy = true;
        if (wanted) {
            void (async () => {
                try {
                    const base = config.compactionBase ?? (await import('@deepseek-ai/dsh-compaction')).CompactionEngine;
                    // Awaiting：重复挂载拒绝（`ctx.compaction` 已被
                    // 占用）必须落入下方的 catch，而不是成为未处理的
                    // rejection。
                    engineHandle = await registerMagicCompactionEngine(ctx, {
                        base,
                        stores,
                        policy,
                        activePolicy,
                        logger: ctx.logger,
                        ...llm === undefined ? {} : { llm },
                        ...journal === undefined ? {} : { journal },
                        activeRoute: historianRouteOf,
                        activeEffort: historianEffortOf,
                        ...memoryRecall === undefined ? {} : { recall: memoryRecall },
                        isDisposed: () => adapterDisposed,
                    });
                    ctx.logger.info('magic-context dsh adapter: CompactionEngine mounted on ctx.compaction');
                    stores.setMeta('compaction_engine', 'magic-context-dsh');
                    journal?.info('engine', 'CompactionEngine mounted on ctx.compaction', { action: 'mounted' });
                }
                catch (error) {
                    const detail = errText(error);
                    engineFailed = true;
                    stores.setMeta('compaction_engine', `unavailable: ${detail}`);
                    journal?.warn('engine', `CompactionEngine not mounted: ${detail}`, { action: 'unavailable', detail });
                    ctx.logger.warn(`magic-context dsh adapter: CompactionEngine not mounted `
                        + `(${detail}); the management loop is unaffected`);
                }
                finally {
                    engineBusy = false;
                }
            })();
            return;
        }
        const handle = engineHandle;
        if (handle === undefined) {
            // 在守卫之后不可达；保留它以使收窄显式。
            engineBusy = false;
            return;
        }
        engineHandle = undefined;
        engineFailed = false;
        void handle.dispose()
            .then(() => {
            // 显式记录退出选择：来自较早组合的陈旧“mounted”值
            // 否则会继续声称占用该接缝。
            stores.setMeta('compaction_engine', 'disabled-by-config');
            journal?.info('engine', 'CompactionEngine unmounted by configuration', { action: 'unmounted' });
            ctx.logger.info('magic-context dsh adapter: CompactionEngine unmounted (disabled by configuration)');
        })
            .catch((error) => {
            ctx.logger.warn(`magic-context dsh adapter: engine unmount failed: ${errText(error)}`);
        })
            .finally(() => { engineBusy = false; });
    };
    // 启动：立即挂载，或显式记录退出选择（陈旧的“mounted”
    // 值来自较早组合，否则会继续声称占用该接缝）。
    if (liveBoolean(config.registerCompactionEngine, false)) {
        reconcileEngine();
    }
    else {
        stores.setMeta('compaction_engine', 'disabled-by-config');
        journal?.info('engine', 'CompactionEngine disabled by configuration', { action: 'disabled-by-config' });
    }
    // preStep 注册、维护清扫服务、面板
    // 按此划分作用域的身份——一个注册表，三个消费者。
    const projects = { seenIdentities: new Set(), sessionIdentity: new Map() };
    // 自动搜索提示状态：每个用户回合一条提示（preStep 每个模型步骤运行）。
    const searchHints = new SearchHintTracker();
    // 主对话的最新路由（跨会话后者覆盖前者）以及
    // 来自 `agent/request-error` 的易变按提供者配额观察。
    // 未固定时维护通道跟随该路由，并在路由最新观察为配额耗尽时
    // 跳过其 LLM 步骤——该
    // 信号由真实流量拥有且从不持久化，因此外部
    // 重置的配额不会被陈旧猜测困住。
    let lastSessionRoute;
    const routeHealth = new RouteHealth();
    // ── 已接纳用户批次上的 §N§ 标记 + 压力决策 ───────────
    on(DSH_EVENTS.preStep, preStepListener({
        ctx,
        config,
        stores,
        journal,
        llm,
        reduceTracker,
        lane,
        projects,
        seenSessions,
        activePolicy,
        /** 引擎挂载/卸载随步骤区间进行：表单切换无需重启即可生效。 */
        reconcileEngine: () => reconcileEngine(),
        searchHints,
        noteSessionRoute: route => { lastSessionRoute = route; },
    }));
    // ── 工具结果落地时的 §N§ 标记（阶段 0）─────────────────────────
    on(DSH_EVENTS.postToolExecute, async (exec, result, next) => {
        const decision = await next();
        if (decision.kind !== 'accept' || 'value' in decision || result.isError)
            return decision;
        const sessionId = exec.agent?.session.id;
        if (sessionId === undefined)
            return decision;
        const tag = ensureTag(stores, sessionId, { kind: 'tool-result', callId: exec.callId });
        const base = decision.content ?? result.content;
        // 无需标记（没有内容块的结果）；该决策
        // 已属于主机，因此原样通过。
        if (base === undefined)
            return decision;
        return { kind: 'accept', content: tagToolResultContent(base, tagPrefix, tag) };
    });
    // ── 通过 SystemPrompt 服务进行减少引导（MC 对齐）──────────
    injectReduceGuidance({ ctx, config, stores, journal, llm, reduceTracker, lane, projects, seenSessions, activePolicy });
    // ── 从持久 assistant/message 事件记录用量（阶段 0）───────
    on(DSH_EVENTS.sessionEvent, (session, event) => {
        const fields = readUsageFields(event);
        if (fields === undefined)
            return;
        const record = { sessionId: session.id, recordedAt: Date.now(), ...fields };
        try {
            stores.recordUsage(record);
        }
        catch (error) {
            const detail = errText(error);
            journal?.warn('error', `usage recording failed: ${detail}`, { scope: 'usage', detail }, session.id);
            // 设计上尽力而为（对应 MC 每轮失败开放）：下一条
            // assistant/message 会锚定一个新行。
            ctx.logger.warn(`magic-context: usage recording failed for ${session.id}@${String(fields.seq)}: ${detail}`);
        }
    });
    // ── 紧急回收 + 在提供者确认溢出时重试 ──────────────
    on(DSH_EVENTS.requestError, async (payload, next) => {
        // 路由健康馈送，设计上尽力而为：这些读取位于下方
        // 区间 try/catch 之前，因此漂移的载荷形状会抛入
        // 主机的 request-error 瀑布流。已知提供者的配额耗尽措辞
        // 会武装维护通道的跳过；其他一切忽略。
        try {
            const provider = payload?.provider;
            const failure = payload?.failure;
            if (typeof provider === 'string' && provider.length > 0 && failure !== undefined) {
                const detail = `${failure.code ?? ''} ${failure.message ?? ''}`;
                if (isQuotaExhaustedDetail(detail))
                    routeHealth.observeQuotaFailure(provider, Date.now());
            }
        }
        catch (feedError) {
            ctx.logger.warn(`magic-context: route-health feed failed: ${errText(feedError)}`);
        }
        // 形状容错守卫：这些读取位于下方区间 try/catch 之前，因此
        // 漂移的载荷形状会抛入主机的 request-error
        // 瀑布流。改为降级透传——紧急通道只是
        // 保持空闲，漂移由 doctor 心跳暴露。
        if (payload?.failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE || payload?.signal?.aborted)
            return next();
        const session = payload.agent?.session;
        const sessionId = session?.id;
        if (session === undefined || sessionId === undefined)
            return next();
        const before = session.surface.replaceGeneration;
        try {
            // C1：令牌窗口随路由的上下文窗口缩放。
            const context = requestContextOf(session);
            // ── Tier 0（融合，mon3stera 的预备库）：落地就绪的 compartment
            // 于丢弃通道之前。一次替换回收整个已消化
            // 跨度；紧急丢弃只丢弃单个工具结果——而
            // 请求已经失败过一次，因此这次 bust 不能损失超过
            // 失败重试所损失的。此通道实际上是强制执行的 execute 区间，
            // 只是名义上不这么叫（与 wire-repair
            // 铁律属于同一例外家族：提供者按原样拒绝了 wire）。失败开放：
            // 发布失败会落入丢弃通道，绝不会跳过它。没有
            // 基线刷新，也没有事实提升——两者都属于
            // 下一次 execute 轮次（事实在 compartment 行中保持持久）。
            const publishedIds = [];
            const publishOnce = () => {
                const bank = publishReadyCompartments({
                    session,
                    sessionId,
                    stores,
                    policy,
                    ...journal === undefined ? {} : { journal },
                });
                publishedIds.push(...bank.ids);
            };
            publishOnce();
            // ── Tier 0.5（默认关闭）：在途摘要获得一个有界
            // 的机会在丢弃通道触发前完成（mon3stera 的
            // waitReadyTimeout 竞态）。`forceWaitReadyMs: 0`——已发布默认值——
            // 跳过等待；在强制路径观察窗口后再翻转它。
            if (publishedIds.length === 0) {
                const waitReadyMs = Math.max(0, policy.forceWaitReadyMs);
                const inFlight = historianInFlight(sessionId);
                if (waitReadyMs > 0 && inFlight !== undefined) {
                    await Promise.race([
                        inFlight.catch(() => undefined),
                        new Promise(resolve => {
                            const timer = setTimeout(resolve, waitReadyMs);
                            timer.unref?.();
                        }),
                    ]);
                    journal?.info('force-path', `overflow path waited on the in-flight historian (${String(waitReadyMs)}ms cap)`, {
                        tier: 'wait',
                        waitReadyMs,
                    }, sessionId);
                    publishOnce();
                }
            }
            if (publishedIds.length > 0) {
                journal?.warn('force-path', `provider rejected the request as too long; landed ${String(publishedIds.length)} ready compartment(s) before the drop lane`, {
                    tier: 'publish',
                    published: publishedIds,
                    reason: 'context-window-exceeded',
                    generationBefore: before,
                    generationAfter: session.surface.replaceGeneration,
                }, sessionId);
            }
            // 在任何发布之后重新枚举：它会遮蔽表面节点，而
            // 针对陈旧 seq 执行丢弃会抛入瀑布流。
            const nodes = enumerateSurfaceToolResults(session, callId => stores.getTag(sessionId, { kind: 'tool-result', callId }));
            // #731：整个表面的估计值（在任何 Tier-0 发布之后测量）
            // 让丢弃通道拒绝无法适配请求的回收。
            const reclaim = reclaimForEmergency(session, nodes, policy, context.contextWindow, surfaceTokens(session));
            journal?.warn('emergency-reclaim', `provider rejected the request as too long; dropped ${String(reclaim.dropped.length)} tool output(s)`, {
                dropped: reclaim.dropped.length,
                protected: reclaim.protectedCount,
                reason: 'context-window-exceeded',
                tier: reclaim.skipped === 'cannot-fit'
                    ? 'skipped-cannot-fit'
                    : reclaim.dropped.length > 0 ? 'drop' : publishedIds.length > 0 ? 'publish-only' : 'none',
                // #731：丢弃所有可回收内容后仍留下 residualTokens
                // 相对于窗口——结果被保留，且不触发重试
                //（无丢弃 ⇒ 无表面进展 ⇒ `next()` 将错误透传）。
                ...(reclaim.skipped === 'cannot-fit'
                    ? { skipped: reclaim.skipped, residualTokens: reclaim.residualTokens, contextWindow: context.contextWindow }
                    : {}),
                publishedBeforeDrop: publishedIds,
                generationBefore: before,
                generationAfter: session.surface.replaceGeneration,
                retried: session.surface.replaceGeneration > before,
            }, sessionId);
            ctx.logger.warn(`magic-context: overflow reclaim landed ${String(publishedIds.length)} compartment(s), dropped ${String(reclaim.dropped.length)} tool outputs `
                + `(${String(reclaim.protectedCount)} protected) after a context-overflow rejection`);
        }
        catch (error) {
            const detail = errText(error);
            journal?.error('error', `emergency reclaim failed: ${detail}`, { scope: 'request-error', detail }, sessionId);
            ctx.logger.warn(`magic-context: emergency reclaim failed: ${detail}`);
            return next();
        }
        // 持久的表面进展是重试的证明（compaction-basic 模式）：
        // 重试会根据收缩后的表面重新推导请求。
        if (!payload?.signal?.aborted && session.surface.replaceGeneration > before) {
            return { kind: 'retry' };
        }
        return next();
    });
    // ── 工具 + 命令 ────────────────────────────────────────────────────────
    // 对全局领域候选的人工批准（L1① 第二条腿）：asker
    // 解析会话的实时根 Agent 并将卡片转发给
    // 主机的 user-questions 瀑布流。结构注入——该包
    // 不是依赖；asker 保持 undefined（调用时失败关闭）
    // 当服务缺失时，例如无头模式。
    let askGlobalReview;
    ctx.inject(['userQuestions', 'agents'], (scope) => {
        const { userQuestions, agents } = scope;
        if (userQuestions === undefined || agents === undefined)
            return;
        askGlobalReview = async ({ questions, sessionId }) => {
            const agent = sessionId === undefined ? undefined : agents.get(sessionId);
            return userQuestions.ask({ questions, ...(agent === undefined ? {} : { agent }) });
        };
    });
    if (config.registerTools !== false) {
        // 构造函数解析：主机注入 → 动态导入。导入是
        // 正常路径（`@deepseek-ai/dsh-tools` 是硬依赖）；当
        // 两者都无法解析时，失败会传播并且挂载大声中止——
        // ctx_* 工具是 agent 减少标记的唯一入口，因此
        // 没有它们的启动不得半运行。见 dsh/tool-bridge.ts。
        let defineTool = config.defineTool;
        toolMode = 'host-injected';
        if (defineTool === undefined) {
            defineTool = (await import('@deepseek-ai/dsh-tools')).defineTool;
            toolMode = 'dynamic-import';
        }
        try {
            const registrar = ctx.tools;
            // 主机的 `defineTool` 接受的选项类型比此包编写的子集更宽；
            // `tool-bridge` 的接缝命名该子集，以便三个
            // 工具体保持其参数类型（见 `LocalDefineTool`）。
            const deps = { stores, defineTool: defineTool, ...journal === undefined ? {} : { journal } };
            registrar.register(defineCtxReduceTool(deps));
            registrar.register(defineCtxExpandTool(deps));
            if (memoryRecall !== undefined) {
                registrar.register(defineCtxMemoryTool(lane.ctxMemoryRegistration({
                    activePolicy,
                    defineTool,
                    journal,
                    // L1① 第二条腿：审查闭包惰性读取 asker 绑定——
                    // 上方的注入可能在此注册运行之后才落地。
                    reviewGlobal: exec => {
                        const ask = askGlobalReview;
                        const pending = reviewGlobalCandidates({
                            store: stores,
                            ...(ask === undefined
                                ? {}
                                : { ask: ({ questions, sessionId }) => ask({ questions, sessionId }) }),
                            ...memoryWriter === undefined || memoryWriter.status.ok !== true ? {} : { publisher: memoryWriter },
                            ...journal === undefined ? {} : { journal },
                            // 默认 50 = 自动暂存池上限：一次 review_global 调用
                            // 通过链式的 5 问题
                            // 卡片排空整个待处理队列（2026-10-13）。旧的调用点固定为 5 会把一批
                            // 每次调用切成一张卡片。
                            batchLimit: liveNumber(config.memory?.global?.review?.batchLimit, 50),
                            sessionId: exec?.agent?.session?.id,
                            now: () => Date.now(),
                        });
                        return pending.then(r => ({
                            outcome: `审批完成：批准 ${String(r.approved)} / 改判 ${String(r.reclassified)} / 拒绝 ${String(r.rejected)}`
                                + ` / 跳过 ${String(r.skipped)} / 失败 ${String(r.failed)}；剩余待审 ${String(r.remaining)}`,
                            detail: r.lines.length === 0 ? undefined : r.lines.join('\n'),
                        }));
                    },
                    // L1① 第二条腿，即时路径：promote 将一个项目记忆
                    // 入队到全局领域并立即举起其卡片（onlyCandidateId）
                    // ——无需重复门控的人工判断通道。与 reviewGlobal 相同的 asker
                    // 绑定：惰性读取能扛过注入在
                    // 此注册之后落地。
                    promoteGlobal: (input, exec) => {
                        if (memoryRecall === undefined) {
                            return Promise.resolve({ outcome: '共享记忆库未接线，无法提升。' });
                        }
                        const domainId = input.domain === undefined || input.domain === '' || input.domain === 'org'
                            ? 'dir:global:org'
                            : input.domain === 'machine' ? 'dir:global:machine' : input.domain;
                        const promoted = promoteMemoryToCandidate(stores, {
                            corpusDbPath: memoryRecall.dbPath,
                            memoryId: input.memoryId,
                            domainId,
                            now: Date.now(),
                        });
                        if (!promoted.ok) {
                            return Promise.resolve({ outcome: `提升失败：${promoted.error}` });
                        }
                        const ask = askGlobalReview;
                        const review = reviewGlobalCandidates({
                            store: stores,
                            ...(ask === undefined
                                ? {}
                                : { ask: ({ questions, sessionId }) => ask({ questions, sessionId }) }),
                            ...memoryWriter === undefined || memoryWriter.status.ok !== true ? {} : { publisher: memoryWriter },
                            ...journal === undefined ? {} : { journal },
                            sessionId: exec?.agent?.session?.id,
                            now: () => Date.now(),
                            onlyCandidateId: promoted.candidate.id,
                        });
                        return review.then(r => ({
                            outcome: `候选 #${String(promoted.candidate.id)} 已入池（${domainId}），审批卡已弹出：`
                                + `批准 ${String(r.approved)} / 改判 ${String(r.reclassified)} / 拒绝 ${String(r.rejected)}`
                                + ` / 跳过 ${String(r.skipped)} / 失败 ${String(r.failed)}`,
                            detail: r.lines.length === 0 ? undefined : r.lines.join('\n'),
                        }));
                    },
                })));
            }
            ctx.logger.info(`magic-context dsh adapter: ctx_reduce / ctx_expand registered (${toolMode})`);
        }
        catch (error) {
            // 失败关闭：没有其工具，适配器就无法接受
            // agent 的减少标记，因此缺少它们的挂载必须大声报错，而不是
            // 静默半存活。使用 registerTools: false 显式退出。
            throw new Error(`magic-context dsh adapter: agent tools failed to register `
                + `(${errText(error)})`);
        }
    }
    if (config.registerStatusCommand !== false) {
        registerCtxStatusCommand(ctx, {
            stores,
            policy: activePolicy,
            embedding: () => {
                const status = lane.embedding.status();
                return {
                    state: status.state,
                    provider: status.provider,
                    model: status.model,
                    dimensions: status.dimensions,
                    coverage: status.coverage === null ? null : {
                        total: status.coverage.total,
                        covered: status.coverage.covered,
                    },
                };
            },
        });
        // Flush 共用斜杠命令门控：它是手动队列杠杆，而
        // 不是第二种恢复模式。命令只写持久标记；
        // 下一次 preStep 通过与自动轮次相同的辅助函数将其落地。
        registerCtxFlushCommand(ctx, { stores });
        // Wrapup 将请求入队；下一次 preStep 运行手动 historian 和
        // 正常 execute 通道。它从不从处理器调用模型。
        registerCtxWrapupCommand(ctx, { stores });
        // Recomp 乘坐同一门控：它需要与 historian 相同的接缝，并且
        // 当 LLM 缺失或
        // historian 被关闭时，其处理器会以可读消息拒绝。
        registerCtxRecompCommand(ctx, {
            stores,
            policy: activePolicy,
            logger: ctx.logger,
            // 实时门控：与 pre-step 区间
            // 在决策时读取的相同的易变 `historianEnabled`（旧的挂载时布尔值
            // 在设置表单切换后与实时门控不一致）。
            enabled: () => liveBoolean(config.historianEnabled, true) !== false,
            ...journal === undefined ? {} : { journal },
            ...llm === undefined ? {} : { llm },
            activeRoute: historianRouteOf,
            activeEffort: historianEffortOf,
        });
        ctx.logger.info('magic-context dsh adapter: /ctx-status, /ctx-flush, /ctx-wrapup and /ctx-recomp registered');
        // 全局领域表面乘坐同一门控：随着 local-context-cost 的
        // 仪表盘消失，这些命令就是 profile
        // 队列和领域的操作表面。
        registerCtxProfileCommand(ctx, {
            stores,
            ...memoryRecall === undefined ? {} : { corpusDbPath: memoryRecall.dbPath },
            // WP12/DoD：退役一条 profile 行是用户领域从
            // 命令表面的唯一写入。没有写入器时，命令会如实说明，而不是
            // 报告从未发生的退役。
            ...profileWriter === undefined || profileWriter.status.ok !== true ? {} : { profileWriter },
        });
        registerCtxGlobalCommand(ctx, {
            stores,
            ...memoryRecall === undefined ? {} : { corpusDbPath: memoryRecall.dbPath },
            // WP9：批准候选即发布它。没有写入器就没有
            // 办法让它可见，命令会如实说明，而不是将一个
            // 没人能看到的候选标记为已批准。
            ...memoryWriter === undefined || memoryWriter.status.ok !== true ? {} : { publisher: memoryWriter },
        });
        ctx.logger.info('magic-context dsh adapter: /ctx-profile and /ctx-global registered');
    }
    stores.setMeta('adapter_version', 'phase2');
    stores.setMeta('memory_bridge', memoryRecall === undefined
        ? memorySettings === undefined ? 'off' : 'disabled-by-config'
        : memoryRecall.status.ok
            ? `ok schema v${String(memoryRecall.status.schemaVersion)}`
            : `unavailable: ${String(memoryRecall.status.detail)}`);
    stores.setMeta('memory_write', describeMemoryWrite());
    // ── 浏览器半部分的遥测（验证期可观测性）──────
    // Remote 事件白名单是编译时常量，因此第三方
    // bundle 无法订阅插件事件；我们拥有的 web 路由是
    // 受支持的接缝（由 docs/dsh-plugin-ui-telemetry-contract.md 验证）。
    //
    // `ctx.get('webServer')` 是快照读取：web 服务器的提供者 fiber
    // 在 bundle 应用时通常尚未激活，因此急切读取它
    // 会返回 undefined，路由永远不会注册（在隔离 profile 中
    // 测得为 404，而桌面实例恰好赢得竞态）。
    // `ctx.inject` 会等待该服务并在其生命周期上重新运行，这正是
    // @deepseek-ai/dsh-client-modules 附加自己路由的方式。
    let sessionsRef;
    /** Web 路由实际注册时设置（该服务本身现在归父级所有）。 */
    let telemetryRouteAttached = false;
    let projectionRegistryRef;
    const projectionCache = new Map();
    const projectionMisses = new Set();
    const rememberProjectionMiss = (sessionId) => {
        projectionMisses.add(sessionId);
        if (projectionMisses.size > 64) {
            const oldest = projectionMisses.values().next().value;
            if (oldest !== undefined)
                projectionMisses.delete(oldest);
        }
    };
    const cacheProjection = (sessionId, value) => {
        if (sessionId === undefined || sessionId === '' || value === null || typeof value !== 'object')
            return;
        const raw = value;
        if (typeof raw.systemTokens !== 'number' || typeof raw.toolsTokens !== 'number' || typeof raw.messageTokens !== 'number')
            return;
        projectionCache.set(sessionId, {
            systemTokens: raw.systemTokens,
            toolsTokens: raw.toolsTokens,
            messageTokens: raw.messageTokens,
        });
        projectionMisses.delete(sessionId);
        if (projectionCache.size > 64) {
            const oldest = projectionCache.keys().next().value;
            if (oldest !== undefined)
                projectionCache.delete(oldest);
        }
    };
    ctx.inject(['sessions'], (scope) => {
        const sessions = scope.sessions;
        sessionsRef = sessions;
        return () => { sessionsRef = undefined; };
    });
    // 遥测服务归父级所有（T23）：Web 路由和
    // 可选的 dsh-go 桥共享一个摘要源。在 webServer 注入内部构造它
    // 意味着路由重新挂载会替换服务，且
    // 纯原生主机从未拥有过它；在 `maintenance` 之后构造它也
    // 移除了挂载顺序竞态：其中 `maintenanceLast` 在
    // tick 存在之前被读取。
    const maintenance = wireMaintenance({
        ctx,
        config,
        stores,
        journal,
        llm,
        writer: memoryWriter,
        profileWriter,
        vectorBackfill: lane.vectorBackfill,
        routeHealth,
        lastSessionRoute: () => lastSessionRoute,
        projects,
        disposers,
        isDisposed: () => adapterDisposed,
    });
    const telemetry = createTelemetryService({
        stores,
        ...journal === undefined ? {} : { journal },
        meta: () => ({
            engine: stores.getMeta('compaction_engine'),
            memory: stores.getMeta('memory_bridge'),
            memoryWrite: stores.getMeta('memory_write'),
            toolsMode: toolMode,
        }),
        adapterVersion: adapterVersionOf,
        policy: () => {
            const current = activePolicy();
            return {
                executeThreshold: current.executeThreshold,
                forceThreshold: current.forceThreshold,
            };
        },
        projection: (sessionId) => {
            const session = sessionsRef?.get(sessionId);
            if (session === undefined)
                return undefined;
            const cached = projectionCache.get(sessionId);
            if (cached !== undefined)
                return { contextBreakdown: cached };
            if (projectionMisses.has(sessionId))
                return undefined;
            if (projectionRegistryRef === undefined)
                return undefined;
            try {
                const snapshot = projectionRegistryRef.snapshot(session, ['contextBreakdown']);
                const value = snapshot.values.contextBreakdown;
                if (value === undefined) {
                    rememberProjectionMiss(sessionId);
                    return undefined;
                }
                cacheProjection(sessionId, value);
                return { contextBreakdown: value };
            }
            catch {
                return undefined;
            }
        },
        messageComposition: (sessionId, _messageTokens) => {
            const session = sessionsRef?.get(sessionId);
            if (session === undefined)
                return undefined;
            const latest = (kind) => stores.listJournal({ kinds: [kind], limit: 1, sessionId })[0]?.data;
            const numberField = (data, field) => {
                const value = data?.[field];
                return typeof value === 'number' && Number.isFinite(value) ? value : null;
            };
            return messageCompositionOf(session, stores.listCompartments(sessionId), Date.now(), numberField(latest('memory-recall'), 'estTokens'), numberField(latest('profile-recall'), 'estTokens'));
        },
        historian: (sessionId) => {
            const compartments = stores.listCompartments(sessionId);
            const published = stores.listJournal({
                kinds: ['compartment-published'],
                limit: 1,
                sessionId,
            })[0];
            return {
                running: historianInFlight(sessionId) !== undefined,
                compartments: compartments.length,
                coveredTokens: compartments.reduce((total, compartment) => total + compartment.coveredTokens, 0),
                lastPublishedAt: published?.at ?? null,
            };
        },
        surface: (sessionId) => {
            const session = sessionsRef?.get(sessionId);
            if (session === undefined)
                return undefined;
            const nodes = enumerateSurfaceToolResults(session, callId => stores.getTag(sessionId, { kind: 'tool-result', callId }));
            return {
                tagged: nodes.filter(node => node.tagNumber !== undefined).length,
                dropped: nodes.filter(node => node.isPlaceholder).length,
                reclaimableTokens: nodes.reduce((total, node) => total + (node.isPlaceholder ? 0 : estimateTokensFromLength(node.textLength)), 0),
            };
        },
        // 面板的 Dreamer-slice KPI：所查看会话的项目
        // 验证覆盖率 + 最新维护计数。惰性 getter——
        // 面板轮询它们，挂载时什么都不运行。
        memoryStats: (sessionId, identity) => {
            if (memoryWriter === undefined)
                return undefined;
            // 遥测从此作用域最新 recall 解析出的身份
            // 优先：正是头部显示的项目，而进程
            // 服务多个会话（first-seen 会回答别人的
            // 项目）。Config 和会话注册表是回退。
            const resolved = identity
                ?? config.memory?.project
                ?? (sessionId !== undefined ? projects.sessionIdentity.get(sessionId) : undefined)
                ?? [...projects.seenIdentities][0];
            if (resolved === undefined)
                return undefined;
            try {
                const stats = memoryWriter.stats(resolved);
                return { total: stats.rows, verified: stats.verified, unverified: stats.unverified };
            }
            catch {
                return undefined;
            }
        },
        maintenanceLast: maintenance.maintenanceLast,
        startedAt,
    });
    // 浏览器半部分的路由。上方的服务是共享的，因此 webServer
    // 重新挂载只会重新注册路由。
    ctx.inject(['webServer'], (scope) => {
        const webServer = scope.webServer;
        scope.effect(() => webServer.register({
            kind: 'prefix',
            path: '/mc-telemetry',
            handler: (req, res) => telemetry.handle(req, res),
        }));
        journal?.info('boot', 'telemetry route attached for the browser half', {
            telemetry: '/mc-telemetry',
            routes: ['/mc-telemetry/summary', '/mc-telemetry/events'],
        });
        telemetryRouteAttached = true;
        scope.effect(() => webServer.register({
            kind: 'prefix',
            path: '/mc-embedding',
            handler: async (req, res) => {
                // 每次读取/操作前刷新：通过主机凭据存储保存或清除的密钥
                // 必须在下一次请求生效，无需重启。
                await lane.embedding.refreshCredentials();
                return lane.embedding.handle(req, res);
            },
        }));
        journal?.info('boot', 'embedding route attached for the browser half', {
            embedding: '/mc-embedding',
            routes: ['/mc-embedding/status', '/mc-embedding/models', '/mc-embedding/probe', '/mc-embedding/rebuild'],
        });
    });
    // Android/桌面桥是可选的。`['dshGo']`（永远不是 `['dshGo?']`）
    // 让无桥桌面正常挂载；inject 回调在那里
    // 根本不运行。同一遥测服务和嵌入通道为它供料。
    attachOptionalGoNative(ctx, {
        telemetry,
        embedding: lane.embedding,
        logger: ctx.logger,
    });
    // ── 维护周期（适配器在 MC's dreamer 中的切片）────────────
    //（上方已接线，早于遥测，因为摘要的维护 KPI
    // 读取其计数）。
    // 原生计量器显示的占用表，来自同一来源：
    // 主机的 `contextPressure` 投影。projectedTokens 是最后一次
    // 请求的提示词侧用量加上自采样以来表面的有符号变动
    // ——它回答的是下一次请求，而不是我们的通道
    // 账本携带的上一次请求账单（两者读数不同，用户注意到了）。
    // 读数仅在真正新颖时才写入 journal（见
    // dsh/context-pressure.ts）：每个不同读数过去都会写一行，
    // 在重负载时测得约 10 行/分钟。遥测向面板提供最新
    // 行，因此两个表在一个阈值步内一致。
    ctx.inject(['sessionProjections'], (scope) => {
        // 有意采用结构性而非主机类型：`SessionProjectionMap` 是
        // 可合并扩展的，而 `contextPressure` 由 token meter 在运行时注册，
        // 因此主机类型的键联合无法命名我们的键。
        const registry = scope.sessionProjections;
        if (registry === undefined)
            return;
        projectionRegistryRef = registry;
        const lastBySession = new Map();
        const disposeListener = registry.onChanged((session, key, value) => {
            try {
                const sid = typeof session?.id === 'string' ? session.id : '';
                if (key === 'contextBreakdown') {
                    cacheProjection(sid === '' ? undefined : sid, value);
                    return;
                }
                if (journal === undefined || key !== 'contextPressure')
                    return;
                const reading = value;
                if (!shouldLogContextPressure(lastBySession.get(sid), reading))
                    return;
                lastBySession.set(sid, { used: pressureUsedTokens(reading), window: reading.contextWindow ?? 0 });
                if (lastBySession.size > 64) {
                    const oldest = lastBySession.keys().next().value;
                    if (oldest !== undefined)
                        lastBySession.delete(oldest);
                }
                const used = pressureUsedTokens(reading);
                journal.info('context-pressure', `context pressure reading: ${String(used)} / ${String(reading.contextWindow ?? 0)} tok`, {
                    projectedTokens: reading.projectedTokens,
                    pressureTokens: reading.pressureTokens,
                    contextWindow: reading.contextWindow,
                }, sid === '' ? undefined : sid);
            }
            catch {
                // 失败的读取绝不能破坏主机的投影驱动
            }
        });
        // 监听器的 disposer 随此 inject fiber 走——作用域重载会
        // 重新运行整个 inject 并干净地替换监听器。
        return () => {
            disposeListener();
            if (projectionRegistryRef === registry)
                projectionRegistryRef = undefined;
        };
    });
    // 配置漂移警报（2026-10-12）：profile 的 `config` 块采用替换
    // 语义，曾经静默丢弃三个开关键——开关回退
    // 到默认值且没有错误行，约 12 小时后靠推理发现。
    // 将此挂载的有效快照与上一次挂载的快照（持久化在适配器元数据表中）
    // 比较，并在有东西偏离时大声说明。首次
    // 挂载只做种子。失败开放：元数据失败不得破坏启动。
    const switches = buildSwitchSnapshot(config);
    try {
        const previousRaw = stores.getMeta(SWITCH_SNAPSHOT_META_KEY);
        if (previousRaw !== undefined) {
            const previous = JSON.parse(previousRaw);
            for (const row of diffSwitches(previous, switches)) {
                const detail = { key: row.key, before: row.before, after: row.after };
                if (row.severity === 'went-off') {
                    journal?.warn('config-drift', `switch went OFF: ${row.key} (${String(row.before)} -> ${String(row.after)})`, detail);
                }
                else {
                    journal?.info('config-drift', `switch changed: ${row.key} (${String(row.before)} -> ${String(row.after)})`, detail);
                }
            }
        }
        stores.setMeta(SWITCH_SNAPSHOT_META_KEY, JSON.stringify(switches));
    }
    catch (error) {
        journal?.warn('config-drift', `switch snapshot diff failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    journal?.info('boot', `adapter booted (tools: ${toolMode}, historian: ${liveBoolean(config.historianEnabled, true) === false ? 'off' : llm === undefined ? 'no-llm' : 'on'})`, {
        version: 'phase2',
        dbPath: stores.dbPath,
        schemaVersion: SCHEMA_VERSION,
        recoveredHistorianRuns,
        switches,
        // 仅在此挂载落地自有语料库时设置（全新机器）
        ...lane.corpusBootstrap === undefined ? {} : { corpusBootstrap: lane.corpusBootstrap },
        tools: { mode: toolMode, registered: config.registerTools !== false },
        engine: stores.getMeta('compaction_engine'),
        memory: stores.getMeta('memory_bridge'),
        memoryWrite: stores.getMeta('memory_write'),
        telemetry: telemetryRouteAttached ? '/mc-telemetry' : 'pending (registers with webServer)',
        // 为显示解析一次；tick 本身在决策时解析。
        maintenance: {
            enabled: liveBoolean(config.maintenance?.enabled, true) !== false,
            intervalMs: Math.max(60_000, liveNumber(config.maintenance?.intervalMs, 1_800_000)),
            verify: llm === undefined
                ? 'off (no llm)'
                : (() => {
                    const provider = liveString(config.maintenance?.verifyProvider, '');
                    const model = liveString(config.maintenance?.verifyModel, '');
                    if (provider.length > 0 && model.length > 0)
                        return `${provider}/${model}`;
                    // 未固定：tick 跟随主对话的最新路由
                    //（后者胜出）；每个 tick 的 journal 行携带实际路由。
                    return 'follow-session';
                })(),
        },
        historian: {
            enabled: liveBoolean(config.historianEnabled, true) !== false && llm !== undefined,
            // 为显示解析一次；通道本身在使用时重新读取。
            route: historianRouteOf() === undefined
                ? 'follow-session'
                : `${historianRouteOf().provider}/${historianRouteOf().model}`,
            reasoningEffort: historianEffortOf() ?? 'default',
        },
        journal: { enabled: journal !== undefined, mirror: journal?.mirrorPath, retentionDays: liveNumber(config.journal?.retentionDays, 30) },
        // 融合 v7 的待观察翻转（boot 行可见，巡检核对配置漂移）。
        // compartmentGuardMode 已于 2026-10-16 退役，不再进 boot 行。
        forceWaitReadyMs: liveNumber(config.policy?.forceWaitReadyMs, 0),
        memoryScoringEnabled: liveBoolean(config.memory?.scoring?.enabled, true),
        policy: {
            executeThreshold: policy.executeThreshold,
            forceThreshold: policy.forceThreshold,
            assumedContextWindow: policy.assumedContextWindow,
            ttlMs: policy.ttlMs,
            protectedToolResults: policy.protectedToolResults,
            historianProtectedNodes: policy.historianProtectedNodes,
            historianMinNodes: policy.historianMinNodes,
            historianTimeoutMs: policy.historianTimeoutMs,
            historianMaxTokens: policy.historianMaxTokens,
            historianMaxTokensCeiling: policy.historianMaxTokensCeiling,
            historianMinBudgetTokens: policy.historianMinBudgetTokens,
            baselineTokens: policy.baselineTokens,
            memoryLimit: policy.memoryLimit,
        },
    });
    ctx.effect(() => () => {
        // 先置标志：持有旧闭包的陈旧引擎必须看到 disposed
        // 才能触碰下方正在关闭的任何句柄。
        adapterDisposed = true;
        for (const dispose of disposers.splice(0))
            dispose();
        telemetry.close();
        memoryWriter?.close();
        profileWriter?.close();
        memorySearch?.close();
        memoryRecall?.close();
        stores.close();
    }, 'magic-context dsh adapter listeners and stores');
    ctx.logger.info('magic-context dsh adapter: phase-2 management loop wired');
}
// 公共入口表面：仅外部消费者（POC 套件和
// 加载器的默认导出）实际导入的内容。其他一切都在
// 包内从拥有它的模块导入。
export { replaceToolResultWithPlaceholder } from "./dsh/seams.js";
export { reclaimForEmergency } from "./dsh/emergency.js";
export { openStores } from "./core/stores.js";
export { DEFAULT_POLICY } from "./core/policy.js";
export { openJournal, redactData, formatJournalLine, recoverOrphanHistorianRuns } from "./core/journal.js";
export { runManagementPass } from "./dsh/management-pass.js";
export { policyOf } from "./dsh/volatile.js";
/**
 * 加载器（以及插件页面的设置表单）读取的运行时 schema。
 *
 * 只声明用户可能调整的字段，且只有这些字段是 `.volatile()`
 * ——主机的 `settings.describe` 只投影易变字段，因此
 * 未声明或非易变字段就没有表单控件。schemastery
 * 会原样传递未声明键（已验证），因此 `defineTool`、
 * `compactionBase`、`historian` 等保持配置原样。
 *
 * 易变性也是“立即生效”背后的机制：加载器将仅易变的更改提交到实时引用中，
 * 而不重新挂载 fiber，此插件在每个决策点通过 {@link policyOf} 读取这些引用。
 *
 * `memory` 故意不在这里声明。schemastery 会用默认值物化已声明的
 * 嵌套对象，因此声明它会给每个 profile 一个 `memory` 对象，即使用户没配置任何东西——而在此插件中，
 * `memory` 的存在本身就会打开共享存储的读写桥。
 * Memory 默认开启（自 0.9.0 起为分发默认值）；只有显式 `memory.enabled: false` 才退出。
 * 其阈值在补丁中编辑。
 *
 * dsh-go 已发布的 schema 表单从 `meta.description` 派生字段和组标签
 * （schema_fields.dart `labelFor` → `_describedText`：
 * `_fitsTitle` 为 ≤18 个 rune 且无换行；更长的英文描述不能用仅中文的 `leadingPhrase` 路径）。
 * 因此这些描述在两种语言中都是简洁标签，而非长提示。测试固定 18-rune
 * 限制，让手机得到真正的 zh/en 标签而不是自动人性化的键。
 */
export const Config = z.object({
    historianEnabled: z.boolean().default(true)
        .extra('description', { zh: '后台历史摘要', en: 'Historian' })
        .volatile(),
    registerCompactionEngine: z.boolean().default(false)
        .extra('description', { zh: '压缩接管', en: 'Compaction seam' })
        .volatile(),
    /** 每个有动作的轮次在会话流中一条通知条目（见 session-notice.ts）。 */
    sessionNotices: z.boolean().default(true)
        .extra('description', { zh: '会话提示', en: 'Session notices' })
        .volatile(),
    /**
     * 自动搜索提示：每个用户回合一条“你可能记得相关的事”条目，
     * 由用户自己的话构建（见 search-hint.ts）。
     */
    searchHint: z.boolean().default(true)
        .extra('description', { zh: '检索提示', en: 'Search hint' })
        .volatile(),
    /**
     * 维护周期（适配器在 MC's dreamer 中的切片）：只要记忆写入器可写，
     * TTL 过期总会运行；LLM 验证另外需要显式路由，因为 tick 没有可继承路由的会话。
     */
    maintenance: z.object({
        enabled: z.boolean().default(true)
            .extra('description', { zh: '启用维护', en: 'Maintenance on' })
            .volatile(),
        intervalMs: z.number().min(60_000).default(1_800_000)
            .extra('description', { zh: '维护间隔', en: 'Interval' })
            .volatile(),
        /** 空 provider/model = 验证关闭（schemastery 对象不能可选）。 */
        verifyProvider: z.string().default('')
            .extra('description', { zh: '验证服务', en: 'Verify provider' })
            .volatile(),
        verifyModel: z.string().default('')
            .extra('description', { zh: '验证模型', en: 'Verify model' })
            .volatile(),
    })
        .extra('description', { zh: '维护', en: 'Maintenance' })
        .collapse(),
    /**
     * 生成路由：带外 historian 和 `/compact` 摘要。
     *
     * 与维护路由一样是一对：固定时两半都必须非空；
     * 空的一半表示“跟随会话路由的模型”，这是
     * 发布默认值（也是正确选择——摘要会成为未来上下文，
     * 因此对话自己的模型通常是安全选择）。声明该
     * 块是安全的：与 `memory` 不同，它唯一的效果是路由覆盖，
     * 因此物化的空对象不会开启任何东西。
     */
    historian: z.object({
        provider: z.string().default('')
            .extra('description', { zh: '摘要服务', en: 'Historian provider' })
            .volatile(),
        model: z.string().default('')
            .extra('description', { zh: '摘要模型', en: 'Historian model' })
            .volatile(),
        /** 可选的提供者/模型专用推理强度；留空 = 主机默认。 */
        reasoningEffort: z.string().default('')
            .extra('description', { zh: '推理强度', en: 'Reasoning effort' })
            .volatile(),
    })
        .extra('description', { zh: '历史摘要', en: 'Historian' })
        .collapse(),
    /**
     * T20：项目记忆嵌入提供者。本地 MiniLM 是默认值；
     * 远程路径仅兼容 OpenAI。声明此块是安全的：
     * 除非 `provider` 从 `local` 切走，否则没有副作用。
     */
    embedding: z.object({
        provider: z.union([
            z.const('local').extra('description', { zh: '本地 MiniLM', en: 'Local MiniLM' }),
            z.const('openai-compatible').extra('description', { zh: 'OpenAI 兼容', en: 'OpenAI-compatible' }),
            z.const('off').extra('description', { zh: '关闭语义检索', en: 'Off' }),
        ]).default('local')
            .extra('description', { zh: '向量服务', en: 'Embedding provider' })
            .volatile(),
        preset: z.union([
            z.const('siliconflow').extra('description', { zh: '硅基流动', en: 'SiliconFlow' }),
            z.const('custom').extra('description', { zh: '自定义', en: 'Custom' }),
        ]).default('siliconflow')
            .extra('description', { zh: '服务预设', en: 'Service preset' })
            .volatile(),
        endpoint: z.string().default('')
            .extra('description', { zh: '接口地址（自定义预设）', en: 'Endpoint (Custom preset only)' })
            .volatile(),
        authHeader: z.union([
            z.const('authorization').extra('description', { zh: 'Authorization', en: 'Authorization' }),
            z.const('api-key').extra('description', { zh: 'api-key', en: 'api-key' }),
        ]).default('authorization')
            .extra('description', { zh: '认证头（自定义预设）', en: 'Auth header (Custom preset only)' })
            .volatile(),
        model: z.string().default('')
            .extra('description', { zh: '模型 ID（仅远程）', en: 'Remote provider only' })
            .volatile(),
        // 默认值必须非空：dsh-go 的原生表单会隐藏
        // `role('credential-ref')` 字段，并通过其兄弟字段的
        // 值或 schema 默认值绑定密钥。桌面用户可以清除它以使用无认证的自定义
        // 端点；运行时仍将空引用视为未绑定。
        apiKeyEnv: z.string().default('SILICONFLOW_API_KEY')
            .role('credential-ref')
            .extra('description', { zh: '密钥变量（仅远程）', en: 'Remote provider only' })
            .volatile(),
        apiKey: z.string().default('')
            .role('secret')
            .extra('description', { zh: '密钥（仅远程）', en: 'Remote provider only' })
            .volatile(),
        dimensions: z.union([z.number(), z.const(null)]).default(0)
            .extra('description', { zh: '向量维度（仅远程）', en: 'Remote provider only' })
            .volatile(),
        queryInstruction: z.string().default('')
            .extra('description', { zh: '查询前缀（仅远程）', en: 'Remote provider only' })
            .volatile(),
        documentPrefix: z.string().default('')
            .extra('description', { zh: '文档前缀（仅远程）', en: 'Remote provider only' })
            .volatile(),
        // 边界位于 `resolveEmbeddingConfig` 中，因此格式错误的手工编辑值
        // 会回退而不是中止 profile 启动。
        timeoutMs: z.number().default(8_000)
            .extra('description', { zh: '请求超时（仅远程）', en: 'Remote provider only' })
            .volatile(),
        queryTimeoutMs: z.number().default(2_500)
            .extra('description', { zh: '查询超时（仅远程）', en: 'Remote provider only' })
            .volatile(),
        batchSize: z.number().default(16)
            .extra('description', { zh: '批大小（仅远程）', en: 'Remote provider only' })
            .volatile(),
    })
        .extra('description', { zh: '向量检索', en: 'Embedding' })
        .collapse(),
    journal: z.object({
        enabled: z.boolean().default(true)
            .extra('description', { zh: '启用日志', en: 'Journal on' })
            .volatile(),
        level: z.union([
            z.const('info').extra('description', { zh: 'info（全部）', en: 'info (all)' }),
            z.const('warn').extra('description', { zh: 'warn 起', en: 'warn and up' }),
            z.const('error').extra('description', { zh: '仅 error', en: 'errors only' }),
        ]).default('info')
            .extra('description', { zh: '日志级别', en: 'Log level' })
            .volatile(),
        /** min(1)：意外的 0/负值会在打开时清理整张表。 */
        retentionDays: z.number().min(1).default(30)
            .extra('description', { zh: '保留天数', en: 'Retention days' })
            .volatile(),
        mirror: z.boolean().default(true)
            .extra('description', { zh: '文本镜像', en: 'Text mirror' })
            .volatile(),
    })
        .extra('description', { zh: '日志', en: 'Journal' })
        .collapse(),
    policy: z.object({
        /** execute 区间打开时的使用百分比（0-100）。 */
        executeThreshold: z.number().min(0).max(100).default(65)
            .extra('description', { zh: '执行阈值', en: 'Execute threshold' })
            .volatile(),
        /** 回收变为无条件的使用百分比（0-100）。 */
        forceThreshold: z.number().min(0).max(100).default(85)
            .extra('description', { zh: '强制阈值', en: 'Force threshold' })
            .volatile(),
        /**
         * 路由模型未披露窗口时用于调度的假定窗口。
         * 没有它，不发布窗口的路由会永远推迟到 'no-window'，
         * 从而静默禁用 execute 区间。
         */
        assumedContextWindow: z.number().min(1).default(256_000)
            .extra('description', { zh: '假定窗口', en: 'Assumed window' })
            .volatile(),
        ttlMs: z.number().default(300_000)
            .extra('description', { zh: '决策缓存', en: 'Decision cache' })
            .volatile(),
        protectedToolResults: z.number().default(8)
            .extra('description', { zh: '保护结果', en: 'Protected results' })
            .volatile(),
        historianProtectedNodes: z.number().default(8)
            .extra('description', { zh: '摘要保护', en: 'Summary guard' })
            .volatile(),
        historianMinNodes: z.number().default(3)
            .extra('description', { zh: '摘要节点', en: 'Historian nodes' })
            .volatile(),
        /** 单次 historian 运行的墙上时钟预算；耗尽的预算会记录 `failed`。
         *  120s：大积压（600+ 待处理节点）实测每个摘要约 60s+。 */
        historianTimeoutMs: z.number().default(120_000)
            .extra('description', { zh: '摘要超时', en: 'Historian timeout' })
            .volatile(),
        /** historian 的生成上限；historian 会将其提高到至少 8192。 */
        historianMaxTokens: z.number().default(8_192)
            .extra('description', { zh: '摘要上限', en: 'Historian cap' })
            .volatile(),
        /** historian 在 token 上限截断后可以升级到的上限（重试时翻倍）。 */
        historianMaxTokensCeiling: z.number().default(32_768)
            .extra('description', { zh: '摘要封顶', en: 'Summary ceiling' })
            .volatile(),
        historianMinBudgetTokens: z.number().default(5_000)
            .extra('description', { zh: '摘要预算', en: 'Historian budget' })
            .volatile(),
        baselineTokens: z.number().default(2_000)
            .extra('description', { zh: '基线预算', en: 'Baseline budget' })
            .volatile(),
        memoryBudgetTokens: z.number().default(8_000)
            .extra('description', { zh: '记忆预算', en: 'Memory budget' })
            .volatile(),
        memoryLimit: z.number().default(40)
            .extra('description', { zh: '记忆条数', en: 'Memory limit' })
            .volatile(),
        /**
         * 溢出路径在丢弃通道之前对在途 historian 的等待
         *（0 = 从不等待——已发布默认值；观察后再翻转）。
         */
        forceWaitReadyMs: z.number().min(0).default(0)
            .extra('description', { zh: '溢出等待', en: 'Overflow wait' })
            .volatile(),
    })
        .extra('description', { zh: '回收策略', en: 'Reclaim policy' })
        .collapse(),
});
/**
 * 作为可加载对象的插件。这是每种加载模式挂载的东西：
 * profile 加载器取包的默认导出，树内粘合代码和
 * 测试直接将其传给 `ctx.plugin`——必需服务（`inject`）、apply 入口和运行时 `Config` 的唯一真相来源。
 *
 * `Config` 必须位于默认导出上：加载器的 `unwrapExports` 选择
 * 默认对象并从中读取 `Config`，因此单独的具名 `export const
 * Config` 会被静默忽略，配置永远不会解析
 *（在 cordis 4.0.4 上测得）。
 */
export default { name, inject, apply, Config };
