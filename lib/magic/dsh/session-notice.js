import { randomUUID } from 'node:crypto';
import { magicContextSource } from "./seams.js";
/** 宿主对 `notice` 摘要的单行限制。 */
export const NOTICE_SUMMARY_MAX_CHARS = 120;
function boundSummary(summary) {
    return summary.length <= NOTICE_SUMMARY_MAX_CHARS
        ? summary
        : `${summary.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`;
}
function grouped(n) {
    return n.toLocaleString('en-US');
}
/** `1 compartment` / `2 compartments`；notice 不携带复数规则表。 */
function plural(count, one, many) {
    return count === 1 ? one : many;
}
/**
 * 一次 pass 的单行说明；没有值得注意的事情发生时返回 null。
 * 仅基线刷新（没有离散动作的负 token delta）保持安静：
 * execute pass 在压力高时每个步骤都会运行，每个步骤一条 notice
 * 会刷屏对话记录。
 */
export function sessionNoticeSummary(result) {
    const parts = [];
    const delta = result.tokensAfter - result.tokensBefore;
    if (result.forceDropped > 0) {
        parts.push(`emergency-dropped ${grouped(result.forceDropped)} `
            + plural(result.forceDropped, 'tool output', 'tool outputs'));
    }
    if (result.published.length > 0) {
        parts.push(`compacted ${grouped(result.published.length)} `
            + plural(result.published.length, 'compartment', 'compartments')
            + ` ${result.published.map(id => `§C${String(id)}§`).join(' ')}`
            + (delta < 0 ? ` · reclaimed ${grouped(-delta)} tok` : ''));
    }
    else if (delta < 0 && result.forceDropped > 0) {
        parts.push(`reclaimed ${grouped(-delta)} tok`);
    }
    if (result.factsPromoted > 0) {
        parts.push(`promoted ${grouped(result.factsPromoted)} `
            + plural(result.factsPromoted, 'memory', 'memories')
            + (result.factsSeenAgain > 0 ? ` (${grouped(result.factsSeenAgain)} already known)` : ''));
    }
    if (parts.length === 0)
        return null;
    return boundSummary(`Magic Context · ${parts.join(' · ')}`);
}
/**
 * 向实时流追加一条 local-context-cost 条目。这是该条目形态的
 * 唯一出处：一条带有插件来源的 user 角色消息，通过
 * `surfaceOp: 'append'` 追加，使宿主接受它作为普通尾部节点。
 *
 * 在无头表面上拒绝：在宿主写入表面节点 0（第一条 `system/message`）
 * 之前带外追加，会自己占据那个位置，导致日志在回放时
 * 无法加载（2026-10-09 事故；类别规则见 {@link SessionNoticeSession}）。
 *
 * 永不抛出：对话记录上的小修饰不得卡住本回合。
 * @param session - 被追加到的会话流。
 * @param text - 模型可见正文（保持简短；它会成为上下文）。
 * @param summary - 对话记录显示的单行折叠行。
 * @returns 追加的 seq，或拒绝/追加失败的原因。
 */
export function appendMagicContextEntry(session, text, summary) {
    if (session.surface !== undefined && session.surface.nodes.length === 0) {
        return { ok: false, reason: 'headless-surface' };
    }
    const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: magicContextSource(boundSummary(summary)),
    };
    try {
        return { ok: true, seq: session.append('user/message', message, { surfaceOp: 'append' }) };
    }
    catch (error) {
        return { ok: false, reason: 'append-failed', detail: error instanceof Error ? error.message : String(error) };
    }
}
/**
 * 为一次管理 pass 的结果追加一条 notice 条目。永不抛出：
 * 对话记录上的小修饰不得卡住本回合（失败放行，与本适配器中
 * 其他所有尽力而为的表面一致）。
 */
export function appendSessionNotice(input) {
    const summary = sessionNoticeSummary(input.result);
    if (summary === null)
        return { ok: false, reason: 'not-notable' };
    const lines = [summary];
    if (input.result.baselineUpdated)
        lines.push('Baseline refreshed (m[0] frozen point advanced)');
    const appended = appendMagicContextEntry(input.session, lines.join('\n'), summary);
    if (!appended.ok) {
        return appended.reason === 'headless-surface'
            ? { ok: false, reason: 'headless-surface' }
            : { ok: false, reason: 'append-failed', detail: appended.detail };
    }
    return { ok: true, summary, seq: appended.seq };
}
