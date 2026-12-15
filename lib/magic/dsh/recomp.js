import { callHistorian, historianTriggerBudget } from "./historian.js";
import { nodesForSeqs, requestContextOf } from "./seams.js";
export const RECOMP_USAGE = 'Usage: /ctx-recomp [all | last:<n> | <startSeq>-<endSeq>]';
/**
 * 解析命令输入：空或 `all`、`last:<n>`，或基于
 * surface seqs 的 `<start>-<end>`。
 * @param raw - 本次调用的原始输入。
 * @returns 选择结果，或输入无法理解时的 usage 行。
 */
export function parseRecompSelection(raw) {
    const text = (raw ?? '').trim();
    if (text.length === 0 || text === 'all')
        return { kind: 'all' };
    const last = /^last:(\d+)$/.exec(text);
    if (last !== null) {
        const count = Number(last[1]);
        return count > 0 ? { kind: 'last', count } : RECOMP_USAGE;
    }
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(text);
    if (range !== null) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        return start <= end ? { kind: 'range', start, end } : RECOMP_USAGE;
    }
    return RECOMP_USAGE;
}
/**
 * 与 `[start, end]` 相交的完整 compartments。compartment 永不被拆分——
 * 其摘要恰好覆盖自身跨度——因此落在其
 * 中间的请求会取整个 compartment（上游的 `snapRangeToCompartments`）。
 * @param compartments - 候选 compartments。
 * @param start - 请求范围的首个 surface seq。
 * @param end - 请求范围的末个 surface seq。
 * @returns 待重新摘要的 compartments，按存储顺序。
 */
export function snapRangeToCompartments(compartments, start, end) {
    return compartments.filter(compartment => compartment.coveredStartSeq <= end && compartment.coveredEndSeq >= start);
}
/**
 * 针对会话的 LANDED compartments 解析选择：只有已落地的
 * 摘要才有模型当前正在读取的文本。
 * @param stores - 适配器 stores。
 * @param sessionId - 要检查的会话。
 * @param selection - 解析后的命令输入。
 * @returns 待重新摘要的 compartments，最旧的在前。
 */
export function selectRecompTargets(stores, sessionId, selection) {
    const landed = stores
        .listCompartments(sessionId)
        .filter(compartment => compartment.landedEventSeq !== undefined);
    if (selection.kind === 'all')
        return landed;
    if (selection.kind === 'last')
        return landed.slice(-selection.count);
    return snapRangeToCompartments(landed, selection.start, selection.end);
}
/**
 * 重新摘要每个目标的原始跨度，并替换其存储的摘要。
 *
 * 一个目标的失败绝不中止其他目标：这是修复工具，因此部分
 * 进展正是关键，且每个结果都按 compartment 记入 journal。
 * @param deps - stores、policy、logger，以及 historian 的 LLM/路由接缝。
 * @param input - 会话、其上下文窗口，以及选定的目标。
 * @returns 哪些 compartments 被重新摘要、跳过或失败。
 */
