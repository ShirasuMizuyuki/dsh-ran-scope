import { estimateTokensFromLength } from "../core/compartments.js";
import { dropPlaceholderContent, enumerateSurfaceToolResults, replaceToolResultContent, } from "./seams.js";
export function landPendingDrops(input) {
    const wanted = [...new Set(input.tags)];
    if (wanted.length === 0)
        return { landed: [], already: [], skipped: [] };
    const toolNodes = enumerateSurfaceToolResults(input.session, callId => input.stores.getTag(input.sessionId, { kind: 'tool-result', callId }));
    const landed = [];
    const already = [];
    const skipped = [];
    // 在替换之前捕获原始长度：替换之后
    // `replaceToolResultContent` 后节点就是占位符，因此
    // 替换后的扫描会为每个已落地的行估算 0 token。
    // `SurfaceToolNode` 已携带 `textLength`，因此无需额外 surface 遍历
    // （旧代码在替换后遍历了整个 surface）。
    const originalLength = new Map();
    for (const tag of wanted) {
        const node = toolNodes.find(candidate => candidate.tagNumber === tag);
        if (node === undefined) {
            skipped.push(tag);
            continue;
        }
        if (node.isPlaceholder) {
            input.stores.markDropLanded(input.sessionId, tag, node.seq);
            already.push(tag);
            continue;
        }
        originalLength.set(tag, node.textLength);
        const landedSeq = replaceToolResultContent(input.session, node.seq, dropPlaceholderContent(tag));
        input.onReplaced?.(tag);
        input.stores.markDropLanded(input.sessionId, tag, landedSeq);
        landed.push(tag);
    }
    if (landed.length > 0) {
        input.journal?.info('drop-landed', `landed ${String(landed.length)} drop(s): ${landed.map(tag => `§${String(tag)}§`).join(', ')}`, {
            tags: landed,
            count: landed.length,
            estTokens: landed.reduce((total, tag) => total + estimateTokensFromLength(originalLength.get(tag) ?? 0), 0),
        }, input.sessionId);
    }
    return { landed, already, skipped };
}
