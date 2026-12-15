import { dropPlaceholderContent, replaceToolResultContent } from "./seams.js";
/** MC emergency-drop.ts:54-55——T1 保留最长，T2 中等，T3 默认。 */
const T1_TOOLS = new Set(['read', 'todowrite', 'task']);
const T2_TOOLS = new Set(['edit', 'write', 'apply_patch', 'grep', 'glob']);
/** MC normalizeToolName：小写；去掉 `mcp_` provider 前缀。 */
export function normalizeToolName(toolName) {
    const lowered = (toolName ?? '').toLowerCase().trim();
    return lowered.startsWith('mcp_') ? lowered.slice(4) : lowered;
}
export function resolveToolTier(toolName) {
    const name = normalizeToolName(toolName);
    if (T1_TOOLS.has(name))
        return 1;
    if (T2_TOOLS.has(name))
        return 2;
    return 3;
}
/** clamp(contextWindow × 5%, 8k, 64k)——窗口未知时为 undefined。 */
export function protectionWindowTokens(contextWindow) {
    if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
        return undefined;
    }
    return Math.min(64_000, Math.max(8_000, Math.round(contextWindow * 0.05)));
}
/** MC 对以字符计文本长度的 token 估算（≈4 chars/token）。 */
function tokensFor(textLength) {
    return Math.ceil(textLength / 4);
}
/**
 * 丢弃可回收的工具结果。当一个节点携带
 * 适配器标签、尚不是占位符，且位于受保护
 * 窗口之外时，它可回收：受保护窗口是最新结果中累计估算不超过 token 窗口的部分，
 * 外加至少最新 `policy.protectedToolResults` 个带标签节点。
 */
export function reclaimForEmergency(session, nodes, policy, contextWindow, 
/** #731：整 surface 的 token 估算（所有节点）；没有它则保护关闭。 */
surfaceTokensEstimate) {
    const tagged = nodes.filter(node => node.tagNumber !== undefined && !node.isPlaceholder);
    const windowTokens = protectionWindowTokens(contextWindow);
    // 从最新 → 最旧遍历：位于 token 窗口内，或在数量下限内，
    // 的节点受保护；第一个同时越过两个边界的节点结束窗口。
    const protectedSeqs = new Set();
    let protectedTokens = 0;
    for (let index = tagged.length - 1; index >= 0; index -= 1) {
        const node = tagged[index];
        const cost = tokensFor(node.textLength);
        const withinWindow = windowTokens !== undefined && protectedTokens + cost <= windowTokens;
        if (withinWindow || tagged.length - 1 - index < policy.protectedToolResults) {
            protectedSeqs.add(node.seq);
            protectedTokens += cost;
            continue;
        }
        break;
    }
    // 丢弃顺序：最差层级优先，同一层级内最旧优先。
    const reclaimable = tagged
        .filter(node => !protectedSeqs.has(node.seq))
        .sort((left, right) => resolveToolTier(right.toolName ?? null) - resolveToolTier(left.toolName ?? null)
        || left.seq - right.seq);
    // #731：如果所有可回收内容都消失而请求 STILL 仍无法
    // 容纳，则丢弃无法修复溢出——保留结果（上游：
    // `Rewriting tools cannot fix oversized fixed overhead`）。
    if (contextWindow !== undefined && surfaceTokensEstimate !== undefined) {
        const reclaimableTokens = reclaimable.reduce((total, node) => total + tokensFor(node.textLength), 0);
        const residualTokens = surfaceTokensEstimate - reclaimableTokens;
        if (residualTokens > contextWindow) {
            return {
                dropped: [],
                protectedCount: tagged.length - reclaimable.length,
                ...windowTokens === undefined ? {} : { protectedTokens },
                skipped: 'cannot-fit',
                residualTokens,
            };
        }
    }
    const dropped = [];
    for (const node of reclaimable) {
        const tagNumber = node.tagNumber;
        if (tagNumber === undefined)
            continue;
        replaceToolResultContent(session, node.seq, dropPlaceholderContent(tagNumber));
        dropped.push({ seq: node.seq, tagNumber });
    }
    return {
        dropped,
        protectedCount: tagged.length - reclaimable.length,
        ...windowTokens === undefined ? {} : { protectedTokens },
    };
}
