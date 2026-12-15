/**
 * 管理轮次 —— 适配器在执行带内所做的全部工作，
 * 集中在一处，按 local-context-cost 的顺序：
 *
 *   1. 将排队的 ctx_reduce 标记落地为 `[dropped §N§]` 占位符；
 *   2. 将史官的压缩段发布为 `[compacted §C<n>§]` 范围
 *      替换（摘要本身随基线节点传递）；
 *   3. 当压力达到强制带时强制回收；
 *   4. 刷新 m[0]/m[1] 基线节点 —— 但仅当其渲染后的
 *      内容确实发生变化时（无操作的轮次不得使缓存失效）；
 *   5. 带外触发史官（它会写入一条存储记录；线上内容
 *      不会因此发生任何变化）。
 *
 * 所有表层工作都只在这里发生：执行带是唯一的
 * 缓存失效许可，上述每一步都是消耗该许可的持久化变更。
 */
import { compactedPlaceholder, estimateTokens, findBaselineRange, renderBaseline, renderMemoryUpdates, stripBaseline, } from "../core/compartments.js";
import { renderMemoryLine } from "../core/memory-bridge.js";
import { errText } from "../core/types.js";
import { reclaimForEmergency } from "./emergency.js";
import { runHistorian } from "./historian.js";
import { landPendingDrops } from "./drop-landing.js";
import { enumerateSurfaceNodes, enumerateSurfaceToolResults, magicContextSource, pairingClosedWindow, replaceSurfaceRange, syntheticNodeId, wireStrandedResults, } from "./seams.js";
/** 每个当前表层节点的预估 token 数（与 index.ts 中的应急
 * 通道共用 —— #731 的适配保护需要整个表层的估算值）。 */
