import { errText } from "../core/types.js";
import { historianSpanBounds, isHistorianSkippableNode, } from "./historian.js";
import { enumerateSurfaceNodes } from "./seams.js";
export const WRAPUP_DEFAULT_KEEP = 20;
export const WRAPUP_MAX_KEEP = 1000;
export const WRAPUP_MAX_ATTEMPTS = 3;
export function wrapupMarkerKey(sessionId) {
    return `wrapup_request:${sessionId}`;
}
function validKeep(value) {
    return typeof value === 'number'
        && Number.isSafeInteger(value)
        && value >= 1
        && value <= WRAPUP_MAX_KEEP;
}
function validCompartmentIds(value) {
    return Array.isArray(value)
        && value.every(id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
}
/**
 * 读取标记。闭合模式之外的任何内容都视为缺失：
 * `keep` 必须在范围内，`requestedAt` 必须是有限数，
 * 因为采用它来区分预先存在的隔间。
 */
export function readWrapupMarker(stores, sessionId) {
    const raw = stores.getMeta(wrapupMarkerKey(sessionId));
    if (raw === undefined || raw === '')
        return undefined;
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            stores.setMeta(wrapupMarkerKey(sessionId), '');
            return undefined;
        }
        const row = parsed;
        if (!validKeep(row.keep)
            || typeof row.requestedAt !== 'number'
            || !Number.isFinite(row.requestedAt)
            || typeof row.attempts !== 'number'
            || !Number.isSafeInteger(row.attempts)
            || row.attempts < 0
            || !validCompartmentIds(row.compartmentIds)
            || (row.retainedEligible !== undefined
                && (typeof row.retainedEligible !== 'number'
                    || !Number.isSafeInteger(row.retainedEligible)
                    || row.retainedEligible < 0))
            || (row.compactedEntries !== undefined
                && (typeof row.compactedEntries !== 'number'
                    || !Number.isSafeInteger(row.compactedEntries)
                    || row.compactedEntries < 0))) {
            stores.setMeta(wrapupMarkerKey(sessionId), '');
            return undefined;
        }
        return {
            keep: row.keep,
            requestedAt: row.requestedAt,
            attempts: row.attempts,
            compartmentIds: row.compartmentIds,
            ...row.retainedEligible === undefined ? {} : { retainedEligible: row.retainedEligible },
            ...row.compactedEntries === undefined ? {} : { compactedEntries: row.compactedEntries },
        };
    }
    catch {
        stores.setMeta(wrapupMarkerKey(sessionId), '');
        return undefined;
    }
}
export function writeWrapupMarker(stores, sessionId, marker) {
    stores.setMeta(wrapupMarkerKey(sessionId), JSON.stringify(marker));
}
export function clearWrapupMarker(stores, sessionId) {
    stores.setMeta(wrapupMarkerKey(sessionId), '');
}
export function parseWrapupKeep(raw) {
    const text = (raw ?? '').trim();
    if (text.length === 0)
        return WRAPUP_DEFAULT_KEEP;
    if (!/^\d+$/.test(text)) {
        return `Magic Context: /ctx-wrapup takes an integer 1..${String(WRAPUP_MAX_KEEP)} (messages/entries to keep).`;
    }
    const keep = Number(text);
    if (!validKeep(keep)) {
        return `Magic Context: /ctx-wrapup takes an integer 1..${String(WRAPUP_MAX_KEEP)} (messages/entries to keep).`;
    }
    return keep;
}
function blocksWrapupMiddle(node, covered, baselineNodeSeq) {
    if (node.role === 'system' || node.seq === baselineNodeSeq || covered.has(node.seq))
        return true;
    // 允许 [dropped §N§]：强制遍在历史学家之前落地丢弃，
    // 因此摘要可以合法地看到该占位符。已压缩/检查点
    // 区间已被另一个隔间认领，绝不能被重新消化。
    return /^\[(?:compacted|checkpoint) §/.test(node.text.trim());
}
/**
 * 选择要压缩的前缀和要保留的尾部。`keep` 计数符合条件的
 * 表层条目；最终切分点是历史学家的工具配对边界。
 */
export function planWrapupRange(input) {
    const { nodes, keep, covered, baselineNodeSeq } = input;
    if (!validKeep(keep) || nodes.length === 0)
        return undefined;
    const eligibleFromTail = [];
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const node = nodes[index];
        if (!isHistorianSkippableNode(node, covered, baselineNodeSeq))
            eligibleFromTail.push(index);
    }
    if (eligibleFromTail.length <= keep)
        return undefined;
    // 从尾部数第 (keep + 1) 个符合条件条目是最后被压缩的节点。
    const pivot = eligibleFromTail[keep];
    if (pivot === undefined)
        return undefined;
    const fallbackCut = pivot + 1;
    let cut = fallbackCut;
    // 优先选用户消息边界，使保留的尾部从回合开始。
    // 当下方的配对修剪移动此切分点时，它仍是权威的。
    for (let index = cut - 1; index > 0; index -= 1) {
        if (nodes[index].role === 'user') {
            cut = index;
            break;
        }
    }
    if (cut <= 0)
        return undefined;
    let bounds = historianSpanBounds({
        nodes,
        start: 0,
        cut,
        covered,
        ...baselineNodeSeq === undefined ? {} : { baselineNodeSeq },
    });
    if (bounds === undefined && cut !== fallbackCut) {
        // 开头的孤立工具结果可能在头部跳过后使
        // 用户优先的切点变空。原始轴心切点仍是合法边界；用它
        // 而不是报告假的“无可收尾内容”。
        bounds = historianSpanBounds({
            nodes,
            start: 0,
            cut: fallbackCut,
            covered,
            ...baselineNodeSeq === undefined ? {} : { baselineNodeSeq },
        });
    }
    if (bounds === undefined)
        return undefined;
    const prefix = nodes.slice(bounds.start, bounds.cut);
    if (prefix.length === 0)
        return undefined;
    for (const node of prefix) {
        if (blocksWrapupMiddle(node, covered, baselineNodeSeq))
            return undefined;
    }
    const retained = nodes.slice(bounds.cut);
    const retainedEligible = retained
        .filter(node => !isHistorianSkippableNode(node, covered, baselineNodeSeq))
        .length;
    if (retainedEligible < keep)
        return undefined;
    return {
        prefix,
        retained,
        retainedEligible,
        compactedEntries: prefix.length,
    };
}
/**
 * 命令侧规划：校验参数，拒绝待处理请求，并
 * 写入持久标记。无模型调用，无表层变更。
 */
