import { randomUUID } from 'node:crypto';
import { compactedPlaceholder, estimateTokens } from "../core/compartments.js";
import { errText } from "../core/types.js";
import { callHistorian } from "./historian.js";
import { runManagementPass } from "./management-pass.js";
import { compactCheckpointSource, enumerateSurfaceNodes, replaceSurfaceRange, syntheticNodeId, } from "./seams.js";
function digestText(draft) {
    const lines = [draft.tiers.p1];
    if (draft.facts.length > 0) {
        lines.push(`facts: ${draft.facts.map(fact => fact.category.length === 0 ? fact.content : `[${fact.category}] ${fact.content}`).join(' | ')}`);
    }
    if (draft.events.length > 0)
        lines.push(`events: ${draft.events.join(' | ')}`);
    return lines.join('\n');
}
/** 将显式 surface 范围（首/尾节点 seq，任意顺序）映射到节点。 */
function regionNodes(nodes, start, end) {
    const first = nodes.findIndex(node => node.seq === start);
    const last = nodes.findIndex(node => node.seq === end);
    if (first === -1 || last === -1)
        return [];
    const [from, to] = first <= last ? [first, last] : [last, first];
    return nodes.slice(from, to + 1);
}
/**
 * 创建并挂载适配器的 CompactionEngine。等待返回的
 * promise 会在服务提供后结算（或当另一个引擎已拥有 `ctx.compaction` 时拒绝）。
 * 返回句柄的 `dispose()` 会卸载引擎，好让调用方跟随运行时开关关闭。
 */