export async function recompactCompartments(deps, input) {
    // `llm` 在 deps 上是可选的（该命令注册时可不带它，
    // 仅用于报告 recompaction 已关闭），但下方每条路径都会调用
    // historian，因此这里它是必需的。捕获到局部变量，因为收窄
    // 属性不会跨越中间的调用存活。
    const llm = deps.llm;
    if (llm === undefined)
        throw new Error('recompaction requires an LLM seam');
    // 每次调用只解析一次 policy（getter 会重新读取实时
    // 易失引用；快照按原样使用）。
    const policy = typeof deps.policy === 'function' ? deps.policy() : deps.policy;
    // generation 路由同样：每次调用读取一次，因此设置表单的
    // 编辑会到达下一个 /ctx-recomp，而无需等待 remount。
    const route = deps.activeRoute?.() ?? deps.route;
    const effort = deps.activeEffort?.()?.trim();
    const generationRoute = route === undefined || effort === undefined || effort === '' || route.reasoningEffort !== undefined
        ? route
        : { ...route, reasoningEffort: effort };
    const historianDeps = {
        ...deps,
        policy,
        llm,
        ...generationRoute === undefined ? {} : { route: generationRoute },
    };
    const recompacted = [];
    const skipped = [];
    const failed = [];
    // 与自动路径相同的 5%-of-window 预算（5k..50k），因此
    // 超大跨度会用合并调用分块摘要，而非截断。
    const chunkTokens = historianTriggerBudget(input.contextWindow, policy.historianAssumedWindow, policy.historianMinBudgetTokens);
    for (const target of input.targets) {
        // compartment 将其覆盖的 seqs 存为普通数字（它们往返
        // 经过 SQLite）；接缝用带品牌的
        // `SessionSeq` 定位 surface 位置，因此此处边界转换是显式的。
        const nodes = nodesForSeqs(input.session, target.coveredSeqs.map(seq => seq));
        if (nodes.length < 2) {
            skipped.push({
                compartmentId: target.compartmentId,
                reason: 'the covered events are no longer resolvable in the session log',
            });
            continue;
        }
        const tokens = nodes.reduce((total, node) => total + Math.max(1, Math.ceil(node.text.length / 4)), 0);
        try {
            const draft = await callHistorian(historianDeps, {
                sessionId: input.sessionId,
                session: input.session,
                nodes,
                trigger: 'manual',
                chunkTokens,
                ...input.signal === undefined ? {} : { signal: input.signal },
            });
            deps.stores.replaceCompartmentDraft(input.sessionId, target.compartmentId, draft);
            recompacted.push(target.compartmentId);
            deps.journal?.info('compartment-recomp', `compartment §C${String(target.compartmentId)}§ re-digested ${String(nodes.length)} node(s) on request`, {
                compartmentId: target.compartmentId,
                nodes: nodes.length,
                tokens,
                importanceBefore: target.importance,
                importanceAfter: draft.importance,
                p1Changed: draft.tiers.p1 !== target.tiers.p1,
                trigger: 'manual',
            }, input.sessionId);
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failed.push({ compartmentId: target.compartmentId, reason });
            deps.journal?.error('compartment-recomp', `recomp failed for compartment §C${String(target.compartmentId)}§: ${reason}`, { compartmentId: target.compartmentId, reason, trigger: 'manual' }, input.sessionId);
        }
    }
    return { recompacted, skipped, failed };
}
/**
 * 在 `/ctx-status` 旁边注册 `/ctx-recomp`。
 * @param ctx - 适配器的上下文，携带 `commands` 服务。
 * @param deps - stores、policy、logger 以及 historian 的接缝。
 */
export function registerCtxRecompCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-recomp unavailable');
        return;
    }
    commands.register({
        name: 'ctx-recomp',
        description: 'Magic Context: re-digest already-compacted history that turned out wrong.',
        input: { hint: 'all | last:<n> | <startSeq>-<endSeq>' },
        handler: async (invocation) => {
            const enabled = typeof deps.enabled === 'function' ? deps.enabled() : deps.enabled;
            if (deps.llm === undefined || enabled === false) {
                return {
                    kind: 'error',
                    text: 'Magic Context: the historian is not available for this adapter, so there is nothing to re-digest.',
                };
            }
            const parsed = parseRecompSelection(invocation.rawInput);
            if (typeof parsed === 'string')
                return { kind: 'error', text: parsed };
            const sessionId = invocation.agent.session.id;
            const targets = selectRecompTargets(deps.stores, sessionId, parsed);
            if (targets.length === 0) {
                return {
                    kind: 'success',
                    text: 'Magic Context: nothing to recompact — no landed compartment matches that selection.',
                };
            }
            const { contextWindow } = requestContextOf(invocation.agent.session);
            const outcome = await recompactCompartments(deps, {
                sessionId,
                session: invocation.agent.session,
                ...contextWindow === undefined ? {} : { contextWindow },
                ...invocation.signal === undefined ? {} : { signal: invocation.signal },
                targets,
            });
            const lines = [
                `Magic Context: re-digested ${String(outcome.recompacted.length)} of ${String(targets.length)} compartment(s).`,
                ...outcome.recompacted.map(id => `- §C${String(id)}§ updated`),
                ...outcome.skipped.map(row => `- §C${String(row.compartmentId)}§ skipped: ${row.reason}`),
                ...outcome.failed.map(row => `- §C${String(row.compartmentId)}§ failed: ${row.reason}`),
                'The next pre-step pass re-renders the baseline from the new digests (a HARD rebuild may follow).',
            ];
            return outcome.failed.length === 0
                ? { kind: 'success', text: lines.join('\n') }
                : { kind: 'error', text: lines.join('\n') };
        },
    });
}
