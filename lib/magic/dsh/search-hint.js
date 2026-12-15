/**
 * 自动搜索提示——主动回忆（上游 `auto-search-hint.ts` +
 * `auto-search-runner.ts`）。
 *
 * 当新的用户回合到达时，可选地用用户自己的话搜索本项目记忆，
 * 并向会话流追加一条简短的“你可能想起相关的内容”条目。
 * 提示有意碎片化并压缩：目标是推动 agent 运行记忆搜索以获取完整
 * 上下文，而不是直接给它答案。护栏沿用上游：≤3 个片段、每个约 80 字符、
 * 总计 ≤800 字符。
 *
 * 与上游有两处有意差异：
 *
 * - **载体。** 上游把提示附加到用户消息本身；适配器
 *   从不改写用户的文本（单一持久表面，且标题
 *   来自第一条 `source: 'user'` 消息）。提示改为作为其自己的
 *   user 角色消息，位于被接纳的批次内部：`planSearchHint`
 *   返回构建好的消息，前置步骤监听器把它附加到
 *   `decision.messages`，宿主在自己的系统提示词提交之后
 *   原样持久化（宿主 agent-loop `step()`：先提交系统提示词，然后
 *   `for (const message of decision.messages) session.append('user/message',
 *   message)`）。该顺序正是 2026-10-09 损坏事件
 *   的修复：旧载体直接在 `agent/pre-step` 瀑布中
 *   追加，而在新会话的第一步，这发生在宿主写入 `step/start`
 *   和第一条 `system/message` 之前，使提示成为表面节点 0——
 *   加载器的 `foldSurface` 随后在每次重放时拒绝该日志
 *   （"requires a protected first surface head"；10/10 损坏日志
 *   都把提示作为早期节点）。在批次内部，宿主自己的
 *   提交总是先于提示，提示仍然搭载它所为之计算的请求
 *   （请求在批次落地之后从表面构建），
 *   而转录本渲染同样的折叠 `source.kind` 行。
 * - **仅 FTS 搜索。** `lane.searchForSession` 跳过 embedding 请求，
 *   这样冷的本地模型不能拖慢这条提示要为其提供信息的回合。
 *   存储向量通道仍然可供 `ctx_memory`（`action:"search"`）使用，
 *   那里是 agent 主动要求的。
 *
 * 处处失败开放：提示是一种优化，任何回合都不应因它失败。
*/
import { randomUUID } from 'node:crypto';
import { magicContextSource } from "./seams.js";
/** 上游的限制（auto-search-hint.ts）。 */
export const HINT_MAX_FRAGMENTS = 3;
export const HINT_FRAGMENT_CHARS = 80;
export const HINT_MAX_CHARS = 800;
/** 上游的截止时间是 3 秒；本地 FTS 是毫秒级，所以这只是兜底。 */
export const HINT_TIMEOUT_MS = 2_000;
function truncate(text, limit) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}
/**
 * 渲染提示条目，或当没有值得说的内容时返回 null。
 * @param hits - 来自 FTS 通道的按排序记忆命中。
 * @param options - 片段数量与每片段字符上限。
 * @returns `<ctx-search-hint>` 块，受 {@link HINT_MAX_CHARS} 限制。
*/
export function buildSearchHint(hits, options = {}) {
    const maxFragments = Math.max(1, options.maxFragments ?? HINT_MAX_FRAGMENTS);
    const fragmentChars = Math.max(20, options.fragmentChars ?? HINT_FRAGMENT_CHARS);
    const lines = hits
        .slice(0, maxFragments)
        .map(hit => truncate(`[${hit.category}] ${hit.preview}`, fragmentChars))
        .filter(fragment => fragment.length > 0);
    if (lines.length === 0)
        return null;
    const header = lines.length === 1
        ? 'Your memory may contain 1 related fragment:'
        : `Your memory may contain ${String(lines.length)} related fragments:`;
    const footer = 'If the fragments above seem relevant to the current request, you may run ctx_memory '
        + 'with action "search" to retrieve full context. Otherwise ignore.';
    const body = [header, ...lines.map(line => `- ${line}`), footer].join('\n');
    const wrapped = `<ctx-search-hint>\n${body}\n</ctx-search-hint>`;
    if (wrapped.length <= HINT_MAX_CHARS)
        return wrapped;
    const overflow = wrapped.length - HINT_MAX_CHARS;
    const trimmed = body.slice(0, Math.max(0, body.length - overflow - 1)).trimEnd();
    return `<ctx-search-hint>\n${trimmed}…\n</ctx-search-hint>`;
}
/**
 * 每个用户回合一条提示。preStep 每次模型请求都会运行，因此一个带有
 * 工具调用的回合否则会在每一步都追加同样的提示。
*/
export class SearchHintTracker {
    turns = new Map();
    /**
     * 为一个回合认领提示权。
     * @param sessionId - 该回合所属的会话。
     * @param turnKey - 最新的用户消息 id（在本次回合各步骤间保持稳定）。
     * @returns 当本回合尚未提示过时为 true。
     */
    claim(sessionId, turnKey) {
        if (this.turns.get(sessionId) === turnKey)
            return false;
        this.turns.set(sessionId, turnKey);
        if (this.turns.size > 64) {
            const oldest = this.turns.keys().next().value;
            if (oldest !== undefined)
                this.turns.delete(oldest);
        }
        return true;
    }
    /** 忘记一个会话（其提示从头重启）。 */
    forget(sessionId) {
        this.turns.delete(sessionId);
    }
}
/** 给 promise 设边界，让缓慢的搜索绝不能让回合卡住。 */
async function withDeadline(work, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            work,
            new Promise(resolve => {
                timer = setTimeout(() => { resolve(undefined); }, timeoutMs);
            }),
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/**
 * 构建提示的持久消息：直接追加载体曾使用的
 * 精确形状（`appendMagicContextEntry`），现在在被接纳的批次内投递。
 * 有意采用结构化而非宿主类型：宿主原样持久化批次消息
 * （`session.append('user/message', message)`），因此生产者来源
 * 无需在宿主的 `MessageSourceMap` 中声明 kind 也能往返。
*/
export function buildHintMessage(hint, hits) {
    return {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: hint }],
        source: magicContextSource(`Magic Context · ${String(hits)} possible memory match(es) — ctx_memory (action "search") for full context`),
    };
}
/**
 * 决定本回合是否获得提示，并在获得时构建其消息。
 * 调用方把消息放在 `decision.messages` 中携带——提示从不
 * 从这里直接追加到会话（受保护头部事件，
 * 2026-10-09；见头部的载体说明）。
 *
 * 每种结果都会记录为 `search-hint`，这样阈值就能依据
 * 遥测调整而不是靠猜。
 * @param deps - 搜索闭包、日志和开关。
 * @param input - 用户的文本和本回合的键。
 * @returns 实际发生了什么，供想要记录或断言的调用方使用。
*/
export async function planSearchHint(deps, input) {
    const now = deps.now ?? Date.now;
    const record = (outcome, detail = {}) => {
        deps.journal?.info('search-hint', `auto-search hint: ${outcome.action === 'quiet' ? outcome.reason : outcome.action}`, { action: outcome.action, ...'reason' in outcome ? { reason: outcome.reason } : {}, ...detail, trigger: 'pre-step' }, input.sessionId);
        return outcome;
    };
    if (deps.search === undefined)
        return record({ action: 'quiet', reason: 'lane-off' });
    const text = input.text.trim();
    const minChars = deps.minChars ?? 24;
    // 命令或我们自己的提示绝不是提示词，无论多短：
    // 下面的长度闸门不得替它们作答。
    if (text.startsWith('/') || text.includes('<ctx-search-hint>')) {
        return record({ action: 'quiet', reason: 'not-a-prompt' });
    }
    if (text.length < minChars)
        return record({ action: 'quiet', reason: 'too-short' }, { chars: text.length });
    if (deps.tracker !== undefined && !deps.tracker.claim(input.sessionId, input.turnKey)) {
        return record({ action: 'quiet', reason: 'already-hinted' });
    }
    const queries = text.slice(0, 400);
    const started = now();
    let hits;
    try {
        const found = await withDeadline(deps.search(input.session, queries, deps.limit ?? 5), deps.timeoutMs ?? HINT_TIMEOUT_MS);
        if (found === undefined)
            return record({ action: 'failed', reason: 'timeout' }, { ms: now() - started });
        hits = found;
    }
    catch (error) {
        return record({ action: 'failed', reason: 'search-failed' }, { detail: error instanceof Error ? error.message : String(error) });
    }
    const hint = buildSearchHint(hits);
    if (hint === null)
        return record({ action: 'quiet', reason: 'no-hits' }, { ms: now() - started });
    return record({ action: 'hinted', hits: hits.length, text: hint, message: buildHintMessage(hint, hits.length) }, { ms: now() - started, chars: hint.length });
}
