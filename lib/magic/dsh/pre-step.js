import { decidePass, pressurePercent, pressureWindowTokens } from "../core/policy.js";
import { PROFILE_M0_BUDGET_TOKENS, resolveIdentitySpec } from "../core/memory-bridge.js";
import { errText } from "../core/types.js";
import { estimateTokens } from "../core/compartments.js";
import { DSH_EVENTS, enumerateSurfaceNodes, enumerateSurfaceToolResults, requestContextOf, wireStrandedResults, } from "./seams.js";
import { repairWirePairing, runManagementPass } from "./management-pass.js";
import { landPendingDrops } from "./drop-landing.js";
import { syncMachineDomain } from "../core/machine-domain.js";
import { historianInFlight, runHistorian, } from "./historian.js";
import { clearWrapupMarker, planWrapupRange, readWrapupMarker, writeWrapupMarker, WRAPUP_MAX_ATTEMPTS, } from "./wrapup-command.js";
import { buildChannel1Reminder, buildChannel2Reminder, buildDeskSection, decideReduceNudge, } from "./reduce-guidance.js";
import { appendSessionNotice } from "./session-notice.js";
import { detectProjectDrift } from "./project-drift.js";
import { liveBoolean, liveRoute, liveString } from "./volatile.js";
import { planSearchHint } from "./search-hint.js";
function sameSeqList(left, right) {
    return left.length === right.length && left.every((seq, index) => seq === right[index]);
}
/**
 * 本请求中最新的 REAL 用户提示词，用于自动搜索提示。宿主
 * 上下文节点和本适配器自身的条目也是 user 角色消息，因此
 * 按其标记跳过，而非仅按角色判断。
 */