export function surfaceTokens(session) {
    return enumerateSurfaceNodes(session).reduce((total, node) => total + (node.hasText ? estimateTokens(node.text) : 0), 0);
}
/** 节点当前携带的基线块（如果存在）。 */
function baselineBlockOf(text) {
    const range = findBaselineRange(text);
    return range === undefined ? undefined : text.slice(range.start, range.end);
}
/** 将基线块拼接到节点自身（不含基线的）内容之前。 */
function composeBaselineContent(node, block) {
    const stripped = stripBaseline(node.text);
    const content = [{ type: 'text', text: block }];
    if (stripped.length > 0)
        content.push({ type: 'text', text: stripped });
    return content;
}
/** 将存储的压缩段拆分为冻结的 m[0] 集合与 m[1] 增量。 */
export function splitBaselineSets(compartments, state) {
    if (state === undefined)
        return { baseline: [...compartments], delta: [] };
    return {
        baseline: compartments.filter(compartment => compartment.createdAt <= state.frozenAt),
        delta: compartments.filter(compartment => compartment.createdAt > state.frozenAt),
    };
}
function publishCompartments(input) {
    const published = [];
    let factsPromoted = 0;
    let factsSeenAgain = 0;
    const baselineNodeSeq = input.stores.baselineState(input.sessionId)?.nodeSeq;
    for (const compartment of input.stores.listUnlandedCompartments(input.sessionId)) {
        const covered = new Set(compartment.coveredSeqs);
        // 宿主会遮蔽两个
        // 端点之间位置范围内的每个节点，而非压缩段覆盖的
        // 子集（`host: packages/core/session/src/surface.ts:433`，断言于 `:363`）。
        // 只引用覆盖的子集会在第一个在压缩段起草后
        // 进入范围的节点上抛出异常，而这会使整个
        // 轮次失败 —— 每一轮都如此，因此什么也无法落地。在这里枚举实时表层
        // （调用点的快照早于上一次替换）并引用
        // 整个范围。
        const live = enumerateSurfaceNodes(input.session);
        const positions = [];
        live.forEach((node, index) => {
            if (covered.has(node.seq))
                positions.push(index);
        });
        if (positions.length === 0 || (baselineNodeSeq !== undefined && covered.has(baselineNodeSeq))) {
            input.stores.markCompartmentLanded(input.sessionId, compartment.compartmentId, 0);
            continue;
        }
        const rawFirst = positions[0];
        const rawLast = positions[positions.length - 1];
        // 丢弃占位符会把结果重新排到表层尾部，而它的
        // tool_use 仍留在被覆盖的区间内；若范围从两者之间截断
        // 会使结果搁浅，下一次提供方请求将无法通过校验
        // （2026-10-09 实时发现）。截断前先扩展到工具配对闭合处。
        const span = pairingClosedWindow(live, rawFirst, rawLast);
        const range = live.slice(span.first, span.last + 1);
        // m[0] 冻结在表层头部：把它折进压缩段
        // 会导致下一次刷新把某个无关的 `user` 节点改写为
        // 基线。改为延迟处理；表层继续前进后保护条件即解除。
        if (baselineNodeSeq !== undefined && range.some(node => node.seq === baselineNodeSeq)) {
            input.journal?.warn('compartment-published', `compartment §C${String(compartment.compartmentId)}§ deferred: its range now contains the m[0] baseline node`, {
                compartmentId: compartment.compartmentId,
                reason: 'baseline-in-range',
                nodes: range.length,
            }, input.sessionId);
            continue;
        }
        // 注（2026-10-16）：fusion-v7 发布守卫曾位于此处（观察 /
        // 强制执行基于漂移 + 无收益的判定）。经用户决定已停用：在整个
        // 观察窗口内（2026-10-09 提交 96337e00b → 2026-10-16）
        // journal 记录了 0 次 `compartment-guard` 命中，而干净发布为 58
        // 条 `compartment-published` 记录，因此即便 `enforce` 也永远不会触发 ——
        // 零收益，却多了一种拖延发布的方式。上面的位置范围 +
        // 配对闭合仍是落地的完整纪律。
        const first = range[0];
        const last = range[range.length - 1];
        // 此处宿主校验器的拒绝（2026-10-08 实时事件：修复前的
        // 遮蔽列表漏掉了进入范围的节点，2 个会话共出现 69 条 journal 错误 ——
        // 同一份有毒草稿在每一轮都抛出异常）对这份草稿必须是终态的，
        // 绝不能陷入重试循环，也绝不能饿死排在它后面的草稿：
        // 将其作为已拒绝退役（已覆盖的声明保持占用，避免重新摘要洪泛；
        // 该区间如实保留在线上）并让循环继续前进。
        let landedSeq;
        try {
            landedSeq = replaceSurfaceRange(input.session, first.seq, last.seq, [{ type: 'text', text: compactedPlaceholder(compartment.compartmentId) }], range.map(node => node.seq), syntheticNodeId(`mc-compacted-${String(compartment.compartmentId)}`), magicContextSource(`Magic Context · compartment §C${String(compartment.compartmentId)}§ replaced ${String(range.length)} node(s) on the wire`));
        }
        catch (error) {
            input.stores.markCompartmentRejected(input.sessionId, compartment.compartmentId, 'replace-failed');
            input.journal?.error('compartment-published', `compartment §C${String(compartment.compartmentId)}§ replace refused; retired as rejected (span stays on the wire)`, {
                compartmentId: compartment.compartmentId,
                reason: 'replace-failed',
                nodes: range.length,
                error: errText(error),
            }, input.sessionId);
            continue;
        }
        input.stores.markCompartmentLanded(input.sessionId, compartment.compartmentId, landedSeq);
        published.push(compartment.compartmentId);
        input.journal?.info('compartment-published', `compartment §C${String(compartment.compartmentId)}§ replaced ${String(range.length)} nodes on the wire`, {
            compartmentId: compartment.compartmentId,
            nodes: range.length,
            coveredTokens: compartment.coveredTokens,
            estTokensReclaimed: range.reduce((total, node) => total + estimateTokens(node.text), 0),
            nodeSeq: landedSeq,
            importance: compartment.importance,
            ...((span.first !== rawFirst || span.last !== rawLast)
                ? { pairingClosure: { rawFirst, rawLast, first: span.first, last: span.last } }
                : {}),
        }, input.sessionId);
        // local-context-cost 在同一次发布步骤中提升压缩段中的事实
        // （`compartment-runner-incremental.ts:1077`）。我们这边不是单个 SQLite
        // 事务（压缩段存储与记忆存储分属不同的
        // 数据库，所有者也不同），因此失败会被记入日志，事实
        // 会持久保留在压缩段记录中，供以后重试 —— 回收绝不能
        // 因记忆问题而停滞。
        if (input.memoryPromote !== undefined && input.memoryIdentity !== undefined && compartment.facts.length > 0) {
            try {
                const outcome = input.memoryPromote({
                    identity: input.memoryIdentity,
                    facts: compartment.facts,
                    sessionId: input.sessionId,
                });
                factsPromoted += outcome.inserted.length;
                factsSeenAgain += outcome.seenAgain.length;
                input.journal?.info('memory-promote', `promoted ${String(outcome.inserted.length)} fact(s) into project memory`
                    + `${outcome.seenAgain.length > 0 ? `, ${String(outcome.seenAgain.length)} already known` : ''}`, {
                    compartmentId: compartment.compartmentId,
                    identity: input.memoryIdentity,
                    inserted: outcome.inserted.map(row => ({ id: row.id, category: row.category })),
                    seenAgain: outcome.seenAgain.map(row => row.id),
                    skipped: outcome.skipped,
                }, input.sessionId);
            }
            catch (error) {
                const detail = errText(error);
                input.journal?.error('error', `memory promotion failed: ${detail}`, {
                    scope: 'memory-promote',
                    detail,
                    compartmentId: compartment.compartmentId,
                }, input.sessionId);
            }
        }
    }
    return { ids: published, factsPromoted, factsSeenAgain };
}
/**
 * 在管理轮次之外发布就绪的压缩段 —— 提供方溢出
 * 路径（index.ts `agent/request-error`）先落地记忆库，再丢弃工具
 * 结果：一次替换回收整个已摘要的区间，紧急丢弃
 * 只丢弃单个工具结果，而且请求已经失败过一次，所以
 * 缓存失效的损失不会超过那次失败重试。
 *
 * request-error 通道实质上就是强制执行带 ——
 * 与线路修复铁律属于同一类例外（提供方
 * 以原样拒绝了线路）。表层纪律与管理轮次的发布
 * 通道相同（配对闭合、m[0] 基线延迟）。此处不刷新基线和
 * 不提升事实：两者都属于下一次执行轮次，事
 * 实持久留在压缩段记录中，提升重试是幂等的
 * （再次见到时去重）。
 */
