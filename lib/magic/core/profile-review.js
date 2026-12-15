/**
 * WP7——`user` 域的 REVIEW 流程。
 *
 * 候选（WP5）成为 profile 行（`user_memories`），渲染进 m[0]
 * （WP8）。local-context-cost 在每日 `review-user-memories` 任务中完成此事，而该任务
 * 需要一个会话作用域的 dreamer；DSH 没有这种东西，因此本流程改为
 * 搭乘现有维护 tick，并用存储的时间戳进行节流。
 *
 * 四条规则承载该设计，每条都是分歧或缺陷修复：
 *
 *  1. **候选 TTL 不在 review 内部。** 上游把其
 *     30 天衰减放在 review 任务里，因此关闭 review——或
 *     完全没有 LLM 路由——意味着候选永远不被清理，
 *     池会无限增长。这里过期先执行、无条件执行，先于
 *     任何可能跳过 review 的原因。
 *  2. **失败即关闭，且对整个判定关闭。** 被截断
 *     或无法解析的答案不提升任何内容，也不消费任何内容：候选
 *     留到下一个 tick，这总比依据半个判断行动更便宜。
 *  3. **消费是并集，绝不只是模型列出的内容。** 模型点名某候选时、
 *     其内容正是被提升的内容时、或模型拒绝它时，该候选即被消费——
 *     即使提升本身因重复而被跳过，内容已提升的候选
 *     也会被消费。因此，忘记 `consume_candidate_ids` 的模型
 *     不能使同一候选永远被重复评判。
 *  4. **候选仅针对实际落地的提升被消费。**
 *     删除失败 INSERT 的输入会丢失观察，却什么也
 *     得不到。
 *  5. **有决定的流程绝不沉默。** 意味着“暂无事情可做”的跳过
 *     （no-candidates / too-few / too-few-sessions）记一行 info
 *     并盖上每日节流戳，因此每个间隔恰好留下一条
 *     profile-review 行：安静的 journal 再也不会被读成
 *     “通道已死”，且持续跳过不会每 tick 都刷屏。
 *     失败的尝试（llm-off / llm-failed / invalid-output）不盖戳，
 *     因此会在下一个 tick 重试。
 */
import { LlmDeadlineError, withDeadline } from "./llm-deadline.js";
import { errText } from "./types.js";
/** 一次 review 值得调用 LLM 之前所需的候选数量。 */
export const PROFILE_REVIEW_THRESHOLD = 3;
/**
 * 提升一行 profile 之前，支撑候选必须来自多少个不同的 SESSIONS
 * （2026-10-16 用户决定；执行计划 §8 C-0）。
 *
 * profile 会被注入到每个会话中，因此失效模式是一个
 * 话多的会话把自己的怪癖变成所有会话的长期规则。
 * 上游 MC 用跨会话复现来防范；`org` 域有
 * 对称的门槛（`distinct_identities >= 2`），而本流程只统计
 * 池大小——来自同ONE个会话的三条近乎相同的观察也可能被
 * 提升。统计不同会话可对称地封堵这个漏洞。
 */
export const PROFILE_REVIEW_MIN_SESSIONS = 2;
/** 每天最多一次 review（沿用 MC 的节奏，但不使用 MC 的调度器）。 */
export const PROFILE_REVIEW_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** MC 的候选 TTL，无论开关如何都强制执行过期。 */
export const PROFILE_CANDIDATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 每次 review 读取的候选数量——设置上限，避免一个 tick 变成批量任务。 */
export const PROFILE_REVIEW_BATCH = 40;
/** 判定结果的输出上限。 */
export const PROFILE_REVIEW_MAX_TOKENS = 4_096;
/**
 * 一次 review 单次往返的实际耗时预算，原因与
 * verify 通道有预算相同：review 搭乘维护 tick，而 ticker 的
 * 间隔只在一次 tick 完成后才安装——因此永不结束的流
 * 会让整条维护通道在进程整个生命周期内停止。
 */
export const PROFILE_REVIEW_TIMEOUT_MS = 120_000;
/** 被提升的 profile 行是一条长期规则；超过这个长度就不是。 */
export const PROFILE_MAX_CONTENT_CHARS = 800;
/**
 * Adapter-meta 键，保存一次 review 流程上次到达 DECIDED 状态的时间——
 * 一次运行，或一次无事可做的跳过（上文规则 5）。节流时间戳
 * 放在这里而非 contract 中：这是我们的调度状态，不是
 * local-context-cost 的数据，写入它不得触碰共享存储。
 */
