import { errText } from "../core/types.js";
function formatTags(tags) {
    const shown = tags.slice(0, 8).map(tag => `§${String(tag)}§`);
    return tags.length > 8 ? `${shown.join(', ')}, …` : shown.join(', ');
}
/**
 * 只读的空队列细节。它使用过滤后的存储查询而非
 * `Journal.tail`，因为 `tail` 有固定的行窗口，且不按
 * 类型过滤：一个拥有足够多 `pass`/`tool-call` 行的会话会隐藏较旧的
 * `drop-landed` 行。查询和日期格式化都留在此
 * 辅助函数的 catch 内；反馈失败绝不能把一次成功的无操作变成
 * 错误。
 */
function lastLandingDetail(stores, sessionId) {
    try {
        const row = stores.listJournal({
            sessionId,
            kinds: ['drop-landed'],
            limit: 1,
        })[0];
        if (row === undefined)
            return undefined;
        const at = new Date(row.at).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
        const count = row.data?.count;
        if (typeof count === 'number' && Number.isFinite(count)) {
            return `last drop landing: ${String(count)} drop(s) at ${at}`;
        }
        return `last drop landing at ${at}`;
    }
    catch {
        return undefined;
    }
}
function plan(stores, sessionId) {
    const pending = stores.listPendingDrops(sessionId);
    const markedBefore = new Set(stores.listFlushRequestedDrops(sessionId));
    const alreadyRequested = markedBefore.size;
    if (pending.length === 0) {
        const lastLanding = lastLandingDetail(stores, sessionId);
        return {
            kind: 'success',
            text: lastLanding === undefined
                ? 'Magic Context: nothing to flush (no pending drops).'
                : `Magic Context: nothing to flush now; ${lastLanding}. That landing is already in effect; this call changed nothing.`,
            requested: 0,
            alreadyRequested: 0,
            pendingNext: 0,
            tags: [],
        };
    }
    const requested = stores.requestFlush(sessionId);
    if (requested === 0 && alreadyRequested === 0) {
        // 该行在读取与
        // UPDATE 之间已经落地（或以其他方式发生变化）。那是成功的无操作，不是捏造的失败。
        return {
            kind: 'success',
            text: 'Magic Context: nothing to flush (the pending rows were already landed or changed).',
            requested: 0,
            alreadyRequested: 0,
            pendingNext: pending.length,
            tags: [],
        };
    }
    let tags;
    try {
        tags = stores.listFlushRequestedDrops(sessionId);
    }
    catch (error) {
        return {
            kind: 'error',
            text: `Magic Context: flush marker written for ${String(requested)} drop(s), but the queue could not be read: ${errText(error)}.`,
            requested,
            alreadyRequested,
            tags: [],
        };
    }
    const newTags = tags.filter(tag => !markedBefore.has(tag));
    const oldTags = tags.filter(tag => markedBefore.has(tag));
    const detail = [
        newTags.length > 0 ? `new ${formatTags(newTags)}` : '',
        oldTags.length > 0 ? `already marked ${formatTags(oldTags)}` : '',
    ].filter(part => part !== '').join('; ');
    const lead = requested > 0
        ? `flush queued for ${String(requested)} new drop(s)`
        : `flush already marked for ${String(alreadyRequested)} drop(s)`;
    return {
        kind: 'success',
        text: `Magic Context: ${lead}${detail === '' ? '' : ` (${detail})`}: requested ${String(requested)}, already marked ${String(alreadyRequested)}, processed 0, pendingNext ${String(pending.length)} (upper bound). Changes take effect on the next message; the current request is unchanged.`,
        requested,
        alreadyRequested,
        pendingNext: pending.length,
        tags,
    };
}
/**
 * 命令及其测试的结果构建器。它从不触碰表层；
 * 它读写队列标记，且仅在队列为空时读取最新的
 * `drop-landed` journal 行作为反馈文本。
 */
export function planFlushCommand(stores, sessionId) {
    if (sessionId === undefined || sessionId === '') {
        return {
            kind: 'error',
            text: 'Magic Context: no active session; nothing to flush.',
            requested: 0,
            alreadyRequested: 0,
            tags: [],
        };
    }
    if (stores.closed) {
        return {
            kind: 'error',
            text: 'Magic Context: the store is closed; nothing was changed.',
            requested: 0,
            alreadyRequested: 0,
            tags: [],
        };
    }
    try {
        return plan(stores, sessionId);
    }
    catch (error) {
        return {
            kind: 'error',
            text: `Magic Context: flush failed: ${errText(error)}; nothing was changed.`,
            requested: 0,
            alreadyRequested: 0,
            tags: [],
        };
    }
}
export function registerCtxFlushCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-flush unavailable');
        return;
    }
    commands.register({
        name: 'ctx-flush',
        description: 'Force this session\'s pending ctx_reduce drops to land on the next message (no summary or model call); when the queue is empty, report the last landing for this session.',
        handler: invocation => {
            const receipt = planFlushCommand(deps.stores, invocation.agent?.session?.id);
            return receipt.kind === 'success'
                ? { kind: 'success', text: receipt.text }
                : { kind: 'error', text: receipt.text };
        },
    });
}
