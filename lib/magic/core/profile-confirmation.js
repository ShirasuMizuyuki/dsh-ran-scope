import { buildConfirmationQuestion, classifyProfileShape } from "./directive-detect.js";
/**
 * 决定一个候选会发生什么。
 *
 * 描述性 -> 调用者可经正常路径提升它。
 * 指令性 -> 入队，且调用者不得提升它。
 *
 * 入队对每个待处理候选是幂等的，因此重试的 historian 轮次
 * 不会为同一观察产生第二个问题。
 */
export function gateProfileCandidate(store, input, now) {
    const verdict = classifyProfileShape(input.content);
    if (verdict.shape !== 'directive')
        return { shape: 'descriptive', verdict };
    const confirmation = store.enqueueProfileConfirmation({
        contractCandidateId: input.contractCandidateId,
        question: buildConfirmationQuestion(input.content, verdict),
        content: input.content,
    }, now);
    return { shape: 'directive', verdict, confirmation };
}
export function listPendingConfirmations(store) {
    return store.listProfileConfirmations('pending');
}
/**
 * 回答一个待决问题。返回已决定的记录行；当
 * id 未知或已经决定时为 `undefined`——重复决定不得复活
 * 人类已经拒绝的候选。
 */
export function decideConfirmation(store, id, decision, now) {
    const pending = store.listProfileConfirmations('pending').find(row => row.id === id);
    if (pending === undefined)
        return undefined;
    store.decideProfileConfirmation(id, decision, now);
    return { ...pending, state: decision, decidedAt: now };
}
/**
 * 会话通知携带的一行摘要。故意包含
 * 命令表面，因为无法回答的问题只是噪音。
 */
export function formatConfirmationNotice(rows) {
    if (rows.length === 0)
        return undefined;
    const head = rows.length === 1
        ? '有 1 条画像候选需要你确认（它会在所有会话生效）'
        : `有 ${rows.length} 条画像候选需要你确认（它们会在所有会话生效）`;
    const lines = [head];
    for (const row of rows.slice(0, 3)) {
        lines.push(`  #${String(row.id)} ${row.content.replace(/\s+/g, ' ').trim().slice(0, 72)}`);
    }
    if (rows.length > 3)
        lines.push(`  …还有 ${String(rows.length - 3)} 条`);
    lines.push('  用 /ctx-profile list 查看全文，confirm <id> 确认，reject <id> 丢弃。');
    return lines.join('\n');
}