export const PROFILE_REVIEW_META_KEY = 'profile_last_review_at';
export const PROFILE_REVIEW_INSTRUCTION = [
    'You maintain a USER PROFILE: statements about the user that stay true across projects.',
    'You are given candidate observations collected from past sessions. Decide which belong in the profile.',
    '',
    'Return ONLY one JSON object, no prose, no code fences:',
    '{',
    '  "promote": [{ "content": "...", "consume_candidate_ids": [1, 2] }],',
    '  "reject": [3]',
    '}',
    '',
    'Rules:',
    '- "promote" holds ONE entry per distinct standing fact. Merge near-duplicates into a single entry and put',
    '  EVERY candidate id that fed it into "consume_candidate_ids".',
    '- Treat the user as the subject. Project-specific facts (paths, module names, one-off incidents) do NOT',
    '  belong here: reject them.',
    '- Promoted content must be a standalone statement that reads correctly with no other context.',
    '- "reject" lists candidate ids that will never be promoted.',
    '- Every candidate id you were given must appear either in some "consume_candidate_ids" or in "reject".',
    '- If nothing qualifies, return {"promote":[],"reject":[]}. Never invent candidates.',
].join('\n');
/** 用于重复检测的大小写/空白不敏感形式。 */
export function normalizeProfileContent(content) {
    return content.toLowerCase().replace(/\s+/g, ' ').trim();
}
/**
 * 解析 review 答案，失败即关闭。
 *
 * 计划点名的三种失败模式——JSON 截断、无输出、无效
 * JSON——都返回 `undefined`，调用方随后
 * 不提升也不消费任何内容。缺少可用内容的条目逐一丢弃（它们
 * 无论如何都不提升）；格式错误的 `promote`/`reject` 容器会使
 * 整个判定失败，因为部分读取的判定就是部分应用的判断。
 */