function latestUserPromptText(messages) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message === undefined || message.role !== 'user' || !Array.isArray(message.content))
            continue;
        const text = message.content
            .filter(block => block.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n');
        if (text.trim().length === 0)
            continue;
        if (text.includes('<magic-context>') || text.startsWith('Magic Context ·'))
            continue;
        return { text, turnKey: typeof message.id === 'string' ? message.id : text.slice(0, 64) };
    }
    return undefined;
}
export function preStepListener(deps) {
    const { ctx, config, stores, journal, llm, reduceTracker, lane, projects, seenSessions, activePolicy } = deps;
    const { seenIdentities, sessionIdentity } = projects;
    const { memoryRecall, memoryWriter, profileWriter, visibleMemoryIdsBySession } = lane;
    /** 每个会话的连续 defer 次数，按原因键控，仅用于记录状态转换。 */
    const deferStreak = new Map();
    /** 一次性标志：发生漂移的 pre-step 负载应只警告一次，而非每一步都警告。 */
    let payloadDriftWarned = false;
    return async (payload, next) => {
        // 引擎的挂载/卸载走 step band：reconcile 是两个布尔
        // 值，当无变化时读取，并且绝不能使本轮失败。
        deps.reconcileEngine?.();
        const decision = await next();
        if (decision.kind !== 'enter')
            return decision;
        // 容忍结构差异的身份读取：这一行位于所有 fail-open band
        // 之前，因此若宿主重构从 pre-step 负载中移除了 `agent`
        // （目前由 agent 调度器注入），否则会抛进
        // 宿主的 waterfall 并导致整轮失败。跳过本步骤的适配器
        // 工作会降级为“adapter idle”；doctor 心跳才是
        // 持久暴露该漂移的机制。
        const sessionId = payload.agent?.session?.id;
        if (sessionId === undefined) {
            if (!payloadDriftWarned) {
                payloadDriftWarned = true;
                journal?.error('error', 'pre-step payload has no agent.session.id — adapter bands skipped this step (host payload drift?)', { scope: 'pre-step' });
            }
            return decision;
        }
        // Admission 不做任何盖章——这是故意的。`ctx_reduce` 和 drop /
        // emergency 通道针对 surface TOOL RESULTS 解析标签；`ctx_expand`
        // 解析持久化的标签记录及其调用的原始事件，因此它
        // 不需要实时占位符。给用户消息或
        // 宿主注入的上下文节点（runtime-context、skill-catalog、time-context）
        // 加句柄永远无法生效：`ctx_reduce` 会回答“当前 surface 上没有
        // 这样的 tool-output 标签”，而 `ctx_expand` 会回答“不是
        // tool-result 标签”。不同于 opencode/pi——它们盖一个一次性的 per-call
        // 数组，所以印记永远不会到达记录——DSH 有 ONE 个 surface，由
        // 模型和 UI 共享，且没有 wire-only 缝隙。死句柄不是
        // 免费的：它会出现在对话转录中，而 `session-title`
        // 从第一条 `source: 'user'`
        // 消息推导其确定性回退，因此它也会成为会话标题（实测：seq 9
        // `§1§ …` -> seq 15 `title: "§1§ 一个新的问题：现在会话"`）。只有 tool
        // 结果携带句柄；流不受影响。
        const messages = decision.messages;
        // 手动 `/ctx-flush`：命令只持久化标记。在这里落地，
        // 在压力决策之前，这样 NEXT 请求就能看到占位符
        // 即使普通 execute band 会 defer。这与自动流程使用的是同一个落地
        // 辅助函数；它从不启动 Historian 或摘要。
        // `flushLanded` 还会使压力读数过期：surface 在
        // 该读数之后发生了变化，因此同一轮的 force band 不得
        // 针对它回收第二批。
        let flushLanded = false;
        const replacedTags = [];
        const generationBeforeFlush = payload.agent.session.surface?.replaceGeneration;
        try {
            const flushTags = deps.stores.listFlushRequestedDrops(sessionId);
            if (flushTags.length > 0) {
                const landing = landPendingDrops({
                    session: payload.agent.session,
                    sessionId,
                    stores: deps.stores,
                    tags: flushTags,
                    journal: deps.journal,
                    onReplaced: tag => {
                        flushLanded = true;
                        replacedTags.push(tag);
                    },
                });
                flushLanded = flushLanded || landing.landed.length > 0;
                deps.stores.clearFlushRequests(sessionId, flushTags);
            }
        }
        catch (error) {
            // 保留标记，让后续 preStep 可以重试；命令已经
            // 告诉用户变更处于待处理状态，而非已应用。不追加会话通知：
            // flush 通道不得在落地之外变更 surface。
            deps.journal?.warn('error', `flush landing failed: ${errText(error)}`, { scope: 'flush', replacedTags }, sessionId);
        }
        finally {
            // 部分落地可能在替换节点之后、调用方
            // 看到 `landing` 之前抛出异常；surface generation 才是
            // 本轮压力读数已过期的权威信号。
            if (generationBeforeFlush !== undefined
                && payload.agent.session.surface.replaceGeneration !== generationBeforeFlush) {
                flushLanded = true;
            }
        }
        // Reduce 指引（desk 部分 + Channel 1/2）通过下方的
        // SystemPrompt 服务接入——一个静态部分加一个动态上下文——
        // 而不是在此重写消息。preStep 的唯一职责是 REAL USER
        // TURN 计数器，供 sticky refire 间隔使用：观察最新消息
        // id 在每步是幂等的，因此同一轮重复的 preStep 只计一次。
        if (liveBoolean(config.reduceGuidance, true)) {
            try {
                const newest = messages.at(-1);
                if (newest !== undefined)
                    reduceTracker.observeUserMessage(sessionId, newest.id);
            }
            catch {
                // 计数仅为提示性；绝不因此使本轮失败
            }
        }
        // 自动搜索提示（上游 `auto-search-runner`）：每个用户轮次一条提示，
        // 由用户自己的话构建。使用 await，因为提示必须随
        // 其计算所针对的请求一起发送，但每条路径都是 fail-open，且
        // 搜索自带截止时间。
        //
        // 提示不会在此追加到会话。这个 waterfall band 运行于
        // 宿主写入 step/start 和第一条 system/message 之前，因此
        // 在新会话的第一步直接追加会占用 surface 节点 0，
        // 加载器在重放时拒绝该日志（2026-10-09 protected-head
        // 事故）。提示改为在被接纳的批次内传递：下方的
        // 附录并入 `decision.messages`，由宿主在其自身的
        // system-prompt 提交之后持久化——头部总是在每个轮次
        // 最先落地，且提示仍随本请求发送。上半场临时方案（当 surface
        // 无头时跳过）已被此次载体变更淘汰。
        let hintAppendix;
        if (deps.searchHints !== undefined && liveBoolean(config.searchHint, true)) {
            try {
                const prompt = latestUserPromptText(messages);
                if (prompt !== undefined) {
                    const outcome = await planSearchHint({
                        search: lane.searchForSession,
                        tracker: deps.searchHints,
                        ...journal === undefined ? {} : { journal },
                    }, { sessionId, session: payload.agent.session, text: prompt.text, turnKey: prompt.turnKey });
                    if (outcome.action === 'hinted')
                        hintAppendix = outcome.message;
                }
            }
            catch {
                // 提示是一种优化；绝不因此使本轮失败
            }
        }
        // 跨项目漂移观察：本轮自身的文本是唯一信号
        // DSH 提供的关于工作发生在 WHERE 的信号（没有 per-turn working
        // directory）。最新消息中的外部 git 根目录会得到一条 warn 级
        // journal 行，每轮一条——这些数据量化跨项目
        // 会话实际发生的频率（以及事实是否落入错误的项目）。
        try {
            const newestMessage = messages.at(-1);
            const driftText = newestMessage === undefined
                ? ''
                : newestMessage.content
                    .map(block => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
                    .join('\n');
            if (driftText.length >= 8) {
                const drift = detectProjectDrift(driftText, payload.agent.session.header.cwd);
                if (drift !== undefined) {
                    journal?.warn('project-drift', `cross-project work observed (${String(drift.foreignRoots.length)} foreign root(s))`, {
                        sessionRoot: drift.sessionRoot,
                        foreignRoots: drift.foreignRoots,
                    }, sessionId);
                }
            }
        }
        catch {
            // 仅观察；绝不因此使本轮失败
        }
        // 在此为维护扫描注册会话的项目身份，
        // 而不只是在 pass-execute 分支中：安静的对话永远不会越过
        // 压缩阈值，于是扫描没有可服务的身份——
        // 每个 tick 都空转（实测 18:24，remount 后
        // maintenance 行为零，尽管有活跃会话）。
        try {
            const projectSpec = config.memory?.project ?? payload.agent.session.header.cwd;
            const memoryIdentity = projectSpec === undefined ? undefined : resolveIdentitySpec(projectSpec);
            if (memoryIdentity !== undefined) {
                seenIdentities.add(memoryIdentity);
                sessionIdentity.set(sessionId, memoryIdentity);
                if (sessionIdentity.size > 512) {
                    const oldest = sessionIdentity.keys().next().value;
                    if (oldest !== undefined)
                        sessionIdentity.delete(oldest);
                }
            }
        }
        catch {
            // 注册仅为提示性；绝不因此使本轮失败
        }
        // ── 压力决策 + execute-band 管理流程（Phase 1 + 2） ──
        // 会话 surface 只在 execute band 内或上方的
        // 显式 `/ctx-flush` 通道中被修改：execute band 是有计费的
        // bust 才会购买回收（MC 的“drops land on the next bust cycle”，转译为
        // 持久 surface）；flush 是用户的显式例外。
        try {
            if (!seenSessions.has(sessionId)) {
                seenSessions.add(sessionId);
                journal?.info('session-first-seen', 'session first seen by the adapter', {
                    turn: payload.turn,
                    step: payload.step,
                }, sessionId);
            }
            const latest = stores.latestUsage(sessionId);
            const context = requestContextOf(payload.agent.session);
            // 实时阈值：设置表单的编辑会立即到达本流程。
            const policy = activePolicy();
            // 不披露窗口的路由按假定窗口安排：
            // 未定义的分母会在每一步都 defer 'no-window'，因此
            // execute band——以及其后等待的每一次 drop——永远不会打开。
            const pressureWindow = pressureWindowTokens(context.contextWindow, policy);
            const pressure = pressurePercent(latest, pressureWindow);
            // 在注入的 surface 上次变更之前记录的读数，测量的是
            // 一个已不存在的提示（一个 compartment 落地 / 基线在其后被
            // 重新冻结）。它仍是本流程的唯一大小信号
            // 决策依据，但 force band 不得据此回收——否则
            // 压缩最终会白白再丢弃一批内容。
            const historyChangedAt = stores.latestHistoryChangeAt(sessionId);
            const pressureStale = flushLanded || (latest !== undefined && historyChangedAt !== undefined
                && historyChangedAt > latest.recordedAt);
            // 排队的 /ctx-wrapup 请求强制进行一次 execute pass，即使低于
            // 压力阈值。标记本身就是队列；命令从不调用
            // 模型。实时读取它，以免格式错误的一行卡住本轮。
            let wrapup;
            try {
                wrapup = readWrapupMarker(stores, sessionId);
            }
            catch (error) {
                journal?.warn('wrapup', `wrapup marker read failed: ${errText(error)}`, {}, sessionId);
            }
            const pass = wrapup === undefined
                ? decidePass({
                    latest,
                    pressure,
                    now: Date.now(),
                    policy,
                    // 铁律：悬空的 tool_result 会让每个严格 provider 的请求都 400，
                    // 因此无论压力如何都强制进入 execute band。
                    wireDefects: wireStrandedResults(payload.agent.session).length,
                })
                : { kind: 'execute', reason: 'wrapup-pending' };
            const usage = latest === undefined ? undefined : {
                input: latest.inputTokens ?? 0,
                cacheRead: latest.cacheReadTokens ?? 0,
                cacheWrite: latest.cacheWriteTokens ?? 0,
            };
            if (context.provider !== undefined && context.model !== undefined) {
                deps.noteSessionRoute?.({ provider: context.provider, model: context.model });
            }
            const basePassData = {
                reason: pass.reason,
                pressure: pressure === undefined ? undefined : Number(pressure.toFixed(1)),
                // pass 行中可见：过期读数解释了为何高
                // 百分比没有回收（见 force-band 保护）。
                ...pressureStale ? { pressureStale: true } : {},
                // 决策实际使用的分母，若为假定值而非路由自身读数
                // 则会标记出来。
                contextWindow: pressureWindow,
                ...context.contextWindow === undefined ? { contextWindowAssumed: true } : {},
                route: context.provider === undefined || context.model === undefined
                    ? undefined
                    : `${context.provider}/${context.model}`,
                usage,
            };
            if (pass.kind === 'execute') {
                // 项目身份每次流程只解析一次（git 查询在进程内
                // 缓存）。显式的 `git:`/`dir:` 值本身已经是
                // 一个身份；只有目录需要解析。
                const projectSpec = config.memory?.project ?? payload.agent.session.header.cwd;
                const memoryIdentity = projectSpec === undefined
                    ? undefined
                    : resolveIdentitySpec(projectSpec);
                // 维护扫描维护本进程实际服务过的
                // 每个身份（配置的项目无条件加入），
                // 而 session→identity 映射将遥测面板的统计限定到
                // 所查看对话正在处理的项目。
                if (memoryIdentity !== undefined) {
                    seenIdentities.add(memoryIdentity);
                    if (sessionId !== undefined) {
                        sessionIdentity.set(sessionId, memoryIdentity);
                        if (sessionIdentity.size > 512) {
                            const oldest = sessionIdentity.keys().next().value;
                            if (oldest !== undefined)
                                sessionIdentity.delete(oldest);
                        }
                    }
                }
                // WP10：让 machine 域的成员资格与项目保持同步，这些项目
                // 是本进程实际服务过的，在 recall 解析 peers 之前——
                // 否则项目的首次流程会在未加入该域的情况下读取它。
                // 幂等，且在 `memory.global.machine.enabled` 之前为空操作。
                if (memoryRecall !== undefined) {
                    syncMachineDomain(stores, {
                        identities: [...seenIdentities],
                        config: {
                            ...config.memory?.global?.machine?.enabled === undefined
                                ? {}
                                : { enabled: liveBoolean(config.memory?.global?.machine?.enabled, true) },
                            ...config.memory?.global?.machine?.excludeProjects === undefined
                                ? {}
                                : { excludeProjects: config.memory.global.machine.excludeProjects },
                        },
                        now: Date.now(),
                    });
                }
                const memories = memoryRecall?.recall({
                    ...projectSpec === undefined ? {} : { project: projectSpec },
                    domainProjects: config.memory?.domainProjects,
                    shareCategories: config.memory?.shareCategories,
                    budgetTokens: policy.memoryBudgetTokens,
                    limit: policy.memoryLimit,
                    // B2（MC m0_compose.rs:104-116）：冻结前缀针对
                    // HARD 重建时钟评估过期——在周期中途过期的一行不得
                    // 使缓存失效。下一次 HARD 重建会用实时时钟重新组合
                    // 并冻结新时间。
                    now: stores.baselineState(sessionId)?.frozenAt ?? Date.now(),
                    // 增量通道：存储水位线之上的所有内容
                    // 都是会话内新增，在 m[1] 中渲染，保持 m[0] 字节稳定。
                    ...stores.baselineState(sessionId)?.maxMemoryId === undefined
                        ? {}
                        : { maxMemoryId: stores.baselineState(sessionId)?.maxMemoryId },
                    // S(t) 衰减评分（schema v7）：sidecar 统计 + 实时配置；
                    // 内部的 `enabled` 控制是否接管排序，统计始终随行。
                    ...memoryIdentity === undefined ? {} : { scoring: lane.memoryScoring(memoryIdentity) },
                });
                // WP8：用户画像。使用自己的读取和自己的生活水位线——
                // 画像不受项目身份影响，且该通道可以
                // 关闭（`memory.global.user.render`，默认 true），而
                // 完全不影响记忆召回。
                const profileEnabled = liveBoolean(config.memory?.global?.user?.render, true);
                const profile = !profileEnabled || memoryRecall === undefined
                    ? undefined
                    : memoryRecall.profileRecall({
                        // 冻结前缀纪律，与记忆召回相同：m[0] 画像
                        // 针对 HARD 重建时钟评估，而非实时时钟。
                        now: stores.baselineState(sessionId)?.frozenAt ?? Date.now(),
                        budgetTokens: PROFILE_M0_BUDGET_TOKENS,
                        ...stores.baselineState(sessionId)?.profileWatermark === undefined
                            ? {}
                            : { maxId: stores.baselineState(sessionId)?.profileWatermark },
                    });
                // A2（MC getVisibleMemoryIds）：注入块当前渲染的 ids
                // 正是 ctx_memory search 作为已可见内容抑制的。每次流程
                // 替换，仅存于进程内存，缺失时 fail-open。
                if (memories !== undefined) {
                    visibleMemoryIdsBySession.delete(sessionId);
                    visibleMemoryIdsBySession.set(sessionId, new Set([
                        ...memories.rows.map(row => row.id),
                        ...memories.newRows.map(row => row.id),
                    ]));
                    if (visibleMemoryIdsBySession.size > 256) {
                        const oldest = visibleMemoryIdsBySession.keys().next().value;
                        if (oldest !== undefined)
                            visibleMemoryIdsBySession.delete(oldest);
                    }
                }
                // S(t) sidecar（schema v7）：recall 注入会强化这些行以用于
                // 未来排序，且孤儿清扫会丢弃其 memory
                // 已离开可见池的统计行。影子收集——无论是否启用
                // 排序接管都会运行。Fail-open：评分统计仅作参考。
                if (memories !== undefined && memoryIdentity !== undefined) {
                    try {
                        const statsNow = Date.now();
                        for (const row of memories.rows)
                            stores.recordMemoryEvent(memoryIdentity, row.id, 'injection', statsNow);
                        for (const row of memories.newRows)
                            stores.recordMemoryEvent(memoryIdentity, row.id, 'injection', statsNow);
                        const knownIds = new Set(memories.eligibleIds);
                        for (const row of memories.newRows)
                            knownIds.add(row.id);
                        stores.pruneMemoryStats(memoryIdentity, [...knownIds]);
                    }
                    catch {
                        /* 评分统计仅作参考 */
                    }
                }
                // 水位线直接从存储读取，因此 HARD 重建可以
                // 即使本次流程未召回任何行也会冻结它（新会话的
                // 首次流程，这正是其关键所在）。
                const currentMaxMemoryId = memoryRecall?.maxMemoryId(projectSpec) ?? 0;
                // 非增量通道（contract §6）：`memory_mutation_log` 中高于
                // 冻结游标的行在 m[1] 区域渲染为 `<memory-updates>`，因此
                // update/archive/supersede 无需重建 m[0] 即可到达模型。
                // `afterId` 是上次 HARD 重建冻结的游标（从未折叠过的
                // 会话为 0），并且 epoch 指纹会在每次
                // 流程中传递：管理流程仅在前后两个指纹
                // 都存在时才标记 epoch 变化。
                const mutations = memoryRecall?.mutations({
                    ...projectSpec === undefined ? {} : { project: projectSpec },
                    domainProjects: config.memory?.domainProjects,
                    shareCategories: config.memory?.shareCategories,
                    afterId: stores.baselineState(sessionId)?.maxMemoryMutationId ?? 0,
                    limit: policy.memoryLimit,
                    now: Date.now(),
                });
                if (memories !== undefined && (memories.lines.length > 0 || memories.newLines.length > 0)) {
                    journal?.info('memory-recall', `recalled ${String(memories.rows.length)} project memories into m[0]`
                        + `${memories.newLines.length > 0 ? `, ${String(memories.newLines.length)} new in m[1]` : ''}`, {
                        rows: memories.rows.length,
                        newRows: memories.newLines.length,
                        digest: memories.digest.slice(0, 12),
                        budgetTokens: policy.memoryBudgetTokens,
                        estTokens: memories.lines.reduce((total, line) => total + estimateTokens(line), 0),
                        identity: memories.identity,
                        maxMemoryId: memories.currentMaxMemoryId,
                        domains: memories.domains,
                        members: memories.members?.length,
                        projects: [...new Set(memories.rows.map(row => row.projectPath.slice(0, 24)))],
                    }, sessionId);
                }
                if (profile !== undefined && (profile.lines.length > 0 || profile.newLines.length > 0)) {
                    journal?.info('profile-recall', `injected ${String(profile.lines.length)} profile row(s) into m[0]`
                        + `${profile.newLines.length > 0 ? `, ${String(profile.newLines.length)} new in m[1]` : ''}`, {
                        rows: profile.rows.length,
                        newRows: profile.newRows.length,
                        digest: profile.digest.slice(0, 12),
                        watermark: stores.baselineState(sessionId)?.profileWatermark,
                        currentMaxId: profile.currentMaxId,
                        estTokens: profile.lines.reduce((total, line) => total + estimateTokens(line), 0),
                    }, sessionId);
                }
                // generation pin 是实时的设置表单字段：每次流程
                // 都重新读取，并将半填写的配对视为“跟随会话路由”。
                const generationRoute = liveRoute(config.historian?.provider, config.historian?.model);
                const generationEffort = liveString(config.historian?.reasoningEffort, '').trim();
                // Auto 跟随会话路由；effort 仍然生效。只有当
                // 既没有 pin 也没有实时会话路由时，才
                // 没有可附加的对象。
                const sessionRoute = context.provider === undefined || context.model === undefined
                    ? undefined
                    : { provider: context.provider, model: context.model };
                const historianBaseRoute = generationRoute ?? sessionRoute;
                const historianRoute = historianBaseRoute === undefined
                    ? undefined
                    : generationEffort === ''
                        ? historianBaseRoute
                        : { ...historianBaseRoute, reasoningEffort: generationEffort };
                const profileCollectSink = profileWriter === undefined || profileWriter.status.ok !== true
                    || !liveBoolean(config.memory?.global?.user?.collect, true)
                    ? undefined
                    : (collect) => profileWriter.recordCandidates(collect);
                // ── /ctx-wrapup：手动执行一次 historian，然后走正常 execute 通道 ──
                // 标记就是队列。命令从不调用模型；本流程
                // 拥有路由/召回/画像输入，因此是运行 historian
                // 并发布其 compartment 的唯一正确位置。
                let wrapupActive = wrapup;
                let wrapupCompartmentId;
                let wrapupRange;
                if (wrapupActive !== undefined) {
                    const attempted = { ...wrapupActive, attempts: wrapupActive.attempts + 1 };
                    try {
                        writeWrapupMarker(stores, sessionId, attempted);
                        wrapupActive = attempted;
                    }
                    catch (error) {
                        try {
                            clearWrapupMarker(stores, sessionId);
                        }
                        catch { /* 尽力而为 */ }
                        journal?.warn('wrapup', `wrapup marker could not persist attempts: ${errText(error)}`, {}, sessionId);
                        wrapupActive = undefined;
                    }
                    if (wrapupActive !== undefined && wrapupActive.attempts > WRAPUP_MAX_ATTEMPTS) {
                        try {
                            clearWrapupMarker(stores, sessionId);
                        }
                        catch { /* 尽力而为 */ }
                        journal?.warn('wrapup', `wrapup stopped after ${String(WRAPUP_MAX_ATTEMPTS)} attempts`, {
                            attempts: wrapupActive.attempts,
                        }, sessionId);
                        wrapupActive = undefined;
                    }
                }
                if (wrapupActive !== undefined) {
                    if (wrapupActive.compartmentIds.length > 0) {
                        wrapupCompartmentId = wrapupActive.compartmentIds[wrapupActive.compartmentIds.length - 1];
                    }
                    else if (llm === undefined || liveBoolean(config.historianEnabled, true) === false) {
                        try {
                            clearWrapupMarker(stores, sessionId);
                        }
                        catch { /* 尽力而为 */ }
                        journal?.warn('wrapup', 'wrapup dropped: the historian is unavailable or disabled', {}, sessionId);
                        wrapupActive = undefined;
                    }
                    else if (historianInFlight(sessionId) !== undefined) {
                        journal?.info('wrapup', 'wrapup waiting: a historian run is already in flight', {}, sessionId);
                    }
                    else {
                        try {
                            const landing = landPendingDrops({
                                session: payload.agent.session,
                                sessionId,
                                stores,
                                tags: stores.listPendingDrops(sessionId),
                                ...journal === undefined ? {} : { journal },
                            });
                            const repaired = repairWirePairing({
                                session: payload.agent.session,
                                sessionId,
                                ...journal === undefined ? {} : { journal },
                            });
                            const baselineNodeSeq = stores.baselineState(sessionId)?.nodeSeq;
                            const nodesNow = enumerateSurfaceNodes(payload.agent.session);
                            const coveredNow = stores.coveredSeqs(sessionId);
                            // 上一次尝试可能已存储了 compartment，但未能
                            // 持久化其 ID。它自己覆盖的 seqs 会使正常 planner
                            // 成为空操作，因此尝试每个近期 compartment，并移除
                            // 其自身的声明。仅采纳精确范围匹配；不相关的自动
                            // 运行绝不能悄悄满足一次手动 wrapup。
                            const recent = stores.listCompartments(sessionId)
                                .filter(compartment => compartment.createdAt >= wrapupActive.requestedAt)
                                .filter(compartment => compartment.landedReason === undefined)
                                .sort((left, right) => right.createdAt - left.createdAt);
                            let adopted;
                            for (const candidate of recent) {
                                const withoutCandidate = new Set(coveredNow);
                                for (const seq of candidate.coveredSeqs)
                                    withoutCandidate.delete(seq);
                                const candidateRange = planWrapupRange({
                                    nodes: nodesNow,
                                    keep: wrapupActive.keep,
                                    covered: withoutCandidate,
                                    ...baselineNodeSeq === undefined ? {} : { baselineNodeSeq },
                                });
                                if (candidateRange !== undefined
                                    && sameSeqList(candidate.coveredSeqs, candidateRange.prefix.map(node => node.seq))) {
                                    adopted = candidate;
                                    wrapupRange = candidateRange;
                                    break;
                                }
                            }
                            if (adopted === undefined) {
                                wrapupRange = planWrapupRange({
                                    nodes: nodesNow,
                                    keep: wrapupActive.keep,
                                    covered: coveredNow,
                                    ...baselineNodeSeq === undefined ? {} : { baselineNodeSeq },
                                });
                            }
                            if (wrapupRange === undefined) {
                                try {
                                    clearWrapupMarker(stores, sessionId);
                                }
                                catch { /* 尽力而为 */ }
                                journal?.info('wrapup', 'wrapup no-op: the live surface no longer has an eligible span', {
                                    landed: landing.landed.length,
                                    wireRepaired: repaired,
                                }, sessionId);
                                wrapupActive = undefined;
                            }
                            else {
                                if (adopted !== undefined) {
                                    wrapupCompartmentId = adopted.compartmentId;
                                    const withId = {
                                        ...wrapupActive,
                                        compartmentIds: [adopted.compartmentId],
                                        retainedEligible: wrapupRange.retainedEligible,
                                        compactedEntries: wrapupRange.compactedEntries,
                                    };
                                    try {
                                        writeWrapupMarker(stores, sessionId, withId);
                                    }
                                    catch { /* 本次流程仍可完成采纳 */ }
                                    wrapupActive = withId;
                                    journal?.info('wrapup', `adopted compartment §C${String(adopted.compartmentId)}§ for the pending wrapup`, {
                                        compartmentId: adopted.compartmentId,
                                        retainedEligible: wrapupRange.retainedEligible,
                                        compactedEntries: wrapupRange.compactedEntries,
                                    }, sessionId);
                                }
                                else {
                                    const deps = {
                                        stores,
                                        policy,
                                        llm,
                                        logger: ctx.logger,
                                        ...journal === undefined ? {} : { journal },
                                        ...historianRoute === undefined ? {} : { route: historianRoute },
                                        ...profileCollectSink === undefined ? {} : { profileCollect: profileCollectSink },
                                    };
                                    const compartment = await runHistorian(deps, {
                                        sessionId,
                                        session: payload.agent.session,
                                        nodes: enumerateSurfaceNodes(payload.agent.session),
                                        forcedRange: wrapupRange.prefix,
                                        ...context.contextWindow === undefined ? {} : { contextWindow: context.contextWindow },
                                        ...historianRoute === undefined ? {} : { route: historianRoute },
                                        ...payload.signal === undefined ? {} : { signal: payload.signal },
                                        trigger: 'manual',
                                    });
                                    if (compartment === undefined) {
                                        try {
                                            clearWrapupMarker(stores, sessionId);
                                        }
                                        catch { /* 尽力而为 */ }
                                        journal?.info('wrapup', 'wrapup no-op: the historian returned no compartment', {
                                            landed: landing.landed.length,
                                            wireRepaired: repaired,
                                        }, sessionId);
                                        wrapupActive = undefined;
                                    }
                                    else {
                                        wrapupCompartmentId = compartment.compartmentId;
                                        const withId = {
                                            ...wrapupActive,
                                            compartmentIds: [compartment.compartmentId],
                                            retainedEligible: wrapupRange.retainedEligible,
                                            compactedEntries: wrapupRange.compactedEntries,
                                        };
                                        try {
                                            writeWrapupMarker(stores, sessionId, withId);
                                        }
                                        catch (error) {
                                            journal?.warn('wrapup', `wrapup ID could not persist; exact-span adoption will recover: ${errText(error)}`, {
                                                compartmentId: compartment.compartmentId,
                                            }, sessionId);
                                        }
                                        wrapupActive = withId;
                                        journal?.info('wrapup', `manual historian stored §C${String(compartment.compartmentId)}§`, {
                                            compartmentId: compartment.compartmentId,
                                            landed: landing.landed.length,
                                            wireRepaired: repaired,
                                            retainedEligible: wrapupRange.retainedEligible,
                                            compactedEntries: wrapupRange.compactedEntries,
                                        }, sessionId);
                                    }
                                }
                            }
                        }
                        catch (error) {
                            try {
                                clearWrapupMarker(stores, sessionId);
                            }
                            catch { /* 尽力而为 */ }
                            journal?.warn('wrapup', `wrapup failed before publish: ${errText(error)}`, {}, sessionId);
                            wrapupActive = undefined;
                        }
                    }
                }
                const outcome = runManagementPass({
                    session: payload.agent.session,
                    sessionId,
                    stores,
                    policy,
                    logger: ctx.logger,
                    pass,
                    pressure,
                    ...pressureStale ? { pressureStale: true } : {},
                    ...pass.reason === 'wrapup-pending' ? { skipForce: true } : {},
                    ...journal === undefined ? {} : { journal },
                    ...context.provider === undefined || context.model === undefined
                        ? {}
                        : { route: { provider: context.provider, model: context.model } },
                    ...context.contextWindow === undefined ? {} : { contextWindow: context.contextWindow },
                    ...liveBoolean(config.historianEnabled, true) === false || llm === undefined || pass.reason === 'wrapup-pending'
                        ? {}
                        : {
                            historian: {
                                llm,
                                ...historianRoute === undefined ? {} : { route: historianRoute },
                            },
                        },
                    ...memoryRecall === undefined
                        ? {}
                        : {
                            memories: {
                                digest: memories?.digest ?? '',
                                lines: memories?.lines ?? [],
                                newLines: memories?.newLines ?? [],
                                // 对仍高于水位线的 memory 执行 `update`
                                // 会写入一行 mutation-log 而不改变 id，因此该行
                                // 否则会在 `<new-memories>`（当前
                                // 内容）中渲染一次，又在 `<memory-updates>`（相同内容）中渲染一次。
                                // 传入 ids 可让渲染器抑制重复项。
                                newMemoryIds: memories?.newRows.map(row => row.id) ?? [],
                                // MC 只宣告其目标为 m[0] 基线
                                // 实际渲染过的行的变更（inject-compartments.ts:2843-2848）：
                                // 对预算截断行的变更会是幽灵指针。
                                baselineIds: memories?.rows.map(row => row.id) ?? [],
                                // A1：预算前的可见集合——强制
                                // 出现在 `<memory-updates>`/`<new-memories>` 中的行的权威依据
                                // （inject-compartments.ts:2822-2869）。
                                eligibleIds: memories?.eligibleIds ?? [],
                                eligibleRows: memories?.eligibleRows ?? [],
                                maxMemoryId: currentMaxMemoryId,
                            },
                        },
                    ...profile === undefined ? {} : { profile },
                    // `cursor` 故意是当前最大 mutation id，而非分页
                    // 读取游标：在 HARD 重建时 m[0] 会吞下至今为止的一切，
                    // 因此冻结部分页会重新渲染它已折叠的行。
                    ...mutations === undefined
                        ? {}
                        : {
                            memoryUpdates: {
                                updates: mutations.updates,
                                cursor: mutations.currentCursor,
                                projectEpochFingerprint: mutations.projectEpochFingerprint,
                            },
                        },
                    ...memoryWriter === undefined || memoryIdentity === undefined || config.memory?.autoPromote === false
                        ? {}
                        : { memoryPromote: (promote) => memoryWriter.promoteFacts(promote), memoryIdentity },
                    // WP5：`user` 域的收集开关——实时读取，因此可
                    // 无需 remount 即翻转，且默认 OFF，因为该通道会在
                    // 共享 contract 中暂存行。historian 会记录它暂存了什么
                    // （包括归一化丢弃了什么），因此该开关的效果
                    // 可从 journal 看到，而非从池大小推断。
                    ...profileCollectSink === undefined ? {} : { profileCollect: profileCollectSink },
                });
                if (wrapupActive !== undefined && wrapupCompartmentId !== undefined) {
                    const target = stores.listCompartments(sessionId)
                        .find(compartment => compartment.compartmentId === wrapupCompartmentId);
                    if (target === undefined) {
                        try {
                            clearWrapupMarker(stores, sessionId);
                        }
                        catch { /* 尽力而为 */ }
                        journal?.warn('wrapup', `wrapup target §C${String(wrapupCompartmentId)}§ disappeared; marker cleared`, {
                            compartmentId: wrapupCompartmentId,
                        }, sessionId);
                    }
                    else if (target.landedReason !== undefined) {
                        try {
                            clearWrapupMarker(stores, sessionId);
                        }
                        catch { /* 尽力而为 */ }
                        journal?.warn('wrapup', `wrapup target §C${String(wrapupCompartmentId)}§ was rejected; marker cleared`, {
                            compartmentId: wrapupCompartmentId,
                            reason: target.landedReason,
                        }, sessionId);
                    }
                    else if (target.landedEventSeq === undefined) {
                        journal?.info('wrapup', `wrapup target §C${String(wrapupCompartmentId)}§ deferred; retrying next pre-step`, {
                            compartmentId: wrapupCompartmentId,
                            attempts: wrapupActive.attempts,
                        }, sessionId);
                    }
                    else if (outcome.baselineOk) {
                        try {
                            clearWrapupMarker(stores, sessionId);
                        }
                        catch { /* 尽力而为 */ }
                        journal?.info('wrapup', `wrapup complete: §C${String(wrapupCompartmentId)}§ published and baseline refreshed`, {
                            compartmentId: wrapupCompartmentId,
                        }, sessionId);
                    }
                    else {
                        journal?.warn('wrapup', `wrapup published §C${String(wrapupCompartmentId)}§ but baseline refresh failed; retrying`, {
                            compartmentId: wrapupCompartmentId,
                        }, sessionId);
                    }
                }
                journal?.info('pass', `execute (${pass.reason}) at ${pressure?.toFixed(1) ?? '?'}%`, {
                    decision: 'execute',
                    ...basePassData,
                    landed: outcome.landedDrops,
                    published: outcome.published,
                    forceDropped: outcome.forceDropped,
                    baseline: outcome.baselineUpdated ? 'refreshed' : 'unchanged',
                    ...pass.reason === 'wrapup-pending'
                        ? {
                            wrapup: {
                                compartmentId: wrapupCompartmentId ?? null,
                                trigger: 'manual',
                                retainedEligible: wrapupActive?.retainedEligible
                                    ?? wrapupRange?.retainedEligible
                                    ?? 0,
                                compactedEntries: wrapupActive?.compactedEntries
                                    ?? wrapupRange?.compactedEntries
                                    ?? 0,
                            },
                        }
                        : {},
                    historianStarted: outcome.historianStarted,
                    // 净回收证明：本流程前后的 surface 估算。
                    tokensBefore: outcome.tokensBefore,
                    tokensAfter: outcome.tokensAfter,
                    tokensDelta: outcome.tokensAfter - outcome.tokensBefore,
                    factsPromoted: outcome.factsPromoted,
                    factsSeenAgain: outcome.factsSeenAgain,
                }, sessionId);
                // 实时会话流的 Channel A：每次流程一条通知条目，
                // 仅当实际执行了操作（publish / force-drop / promotion）。
                // `appendSessionNotice` 是 fail-open 的，无值得注意之事时保持安静，并
                // 拒绝无头 surface（在宿主写入 surface node 0
                // 之前的带外追加会使日志无法加载——2026-10-09
                // 事故；见 docs/dsh-surface-write-audit-2026-10-09.md）。拒绝
                // 意味着 execute band 在无头 surface 上打开，这按理
                // 不可能（无 surface ⇒ 无 usage 且无 wire defects ⇒ defer），因此
                // 会作为异常记入 journal，而非静默丢弃。
                if (liveBoolean(config.sessionNotices, true)) {
                    const notice = appendSessionNotice({ session: payload.agent.session, result: outcome });
                    if (notice.ok) {
                        journal?.info('session-notice', notice.summary, { seq: notice.seq }, sessionId);
                    }
                    else if (notice.reason === 'headless-surface') {
                        journal?.warn('session-notice', 'notice suppressed: session surface has no protected head yet', {
                            reason: notice.reason,
                        }, sessionId);
                    }
                    else if (notice.reason === 'append-failed') {
                        journal?.warn('session-notice', `notice append failed: ${notice.detail ?? '?'}`, {
                            detail: notice.detail,
                        }, sessionId);
                    }
                }
                deferStreak.delete(sessionId);
            }
            else {
                // Defer 流程每步都会重复：仅记录原因的状态 TRANSITIONS，
                // 同时携带连续共享当前原因的 defer 次数，以便
                // journal 保持可审阅而不会泛滥。
                const streak = deferStreak.get(sessionId);
                if (streak === undefined || streak.reason !== pass.reason) {
                    deferStreak.set(sessionId, { reason: pass.reason, count: 1 });
                    journal?.info('pass', `defer (${pass.reason}) at ${pressure?.toFixed(1) ?? '?'}%`, {
                        decision: 'defer',
                        ...basePassData,
                        consecutive: 1,
                    }, sessionId);
                }
                else {
                    streak.count += 1;
                }
            }
        }
        catch (error) {
            const detail = errText(error);
            journal?.error('error', `management pass failed: ${detail}`, { scope: 'pre-step', detail }, sessionId);
            // 失败的管理流程绝不能卡住本轮：记录日志并继续
            // 处理带标记的消息（MC per-turn fail-open）。下一流程
            // 基于持久状态重新决策。
            ctx.logger.warn(`magic-context: management pass failed (continuing): ${detail}`);
        }
        return { ...decision, messages: hintAppendix === undefined ? messages : [...messages, hintAppendix] };
    };
}
/**
 * 通过 SystemPrompt 服务提供的 Reduce 指引（与 MC 对齐）：一个 STATIC desk
 * 部分（每次组装字节相同，因此系统提示保持
 * 前缀缓存稳定）加一个 DYNAMIC 上下文，其 provider 每次组装
 * 重新测量未盖章的尾部，并且只在 band 触发时渲染 MC 提醒文案——
 * 空文本不贡献任何内容。监听器随注入 fiber 释放
 * （作用域重载会重跑整个注入）。
 */
export function injectReduceGuidance(deps) {
    const { ctx, config, stores, journal, reduceTracker, lane } = deps;
    if (liveBoolean(config.reduceGuidance, true) === false)
        return;
    ctx.inject(['systemPrompt'], (scope) => {
        const systemPrompt = scope.systemPrompt;
        if (systemPrompt === undefined)
            return;
        scope.effect(() => systemPrompt.section({
            name: 'magic-context-desk',
            text: buildDeskSection(lane.memoryEnabled),
            order: 900,
        }));
        scope.effect(() => systemPrompt.context({
            name: 'magic-context-reduce',
            order: 910,
            text: (assembly) => {
                try {
                    const agent = assembly.agent;
                    const session = agent?.session;
                    if (session === undefined)
                        return '';
                    const sessionId = session.id;
                    const tagged = enumerateSurfaceToolResults(session, callId => stores.getTag(sessionId, { kind: 'tool-result', callId }))
                        .filter(node => node.tagNumber !== undefined);
                    if (tagged.length === 0)
                        return '';
                    const tailToolTokens = tagged.reduce((total, node) => total + Math.ceil(node.textLength / 4), 0);
                    const undropped = tagged.filter(node => !node.isPlaceholder);
                    const undroppedTokens = undropped.reduce((total, node) => total + Math.ceil(node.textLength / 4), 0);
                    const state = reduceTracker.state(sessionId);
                    const nudge = decideReduceNudge({
                        tailToolTokens,
                        undroppedTokens,
                        realUserTurnCount: state.realUserTurnCount,
                        ...state.lastBand === undefined ? {} : { lastBand: state.lastBand },
                        lastOrdinal: state.lastOrdinal,
                        ...state.lastOrdinalTurn === undefined ? {} : { lastOrdinalTurn: state.lastOrdinalTurn },
                    });
                    // 轮次必须是会话的真实用户轮次计数，而不能是字面量：
                    // record 将其持久化为 lastOrdinalTurn，而 decideReduceNudge 的
                    // sticky gap 是 realUserTurnCount - lastOrdinalTurn。字面量 0 会让
                    // gap 被读成整个轮次计数，因此任何超过 5 个用户
                    // 轮次的会话都会在每次 system-prompt
                    // 组装时重新触发其 channel2 提醒（2026-10-25 实测：11 分钟内 33 条提醒，
                    // 每条都被宿主的 assemble→preStep-append→
                    // reassemble 循环重复记入一次）。
                    reduceTracker.record(sessionId, nudge, state.realUserTurnCount);
                    if (!nudge.fire || nudge.level === undefined)
                        return '';
                    const hints = undropped.slice(0, 4).map(node => ({ tagNumber: node.tagNumber }));
                    const reminder = nudge.level === 'channel2'
                        ? buildChannel2Reminder(undroppedTokens, undropped.length, hints)
                        : buildChannel1Reminder(nudge.level, undroppedTokens, undropped.length, hints, nudge.sticky);
                    journal?.info('pass', `reduce nudge (${nudge.level})`, {
                        decision: 'reduce-nudge',
                        band: nudge.band,
                        tailToolTokens,
                        undroppedTokens,
                    }, sessionId);
                    return reminder;
                }
                catch {
                    // remount 中途关闭的 store 必须降级为不发出提醒。
                    return '';
                }
            },
        }));
    });
}