export function planWrapupCommand(stores, sessionId, rawInput, nodes) {
    if (sessionId === undefined || sessionId === '') {
        return { kind: 'error', text: 'Magic Context: no active session; nothing to wrap.' };
    }
    if (stores.closed) {
        return { kind: 'error', text: 'Magic Context: the store is closed; nothing was changed.' };
    }
    const keep = parseWrapupKeep(rawInput);
    if (typeof keep === 'string')
        return { kind: 'error', text: keep };
    let marker;
    try {
        marker = readWrapupMarker(stores, sessionId);
    }
    catch (error) {
        return {
            kind: 'error',
            text: `Magic Context: could not read the wrapup request: ${errText(error)}; nothing was changed.`,
        };
    }
    if (marker !== undefined) {
        return {
            kind: 'error',
            text: 'Magic Context: a wrapup request is already pending for this session; wait for the next pre-step.',
        };
    }
    const covered = stores.coveredSeqs(sessionId);
    const baselineNodeSeq = stores.baselineState(sessionId)?.nodeSeq;
    const plan = nodes === undefined
        ? undefined
        : planWrapupRange({ nodes, keep, covered, ...baselineNodeSeq === undefined ? {} : { baselineNodeSeq } });
    if (nodes !== undefined && plan === undefined) {
        return {
            kind: 'success',
            text: `Magic Context: nothing to wrap — no eligible span can be compacted with keep ${String(keep)} on the current surface.`,
            keep,
        };
    }
    try {
        writeWrapupMarker(stores, sessionId, {
            keep,
            requestedAt: Date.now(),
            attempts: 0,
            compartmentIds: [],
        });
    }
    catch (error) {
        return {
            kind: 'error',
            text: `Magic Context: could not queue the wrapup request: ${errText(error)}; nothing was changed.`,
        };
    }
    const span = plan === undefined
        ? `keep ${String(keep)}`
        : `keep ${String(keep)}, retain ~${String(plan.retainedEligible)} eligible entries, compact ${String(plan.compactedEntries)} entries`;
    return {
        kind: 'success',
        text: `Magic Context: wrapup queued (${span}). It runs on the next pre-step; the current request is unchanged. The historian spends tokens then.`,
        keep,
        ...plan === undefined
            ? {}
            : { retainedEligible: plan.retainedEligible, compactedEntries: plan.compactedEntries },
    };
}
export function registerCtxWrapupCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-wrapup unavailable');
        return;
    }
    commands.register({
        name: 'ctx-wrapup',
        description: 'Magic Context: compact the live history tail on the next pre-step, keeping the newest N eligible entries.',
        input: { hint: '[messages_to_keep]' },
        handler: (invocation) => {
            const session = invocation.agent?.session;
            const receipt = planWrapupCommand(deps.stores, session?.id, invocation.rawInput, session === undefined ? undefined : enumerateSurfaceNodes(session));
            return receipt.kind === 'success'
                ? { kind: 'success', text: receipt.text }
                : { kind: 'error', text: receipt.text };
        },
    });
}