export function parseProfileReviewOutput(text) {
    const open = text.indexOf('{');
    const close = text.lastIndexOf('}');
    if (open === -1 || close <= open)
        return undefined;
    let parsed;
    try {
        parsed = JSON.parse(text.slice(open, close + 1));
    }
    catch {
        return undefined;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        return undefined;
    const record = parsed;
    const rawPromote = record.promote;
    const rawReject = record.reject;
    if (rawPromote !== undefined && !Array.isArray(rawPromote))
        return undefined;
    if (rawReject !== undefined && !Array.isArray(rawReject))
        return undefined;
    const promote = [];
    for (const entry of (rawPromote ?? [])) {
        if (entry === null || typeof entry !== 'object')
            continue;
        const row = entry;
        const content = typeof row.content === 'string' ? row.content.trim() : '';
        if (content === '')
            continue;
        const ids = Array.isArray(row.consume_candidate_ids)
            ? row.consume_candidate_ids.filter((id) => Number.isInteger(id))
            : [];
        promote.push({
            content: content.length > PROFILE_MAX_CONTENT_CHARS ? content.slice(0, PROFILE_MAX_CONTENT_CHARS) : content,
            consumeCandidateIds: ids,
        });
    }
    const reject = Array.isArray(rawReject)
        ? rawReject.filter((id) => Number.isInteger(id))
        : [];
    return { promote, reject };
}
/**
 * 将判定转换为写入和删除。纯函数，因此并集规则可在
 * 无数据库或无模型的情况下测试。见文件顶部的规则列表。
 */
export function planProfileReview(input) {
    const sent = new Map(input.candidates.map(row => [row.id, row]));
    const byContent = new Map();
    for (const row of input.candidates) {
        const key = normalizeProfileContent(row.content);
        byContent.set(key, [...(byContent.get(key) ?? []), row.id]);
    }
    const already = new Set(input.existing.map(normalizeProfileContent));
    const consumed = new Set();
    const promotions = [];
    for (const entry of input.verdict.promote) {
        const key = normalizeProfileContent(entry.content);
        // 点名的 id 和内容匹配都会被消费，且两者都会被收集
        // 即使提升本身因重复而被跳过：已经在 profile 中
        // 表示的候选不得被永远重复评判。
        const own = [...new Set([
                ...entry.consumeCandidateIds.filter(id => sent.has(id)),
                ...(byContent.get(key) ?? []),
            ])].sort((left, right) => left - right);
        for (const id of own)
            consumed.add(id);
        if (key === '' || already.has(key))
            continue;
        already.add(key);
        promotions.push({ content: entry.content, consume: own });
    }
    for (const id of input.verdict.reject) {
        if (sent.has(id))
            consumed.add(id);
    }
    return { promotions, consumed: [...consumed].sort((left, right) => left - right) };
}
/** 一次 LLM 调用，按块索引收集——与 tick 使用的形态相同。 */
async function collectText(llm, route, sessionId, prompt, budgetMs = PROFILE_REVIEW_TIMEOUT_MS) {
    try {
        return await withDeadline(async (signal) => {
            const byIndex = new Map();
            let usage;
            const chunks = llm.stream({
                provider: route.provider,
                model: route.model,
                messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
                maxTokens: PROFILE_REVIEW_MAX_TOKENS,
                sessionId,
                purpose: 'compaction',
                signal,
            });
            for await (const raw of chunks) {
                const chunk = raw;
                if (chunk.type === 'text-delta' && typeof chunk.index === 'number' && typeof chunk.text === 'string') {
                    byIndex.set(chunk.index, (byIndex.get(chunk.index) ?? '') + chunk.text);
                }
                else if (chunk.type === 'usage') {
                    const reported = raw.usage;
                    const numeric = {};
                    for (const [key, value] of Object.entries(reported ?? {})) {
                        if (typeof value === 'number')
                            numeric[key] = value;
                    }
                    usage = numeric;
                }
                else if (chunk.type === 'finish') {
                    const kind = chunk.reason?.kind;
                    if (kind === 'error' || kind === 'aborted') {
                        return { ok: false, why: `stream finished (${kind})${chunk.reason?.failure?.message === undefined ? '' : `: ${chunk.reason.failure.message}`}` };
                    }
                }
            }
            const text = [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join('');
            if (text.trim().length === 0)
                return { ok: false, why: 'stream produced no text deltas' };
            return { ok: true, text, ...usage === undefined ? {} : { usage } };
        }, budgetMs);
    }
    catch (error) {
        return {
            ok: false,
            why: error instanceof LlmDeadlineError ? `deadline ${error.message}` : errText(error),
        };
    }
}
function renderCandidate(row, nowMs) {
    const ageDays = Math.max(0, Math.round((nowMs - row.createdAt) / 86_400_000));
    const text = row.content.replace(/\s+/g, ' ');
    return `- id ${String(row.id)} (age ${String(ageDays)}d): ${text}`;
}
/**
 * 运行一次 review。从不抛出：每个失败都记入 journal，且池
 * 保持原样，因此下一个 tick 看到相同的候选。
 */
export async function runProfileReview(deps) {
    const now = (deps.now ?? Date.now)();
    const writer = deps.writer;
    const empty = { expired: 0, ran: false, promoted: 0, consumed: 0 };
    if (writer === undefined || writer.status.ok !== true) {
        return { ...empty, reason: 'writer-unavailable' };
    }
    // (1) TTL 优先，且无条件执行。上游的衰减在其 review
    // 任务内部，因此关闭 review（或没有路由）会让候选
    // 永远泄漏；这里无论下面发生什么，池都有界。
    const expired = writer.expireCandidates(now - PROFILE_CANDIDATE_TTL_MS);
    if (deps.llm === undefined || deps.route === undefined) {
        deps.journal.info('maintenance', `profile review skipped (no llm route); expired ${String(expired)}`, {
            expired,
            reason: 'llm-off',
        });
        return { ...empty, expired, reason: 'llm-off' };
    }
    if (deps.lastReviewAt !== undefined && now - deps.lastReviewAt < PROFILE_REVIEW_INTERVAL_MS) {
        return { ...empty, expired, reason: 'throttled' };
    }
    const threshold = Math.max(1, deps.threshold ?? PROFILE_REVIEW_THRESHOLD);
    const batch = Math.max(threshold, deps.batch ?? PROFILE_REVIEW_BATCH);
    const candidates = writer.listCandidates(batch);
    if (candidates.length === 0) {
        deps.journal.info('maintenance', `profile review skipped (no candidates); expired ${String(expired)}`, {
            expired,
            reason: 'no-candidates',
        });
        return { ...empty, expired, reason: 'no-candidates', attempted: true };
    }
    if (candidates.length < threshold) {
        deps.journal.info('maintenance', `profile review skipped (${String(candidates.length)} candidate(s) below threshold ${String(threshold)}); expired ${String(expired)}`, { expired, candidates: candidates.length, threshold, reason: 'too-few' });
        return { ...empty, expired, reason: 'too-few', attempted: true };
    }
    // 跨会话门槛（见 PROFILE_REVIEW_MIN_SESSIONS）。在 LLM
    // 调用前检查：单个会话贡献的批次不能提升任何内容，因此
    // 为其判断付费只会浪费 token，并产生必须
    // 丢弃的判定。
    const minSessions = Math.max(1, deps.minSessions ?? PROFILE_REVIEW_MIN_SESSIONS);
    const sessions = new Set(candidates.map(row => row.sessionId));
    if (sessions.size < minSessions) {
        deps.journal.info('maintenance', `profile review skipped (candidates span ${String(sessions.size)} session(s), need ${String(minSessions)}); expired ${String(expired)}`, { candidates: candidates.length, sessions: sessions.size, reason: 'too-few-sessions' });
        return { ...empty, expired, reason: 'too-few-sessions', attempted: true };
    }
    const prompt = PROFILE_REVIEW_INSTRUCTION + '\n\nCandidate observations:\n'
        + candidates.map(row => renderCandidate(row, now)).join('\n');
    const call = await collectText(deps.llm, deps.route, deps.sessionId, prompt, deps.reviewTimeoutMs);
    if (!call.ok) {
        deps.journal.warn('maintenance', `profile review call failed (retried next tick): ${call.why}`, {
            candidates: candidates.length,
            why: call.why,
            route: `${deps.route.provider}/${deps.route.model}`,
        });
        return { ...empty, expired, reason: 'llm-failed' };
    }
    // (2) 对整体判定失败即关闭：不提升任何内容，不消费任何内容。
    const verdict = parseProfileReviewOutput(call.text);
    if (verdict === undefined) {
        deps.journal.warn('maintenance', 'profile review answer rejected (invalid JSON); candidates kept', {
            candidates: candidates.length,
            outputChars: call.text.length,
            outputTail: call.text.slice(-400),
        });
        return { ...empty, expired, reason: 'invalid-output' };
    }
    const existing = writer.listActiveProfiles().map(row => row.content);
    const plan = planProfileReview({ candidates, existing, verdict });
    const provenance = JSON.stringify({
        sessions: [...new Set(candidates.map(row => row.sessionId))],
        candidateIds: candidates.map(row => row.id),
    });
    // 每次提升的跨会话门槛：上文的批次检查只证明两个
    // 会话贡献了某些内容；一次提升本身必须基于不止一个
    // 会话的观察。不满足的会在此被暂缓——且其
    // 候选故意不被消费，以便当另一个会话
    // 证实它时可以再次评判。
    const byId = new Map(candidates.map(row => [row.id, row]));
    const kept = [];
    const heldBack = [];
    for (const promotion of plan.promotions) {
        const spanned = new Set(promotion.consume
            .map(id => byId.get(id)?.sessionId)
            .filter((sid) => sid !== undefined));
        if (spanned.size < minSessions) {
            heldBack.push(...promotion.consume);
            continue;
        }
        kept.push(promotion);
    }
    if (heldBack.length > 0) {
        deps.journal.info('maintenance', `profile review held back ${String(heldBack.length)} candidate(s): a promotion needs observations from ${String(minSessions)} session(s)`, { heldBack: [...new Set(heldBack)].sort((left, right) => left - right), reason: 'too-few-sessions' });
    }
    const promotedIds = [];
    const landed = [];
    for (const promotion of kept) {
        const id = writer.promoteProfile({
            content: promotion.content,
            candidateIds: promotion.consume,
            promotedAt: now,
            provenance,
        });
        // (4) 只有实际落地的提升才可消费其输入。
        if (id !== undefined) {
            promotedIds.push(id);
            landed.push(...promotion.consume);
        }
    }
    // 拒绝按定义即为消费——模型说这些永远不会
    // 成为 profile 行——因此无论是否有提升，它们都会被丢弃。
    const rejected = verdict.reject.filter(id => candidates.some(row => row.id === id));
    const toDelete = [...new Set([...landed, ...rejected])];
    const consumed = toDelete.length === 0 ? 0 : writer.deleteCandidates(toDelete);
    const usage = call.usage !== undefined
        ? { inputTokens: call.usage.inputTokens ?? 0, outputTokens: call.usage.outputTokens ?? 0 }
        : undefined;
    deps.journal.info('maintenance', `profile review: ${String(promotedIds.length)} promoted, ${String(consumed)} candidate(s) consumed`
        + `${expired > 0 ? `, ${String(expired)} expired` : ''}`, {
        ran: true,
        expired,
        candidates: candidates.length,
        promoted: promotedIds.length,
        promotedIds,
        consumed,
        rejected: rejected.length,
        ...usage === undefined ? {} : { usage },
    });
    return { expired, ran: true, attempted: true, promoted: promotedIds.length, consumed };
}