export function publishReadyCompartments(input) {
    return { ids: publishCompartments(input).ids };
}
/**
 * 刷新基线节点：当前第一个 `user` 节点在其自身内容之前
 * 携带 m[0]/m[1] 块。返回表层是否
 * 发生变化。强制重建（尚无状态、路由变化、记忆摘要变化）
 * 会再次冻结 m[0] 并清空增量；否则增量继续增长。
 */
function refreshBaseline(input, nodes) {
    const now = input.now?.() ?? Date.now();
    // 只有已落地的摘要才会出现在线上。发布一个压缩段可能被
    // 延迟或终态拒绝；在原始区间仍在线时
    // 将其摘要渲染进基线会重复上下文。
    const compartments = input.stores
        .listCompartments(input.sessionId)
        .filter(compartment => compartment.landedEventSeq !== undefined);
    const memories = input.memories;
    const profile = input.profile;
    const updates = input.memoryUpdates;
    const previous = input.stores.baselineState(input.sessionId);
    const routeChanged = previous !== undefined
        && (previous.provider !== input.route?.provider || previous.model !== input.route?.model);
    const memoriesChanged = previous !== undefined
        && previous.memoriesDigest !== undefined
        && memories !== undefined
        && previous.memoriesDigest !== memories.digest;
    // 外部写入者信号：当外部编辑（或领域
    // `project_state.project_memory_epoch`，此时外部编辑（或领域
    // /身份变化）使运行中会话的快照失效。m[0]
    // 池和变更游标都是基于旧纪元构建的，所以这
    // 是一次强制重建 —— 复用旧游标会渲染出错位的增量。
    const epochChanged = previous !== undefined
        && previous.projectEpochFingerprint !== undefined
        && updates?.projectEpochFingerprint !== undefined
        && previous.projectEpochFingerprint !== updates.projectEpochFingerprint;
    // 一次性升级折叠：在游标列存在之前写入的基线
    // 无法为其增量排序，因此第一个确实有待处理变更记录的轮次
    // 会将它们折入 m[0] 并写入游标，而不是从
    // 零开始读取并渲染增量。
    const cursorUpgrade = previous !== undefined
        && previous.maxMemoryMutationId === undefined
        && updates !== undefined
        && updates.updates.length > 0;
    // WP8：profile 的折叠触发器。位于冻结水位之上的一条记录属于
    // 新增，随 m[1] 传递而不触碰前缀。位于水位处或其下的记录
    // 被改写或删除会改变摘要 —— 而这里不同于 Magic
    // Context（它的版本升级刻意从不折叠 m[0]），这个陈旧块
    // 会被重建：一条已被撤回却仍被智能体不断读取的 profile
    // 比一次缓存失效更糟。清空式折叠记录的 `''` 哨兵值
    // 可避免已关闭的 profile 在之后每轮都重建。
    const profileChanged = previous !== undefined && (profile === undefined
        ? previous.profileM0Digest !== undefined && previous.profileM0Digest !== ''
        : previous.profileM0Digest === undefined
            ? true
            : previous.profileM0Digest !== profile.digest);
    const hard = previous === undefined || routeChanged || memoriesChanged || epochChanged || cursorUpgrade || profileChanged;
    // 强制折叠的冻结目标。回退到先前的值可避免
    // 没有变更通道的轮次（桥不可用）将其回卷。
    const frozenCursor = updates?.cursor ?? previous?.maxMemoryMutationId;
    const frozenEpochFingerprint = updates?.projectEpochFingerprint ?? previous?.projectEpochFingerprint;
    const state = hard
        ? {
            sessionId: input.sessionId,
            epoch: (previous?.epoch ?? 0) + 1,
            ...previous?.nodeSeq === undefined ? {} : { nodeSeq: previous.nodeSeq },
            ...input.route === undefined ? {} : { provider: input.route.provider, model: input.route.model },
            frozenAt: now,
            ...memories === undefined ? {} : { memoriesDigest: memories.digest },
            // 水位仅在强制重建时移动：自上次折叠以来
            // 写入的一切在此成为冻结的 m[0] 池的一部分。
            ...memories?.maxMemoryId === undefined ? {} : { maxMemoryId: memories.maxMemoryId },
            // WP8：profile 冻结。记录的摘要是折叠摘要（
            // 每条活动记录），因为此次折叠渲染整个 profile，而下一
            // 轮的池恰好就是该集合 —— 在此记录池摘要会
            // 换来第二次无用的重建。
            profileM0Digest: profile?.foldDigest ?? '',
            ...profile === undefined
                ? previous?.profileWatermark === undefined ? {} : { profileWatermark: previous.profileWatermark }
                : { profileWatermark: profile.currentMaxId },
            // 变更游标同样适用该规则（§7.5 步骤 4）：折叠 m[0] 会把
            // 待处理的更新固化进去，因此 `<memory-updates>` 块会消失。
            ...frozenCursor === undefined ? {} : { maxMemoryMutationId: frozenCursor },
            ...frozenEpochFingerprint === undefined ? {} : { projectEpochFingerprint: frozenEpochFingerprint },
            updatedAt: now,
        }
        : { ...previous, updatedAt: now };
    const sets = hard
        ? { baseline: compartments, delta: [] }
        : splitBaselineSets(compartments, previous);
    // A1（MC inject-compartments.ts:2822-2869）：先收集强制弹出的 id，
    // 从符合条件的记录渲染它们的行，并将两者交给 renderBaseline。
    const forcedRender = renderMemoryUpdates(hard ? [] : updates?.updates ?? [], {
        ...memories?.newMemoryIds === undefined ? {} : { renderedIds: new Set(memories.newMemoryIds) },
        ...memories?.baselineIds === undefined ? {} : { baselineIds: new Set(memories.baselineIds) },
        ...memories?.eligibleIds === undefined ? {} : { eligibleIds: new Set(memories.eligibleIds) },
    });
    const forcedRowsById = new Set((memories?.eligibleRows ?? []).map(row => row.id));
    const forcedMemoryLines = forcedRender.forcedMemoryIds
        .filter(id => forcedRowsById.has(id))
        .map(id => renderMemoryLine((memories?.eligibleRows ?? []).find(row => row.id === id)));
    // WP8：强制折叠会吞掉 profile 增量（整个 profile 成为
    // m[0]）；软轮次将池渲染在 m[0]，将新条目渲染在 m[1]。
    const profilePoolLines = hard
        ? [...(profile?.lines ?? []), ...(profile?.newLines ?? [])]
        : profile?.lines ?? [];
    const profileDeltaLines = hard ? [] : profile?.newLines ?? [];
    const block = renderBaseline({
        now,
        baseline: sets.baseline,
        delta: sets.delta,
        memories: memories?.lines ?? [],
        ...profilePoolLines.length === 0 ? {} : { profileLines: profilePoolLines },
        ...profileDeltaLines.length === 0 ? {} : { newProfileLines: profileDeltaLines },
        ...memories?.newLines === undefined ? {} : { newMemories: memories.newLines },
        ...memories?.newMemoryIds === undefined ? {} : { newMemoryIds: memories.newMemoryIds },
        ...memories?.baselineIds === undefined ? {} : { baselineIds: memories.baselineIds },
        ...memories?.eligibleIds === undefined ? {} : { eligibleIds: memories.eligibleIds },
        ...(forcedMemoryLines.length > 0 ? { forcedMemoryLines } : {}),
        // 强制折叠会吞掉增量：这些变更属于重建后的 m[0]。
        // 否则，待处理（游标之后）的变更会渲染在 m[1]。
        ...hard || updates === undefined ? {} : { memoryUpdates: updates.updates },
        budgetTokens: input.policy.baselineTokens,
    });
    if (block.length === 0)
        return { updated: false, ok: false };
    // 基线挂在第一个普通 user 节点上 —— 绝不在压缩
    // 检查点（宿主或引擎）上。将其附着到检查点会让该
    // 检查点自身的文本永远留在 m[0] 内：之后每次刷新
    // 都会重新发出那段异源摘要并改写节点，GUI 便丢失了
    // 它通过 `source.kind === 'compact-checkpoint'` + compactionId 关联的卡片。
    const target = nodes.find(node => node.role === 'user' && node.sourceKind !== 'compact-checkpoint');
    if (target === undefined)
        return { updated: false, ok: false };
    if (baselineBlockOf(target.text) === block) {
        // 逐字节相同：无持久化变更，也无代价高昂的缓存失效（MC 的延迟轮次）。
        if (state.nodeSeq !== target.seq || state.updatedAt !== previous?.updatedAt) {
            input.stores.saveBaselineState({
                ...state,
                nodeSeq: target.seq,
                ...input.route === undefined ? {} : { provider: input.route.provider, model: input.route.model },
                ...memories === undefined ? {} : { memoriesDigest: memories.digest },
            });
        }
        return { updated: false, ok: true };
    }
    const landedSeq = replaceSurfaceRange(input.session, target.seq, target.seq, composeBaselineContent(target, block), [target.seq], syntheticNodeId('mc-baseline'), magicContextSource(`Magic Context · baseline ${hard ? 'HARD rebuild' : 'soft refresh'} `
        + `(m[0] ${String(sets.baseline.length)} · m[1] ${String(sets.delta.length)} · ${String(memories?.lines.length ?? 0)} memories)`));
    input.stores.saveBaselineState({
        ...state,
        nodeSeq: landedSeq,
        ...input.route === undefined ? {} : { provider: input.route.provider, model: input.route.model },
        ...memories === undefined ? {} : { memoriesDigest: memories.digest },
    });
    input.journal?.info('baseline', `baseline ${hard ? 'HARD rebuild' : 'soft refresh'} (epoch ${String(state.epoch)})`, {
        mode: hard ? 'hard' : 'soft',
        epoch: state.epoch,
        nodeSeq: landedSeq,
        compartments: { baseline: sets.baseline.length, delta: sets.delta.length },
        memories: { rows: memories?.lines.length ?? 0, digest: memories?.digest.slice(0, 12) },
        profile: {
            rows: profile?.lines.length ?? 0,
            newRows: hard ? 0 : profile?.newLines.length ?? 0,
            digest: profile?.digest.slice(0, 12),
            watermark: state.profileWatermark,
        },
        memoryUpdates: {
            pending: updates?.updates.length ?? 0,
            rendered: hard ? 0 : updates?.updates.length ?? 0,
            cursor: state.maxMemoryMutationId,
            epochFingerprint: state.projectEpochFingerprint,
        },
        bytes: block.length,
        estTokens: estimateTokens(block),
        ...memoriesChanged ? { reason: 'memory-digest-changed' } : {},
        ...profileChanged ? { reason: 'profile-digest-changed' } : {},
        ...routeChanged ? { reason: 'route-changed' } : {},
        ...epochChanged ? { reason: 'project-memory-epoch-changed' } : {},
        ...cursorUpgrade ? { reason: 'mutation-cursor-upgrade' } : {},
        ...previous === undefined ? { reason: 'first-baseline' } : {},
    }, input.sessionId);
    return { updated: true, ok: true };
}
/** 每轮线路修复的上限，避免病态表层独占缓存失效。 */
const WIRE_REPAIR_CAP = 16;
/**
 * 铁律修复：清扫 tool_use 已离开线路的
 * 实时 `tool/result` 节点。其中一个就会让每个严格提供方的请求返回 400 —— 这是唯一能让整个对话
 * 崩溃的适配器故障模式 —— 所以无论本轮还执行什么，它们都会
 * 被替换成一条很小的 user 备注。原始
 * 内容仍可在事件日志中恢复（替换会引用
 * 它）；只有线路副本被移除。
 * @returns 本轮清扫的结果数量。
 */