export async function registerMagicCompactionEngine(ctx, deps) {
    const base = deps.base;
    /** 使用点的实时策略（快照回退：见 deps）。 */
    const policyNow = () => deps.activePolicy?.() ?? deps.policy;
    /** 使用点的实时生成路由（快照回退：见 deps）。 */
    const routeNow = () => {
        const route = deps.activeRoute?.() ?? deps.route;
        if (route === undefined)
            return undefined;
        const effort = deps.activeEffort?.()?.trim();
        if (effort === undefined || effort === '' || route.reasoningEffort !== undefined)
            return route;
        return { ...route, reasoningEffort: effort };
    };
    const sessionOf = (agent) => {
        const session = agent.session;
        if (session === undefined)
            throw new Error('compaction agent carries no session');
        return session;
    };
    /** 手动检查点：总结范围，然后写入协议。 */
    const writeCheckpoint = async (input) => {
        if (deps.llm === undefined)
            throw new Error('no LLM seam available for a manual compaction');
        const sessionId = input.session.id;
        const generationRoute = routeNow();
        const systemSeq = enumerateSurfaceNodes(input.session).find(node => node.role === 'system')?.seq;
        const draft = await callHistorian({
            policy: policyNow(),
            llm: deps.llm,
            logger: deps.logger,
            ...deps.journal === undefined ? {} : { journal: deps.journal },
            ...generationRoute === undefined ? {} : { route: generationRoute },
        }, {
            sessionId,
            session: input.session,
            nodes: input.nodes,
            trigger: 'manual',
            ...generationRoute === undefined ? {} : { route: generationRoute },
            ...input.signal === undefined ? {} : { signal: input.signal },
            ...systemSeq === undefined ? {} : { systemSeq },
        });
        const compactionId = `mc-${randomUUID()}`;
        const summary = [{
                type: 'text',
                text: `${compactedPlaceholder(0).replace('§C0§', '§checkpoint§')}\n${digestText(draft)}`,
            }];
        const shadowedSeqs = input.nodes.map(node => node.seq);
        const first = input.nodes[0];
        const last = input.nodes[input.nodes.length - 1];
        const shadowedTokenCount = input.nodes.reduce((total, node) => total + estimateTokens(node.text), 0);
        // `Session.append` 只对 *surface* 事件
        // 类型接受 options 参数；`compaction/*` 不在其中，所以这些追加只传两个参数。
        const startEvent = input.session.append('compaction/start', {
            compactionId,
            ...input.sourceCommandId === undefined ? {} : { sourceCommandId: input.sourceCommandId },
            turn: null,
        });
        const summaryEvent = input.session.append('compaction/summary', {
            compactionId,
            ...input.sourceCommandId === undefined ? {} : { sourceCommandId: input.sourceCommandId },
            summary,
            shadowedRange: { start: first.seq, end: last.seq },
            shadowedSeqs,
            shadowedTokenCount,
            provider: generationRoute?.provider ?? 'unknown',
            model: generationRoute?.model ?? 'unknown',
            maxTokens: policyNow().historianMaxTokens,
            rawOutput: summary,
            llmStreamCall: true,
        });
        // 替换会在其计量事件之后同步追加——
        // 会话文档中记录的共享影子价格协议。
        replaceSurfaceRange(input.session, first.seq, last.seq, summary, shadowedSeqs, syntheticNodeId('mc-checkpoint'), compactCheckpointSource(compactionId, input.sourceCommandId));
        const endEvent = input.session.append('compaction/end', {
            compactionId,
            ...input.sourceCommandId === undefined ? {} : { sourceCommandId: input.sourceCommandId },
            turn: null,
        });
        deps.logger.info(`magic-context compaction: checkpoint over ${String(input.nodes.length)} nodes `
            + `(~${String(shadowedTokenCount)} tokens, importance ${String(draft.importance)})`);
        deps.journal?.info('engine', `manual checkpoint over ${String(input.nodes.length)} nodes (~${String(shadowedTokenCount)} tokens)`, {
            action: 'checkpoint',
            compactionId,
            sourceCommandId: input.sourceCommandId,
            nodes: input.nodes.length,
            shadowedTokenCount,
            importance: draft.importance,
            startSeq: startEvent.seq,
            endSeq: endEvent.seq,
        }, sessionId);
        return {
            compactionId,
            ...input.sourceCommandId === undefined ? {} : { sourceCommandId: input.sourceCommandId },
            startSeq: startEvent.seq,
            summarySeq: summaryEvent.seq,
            endSeq: endEvent.seq,
            summary,
            shadowedRange: { start: first.seq, end: last.seq },
            shadowedSeqs,
            shadowedTokenCount,
        };
    };
    const EngineClass = class MagicContextCompactionEngine extends base {
        static inject = [];
        constructor(engineCtx, config) {
            super(engineCtx, config);
        }
        /** 过期引擎（重新挂载的组合）必须空操作，绝不触碰已关闭的存储。 */
        usable() {
            return deps.stores.closed !== true && deps.isDisposed?.() !== true;
        }
        /** 压力路径：回收，绝不是检查点（local-context-cost 的承诺）。 */
        async compactIfNeeded(agent) {
            if (!this.usable())
                return null;
            const session = sessionOf(agent);
            const sessionId = session.id;
            try {
                const generationRoute = routeNow();
                runManagementPass({
                    session,
                    sessionId,
                    stores: deps.stores,
                    policy: policyNow(),
                    logger: deps.logger,
                    pass: { kind: 'execute', reason: 'execute-threshold' },
                    pressure: undefined,
                    ...deps.llm === undefined ? {} : {
                        historian: {
                            llm: deps.llm,
                            ...generationRoute === undefined ? {} : { route: generationRoute },
                        },
                    },
                });
            }
            catch (error) {
                // 失败的处理绝不能逃逸到宿主的 step：发出警告、记录，
                // 并让会话继续（下一个阈值仍会重试）。
                const detail = errText(error);
                deps.logger.warn(`magic-context compaction: management pass failed (${detail}); session continues`);
                deps.journal?.warn('engine', `management pass failed: ${detail}`, {
                    action: 'pass-failed',
                    sessionId,
                }, sessionId);
            }
            return null;
        }
        /** `/compact`：用户要求了，因此写入真正的检查点。 */
        async compactNow(agent, signal, sourceCommandId) {
            if (!this.usable())
                return null;
            const session = sessionOf(agent);
            const nodes = enumerateSurfaceNodes(session);
            const range = selectManualRange(nodes, deps.stores, session.id, policyNow());
            if (range.length === 0)
                return null;
            return writeCheckpoint({
                session,
                nodes: range,
                ...sourceCommandId === undefined ? {} : { sourceCommandId },
                signal,
            });
        }
        async compactRegion(start, end, agent, signal) {
            if (!this.usable())
                throw new Error('compaction engine is shutting down');
            const session = sessionOf(agent);
            const nodes = regionNodes(enumerateSurfaceNodes(session), start, end);
            if (nodes.length === 0)
                throw new Error('compaction region contains no current surface nodes');
            return writeCheckpoint({
                session,
                nodes,
                ...signal === undefined ? {} : { signal },
            });
        }
    };
    return await ctx.plugin(EngineClass, {});
}
/** 手动范围：相同的资格规则，但没有 token 门槛。 */
function selectManualRange(nodes, stores, sessionId, policy) {
    const covered = stores.coveredSeqs(sessionId);
    const baselineNodeSeq = stores.baselineState(sessionId)?.nodeSeq;
    const skippable = (node) => node.role === 'system'
        || node.seq === baselineNodeSeq
        || covered.has(node.seq)
        || node.isPlaceholder
        || /^\[(?:dropped|compacted|checkpoint) §/.test(node.text.trim().slice(0, 24))
        || !node.hasText;
    let start = 0;
    while (start < nodes.length && skippable(nodes[start]))
        start += 1;
    if (start >= nodes.length)
        return [];
    let cut = Math.max(start, nodes.length - Math.max(0, policy.historianProtectedNodes));
    while (cut > start && nodes[cut]?.role === 'tool')
        cut -= 1;
    const slice = nodes.slice(start, cut);
    return slice.length >= Math.max(2, policy.historianMinNodes) ? slice : [];
}