export function repairWirePairing(input) {
    const stranded = wireStrandedResults(input.session);
    if (stranded.length === 0)
        return 0;
    const sweep = stranded.slice(0, WIRE_REPAIR_CAP);
    for (const defect of sweep) {
        replaceSurfaceRange(input.session, defect.seq, defect.seq, [{ type: 'text', text: '[magic-context] removed a tool result whose call left the wire' }], [defect.seq], syntheticNodeId(`mc-wire-repair-${String(defect.seq)}`), magicContextSource(`Magic Context · wire repair · removed stranded tool result ${String(defect.seq)}`));
    }
    input.journal?.warn('wire-repair', `swept ${String(sweep.length)} stranded tool result(s) off the wire`, {
        swept: sweep.length,
        seqs: sweep.map(defect => defect.seq),
        callIds: sweep.map(defect => defect.callId),
        remaining: stranded.length - sweep.length,
    }, input.sessionId);
    return sweep.length;
}
/**
 * 运行管理轮次。每一步都独立防护：某一步失败
 * 不得卡住该回合（MC 每回合故障开放），下一轮
 * 会基于持久状态重新决策。
 */
export function runManagementPass(input) {
    const landedDrops = [];
    let wireRepaired = 0;
    const tokensBefore = surfaceTokens(input.session);
    let result = {
        landedDrops,
        published: [],
        forceDropped: 0,
        wireRepaired: 0,
        baselineUpdated: false,
        baselineOk: false,
        historianStarted: false,
        tokensBefore,
        tokensAfter: tokensBefore,
        factsPromoted: 0,
        factsSeenAgain: 0,
    };
    // 1. 排队的 ctx_reduce 标记。
    let forceToolNodes = [];
    try {
        // 落地前快照：强制带过去会从
        // 落地前的表层回收（并且绝不能开始丢弃它
        // 刚刚创建的占位符）。此轮之前冲刷已经落地，所以对于该路径
        // 快照天然是冲刷后的状态。
        forceToolNodes = enumerateSurfaceToolResults(input.session, callId => input.stores.getTag(input.sessionId, { kind: 'tool-result', callId }));
        const landing = landPendingDrops({
            session: input.session,
            sessionId: input.sessionId,
            stores: input.stores,
            tags: input.stores.listPendingDrops(input.sessionId),
            journal: input.journal,
            // 在持久写入之前记录每次替换。如果后续某个 tag
            // 抛出异常，轮次结果和错误日志仍能指出表层
            // 已经失去了什么。
            onReplaced: tag => {
                landedDrops.push(tag);
            },
        });
        // 按本轮触碰的 tag 过滤强制带快照；它们的旧
        // seq 已被占位符替换遮蔽，绝不能交给
        // reclaimForEmergency。
        const touched = new Set([...landing.landed, ...landing.already]);
        forceToolNodes = forceToolNodes.filter(node => node.tagNumber === undefined || !touched.has(node.tagNumber));
        // 1.5 线路配对修复（铁律）：在其它任何步骤读取表层之前
        // 将搁浅结果从线上清扫掉。
        wireRepaired = repairWirePairing(input);
        // 3. 强制带回收（在发布之前执行，这样即使某个压缩段区间
        //    因丢弃而失去内容，仍会替换相同的节点）。
        let forceDropped = 0;
        if (input.skipForce !== true
            && input.pressureStale === true
            && input.pressure !== undefined
            && input.pressure >= input.policy.forceThreshold) {
            // 该读数显示“超过强制带”，但它记录于表层发生
            // 变化之前：再次回收会基于一个已不存在的提示词执行丢弃
            // （上游 MC v0.49.49 对 issue 828 的对应处理）。回收是
            // 不可逆的，所以它会等待描述当前线路的读数。
            input.journal?.info('emergency-reclaim', `force band: skipped — the ${input.pressure.toFixed(1)}% reading predates a surface change; no reclaim against a stale measurement`, {
                dropped: 0,
                reason: 'stale-reading',
                tier: 'skipped-stale-reading',
                pressure: input.pressure,
            }, input.sessionId);
        }
        else if (input.skipForce !== true
            && input.pressure !== undefined
            && input.pressure >= input.policy.forceThreshold) {
            const generationBefore = input.session.surface.replaceGeneration;
            // #731：传入整个表层的估算值，让丢弃通道可以拒绝一次
            // 即便工具结果为零也无法装进该请求的回收。
            // 节点快照是步骤 1 的落地前快照，保留了
            // 历史上的强制带集合。
            const reclaim = reclaimForEmergency(input.session, forceToolNodes, input.policy, input.contextWindow, surfaceTokens(input.session));
            forceDropped = reclaim.dropped.length;
            if (forceDropped > 0) {
                input.journal?.warn('emergency-reclaim', `force band: dropped ${String(forceDropped)} tool output(s) beyond the protected window`, {
                    dropped: forceDropped,
                    protected: reclaim.protectedCount,
                    reason: 'force-threshold',
                    pressure: input.pressure,
                    generationBefore,
                    generationAfter: input.session.surface.replaceGeneration,
                }, input.sessionId);
            }
            else if (reclaim.skipped === 'cannot-fit') {
                input.journal?.warn('emergency-reclaim', `force band: reclaim skipped — dropping every reclaimable output still leaves ~${String(reclaim.residualTokens)} tokens against a ${String(input.contextWindow)}-token window (#731)`, {
                    dropped: 0,
                    protected: reclaim.protectedCount,
                    reason: 'force-threshold',
                    pressure: input.pressure,
                    skipped: reclaim.skipped,
                    residualTokens: reclaim.residualTokens,
                    contextWindow: input.contextWindow,
                    generationBefore,
                    generationAfter: input.session.surface.replaceGeneration,
                }, input.sessionId);
            }
        }
        // 2 + 4：发布压缩段，然后基于结果刷新基线。
        const nodes = enumerateSurfaceNodes(input.session);
        const { ids: published, factsPromoted, factsSeenAgain } = publishCompartments(input);
        // 在基线步骤之前先把 ID 放进结果：如果刷新抛出异常，
        // 调用方仍必须知道哪些压缩段已经落地。
        result = { ...result, published };
        const afterPublish = published.length === 0 ? nodes : enumerateSurfaceNodes(input.session);
        const baseline = refreshBaseline(input, afterPublish);
        const baselineUpdated = baseline.updated;
        // 5. 带外触发史官；它只写入一条存储记录。
        let historianStarted = false;
        if (input.historian !== undefined) {
            const deps = {
                stores: input.stores,
                policy: input.policy,
                llm: input.historian.llm,
                logger: input.logger,
                ...input.journal === undefined ? {} : { journal: input.journal },
                ...input.historian.route === undefined ? {} : { route: input.historian.route },
                ...input.historian.now === undefined ? {} : { now: input.historian.now },
                ...input.profileCollect === undefined ? {} : { profileCollect: input.profileCollect },
            };
            void runHistorian(deps, {
                sessionId: input.sessionId,
                session: input.session,
                nodes: enumerateSurfaceNodes(input.session),
                ...input.stores.baselineState(input.sessionId)?.nodeSeq === undefined
                    ? {}
                    : { baselineNodeSeq: input.stores.baselineState(input.sessionId)?.nodeSeq },
                ...input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow },
                ...input.route === undefined ? {} : { route: input.route },
            }).catch((error) => {
                const why = errText(error);
                input.logger.warn(`magic-context historian failed (continuing): ${why}`);
                // runHistorian 会自行记录其终态事件；这一行只在
                // promise 本身拒绝时触发 —— 是守卫管线中的缺陷。宁可
                // 留一条无阶段的错误记录，也不要静默失败。
                input.journal?.error('error', `historian promise rejected: ${why}`, {
                    scope: 'historian-unhandled',
                    detail: why,
                    errorName: error instanceof Error ? error.name : typeof error,
                }, input.sessionId);
            });
            historianStarted = true;
        }
        input.logger.info(`magic-context: execute pass (${input.pass.reason}) pressure=${input.pressure?.toFixed(1) ?? '?'}% `
            + `landed=[${landedDrops.map(tag => `§${String(tag)}§`).join(', ')}] `
            + `published=[${published.map(id => `§C${String(id)}§`).join(', ')}] `
            + `forceDropped=${String(forceDropped)} baseline=${baselineUpdated ? 'refreshed' : 'unchanged'} `
            + `tokens ${String(tokensBefore)}→${String(surfaceTokens(input.session))}`);
        return {
            ...result,
            published,
            forceDropped,
            wireRepaired,
            baselineUpdated,
            baselineOk: baseline.ok,
            historianStarted,
            tokensAfter: surfaceTokens(input.session),
            factsPromoted,
            factsSeenAgain,
        };
    }
    catch (error) {
        // 失败的管理轮次绝不能卡住回合：记录日志并继续
        // 处理带 tag 的消息（MC 每回合故障开放）。journal 记录是
        // 让故障可诊断的关键 —— 只有 logger 行，才使一连串
        // 静默失败可能悄无声息地存活（测试设计审计 P1-3）。
        const why = errText(error);
        input.logger.warn(`magic-context: management pass failed (continuing): ${why}`);
        input.journal?.error('error', `management pass failed: ${why}`, {
            scope: 'management-pass',
            detail: why,
            errorName: error instanceof Error ? error.name : typeof error,
            pressure: input.pressure,
            trigger: input.pass.reason,
        }, input.sessionId);
        return result;
    }
}
