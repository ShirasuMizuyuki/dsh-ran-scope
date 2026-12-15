import { memoryContentHash } from "./memory-write.js";
import { LlmDeadlineError, withDeadline } from "./llm-deadline.js";
/**
 * 用于本 tick 的 `memory-sample` 日志行的进程内存采样。
 *
 * 宿主长期运行，上游 MC 曾以这种形态遇到的唯一泄漏类别
 * （0.49.1 #681）是“每次完成的 pass 都保留上一次 pass 及其
 * 完整消息历史”。我们的静态审计（2026-10-15）没有发现此类
 * 保持，因此每个 tick 一次的序列能让未来的回归保持可见：
 * 无需 profiler、无需额外请求，连续数天观察 RSS 上升。
 * 纯函数，方便单元测试精确固定舍入结果。
 */
export function memorySample(usage) {
    const mb = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
    return {
        rssMb: mb(usage.rss),
        heapUsedMb: mb(usage.heapUsed),
        heapTotalMb: mb(usage.heapTotal),
        externalMb: mb(usage.external),
    };
}
/** 每个 tick 归档的 TTL 行数；列表已由 `listExpired` 设置上限。 */
const EXPIRE_BATCH = 200;
/** 每个 tick 判断的未验证行数——每个 tick 一次 LLM 调用。按
 * 观察到的晋升流入量确定（2026-10-09 峰值约 165 行/天）：在 30 分钟
 * 节奏下，旧的 3/tick 把清扫上限限制在 144 行/天——正好是这个天花板
 * 本身。16 在极小的 prompt 体积下（16 × 400 字符
 * 预览）留出了约 6 倍余量。 */
const VERIFY_BATCH = 16;
/** 验证提示中每行的内容预算。 */
const CONTENT_PREVIEW = 400;
/** 输出上限。推理也会计入此上限，重思考的 pass 可能在产出任何文本之前
 * 就耗尽全部预算（实测：8192 在一个 tick 产出零个 delta，在另一个 tick 产出三个裁决）。32768 是
 * 历史学家的上限——同样的下限/上限推理在此适用。 */
const VERIFY_MAX_TOKENS = 32768;
/** 一次验证往返的实际时间预算（上游 MC 的 dreamer 出于同样原因
 * 为每批设置截止时间：永不结束的提供方流不得占用该 lane
 * 唯一的执行槽位）。相对于观察到的调用（几秒）较宽松，
 * 但又足够严格，让挂起的一次落入下一个 tick。 */
const VERIFY_TIMEOUT_MS = 120_000;
/**
 * 每个 tick 在跳过过滤之前，从已读未验证窗口读取的行数。
 *
 * 窗口本身就是 SQL LIMIT（见 memory-write.ts 中的 {@link listMemoriesSql}），
 * 因此模型无法判断的行不得永远占据一个槽位：
 * `skip` 裁决记在 `metadata_json` 中，并在窗口读取之后、
 * 截取 `VERIFY_BATCH` 之前过滤。扫描窗口是批次的 8 倍，
 * 这样现实中连续跳过之后仍能留出一整批有效候选；
 * 无论如何都只是一次廉价的索引读取。
 */
const VERIFY_SCAN = VERIFY_BATCH * 8;
const VERIFY_INSTRUCTION = [
    'You are auditing project memories for a coding agent. For each memory, judge whether it is still true and useful for this project:',
    '- "verified": still accurate and worth keeping.',
    '- "stale": outdated or partly wrong; provide the corrected "content" (same style, self-contained).',
    '- "wrong": plain incorrect or harmful; provide a short "reason".',
    '- "skip": cannot judge from the text alone.',
    'Also score every memory with "importance" (1-100): how load-bearing is it for future sessions? Roughly: 80+ project rules/constraints, 60-79 architecture/config facts, 40-59 routine context, under 40 trivia.',
    'Judge only from general software-engineering plausibility and internal consistency; you have no file access.',
    'Reply with ONLY a JSON object: {"verdicts":[{"id":<number>,"verdict":"verified"|"stale"|"wrong"|"skip","importance"?:number,"content"?:string,"reason"?:string}]}',
].join('\n');
/** 从被截断的裁决数组中抢救完整的 `{...}` 对象。推理
 * 模型在数组中间耗尽输出时，前面的裁决仍然可用；
 * 丢弃整个调用只会让下一个 tick 再次遭遇同样的截断。 */
function salvageObjects(inner) {
    const out = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (inString) {
            if (escaped)
                escaped = false;
            else if (ch === '\\')
                escaped = true;
            else if (ch === '"')
                inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0)
                start = i;
            depth += 1;
            continue;
        }
        if (ch === '}') {
            depth -= 1;
            if (depth === 0 && start >= 0) {
                try {
                    out.push(JSON.parse(inner.slice(start, i + 1)));
                }
                catch { /* 跳过格式错误的对象*/ }
                start = -1;
            }
        }
    }
    return out;
}
/** 从模型回复中提取第一个 JSON 对象（容忍散文和围栏）。 */
function parseVerdicts(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start)
        return [];
    const slice = text.slice(start, end + 1);
    let parsed;
    try {
        parsed = JSON.parse(slice);
    }
    catch {
        const arrayStart = slice.indexOf('[');
        if (arrayStart < 0)
            return [];
        parsed = { verdicts: salvageObjects(slice.slice(arrayStart + 1)) };
    }
    const verdicts = parsed.verdicts;
    if (!Array.isArray(verdicts))
        return [];
    const out = [];
    for (const item of verdicts) {
        const row = item;
        if (typeof row.id !== 'number' || typeof row.verdict !== 'string')
            continue;
        out.push({
            id: row.id,
            verdict: row.verdict,
            ...(typeof row.importance === 'number' && Number.isFinite(row.importance) ? { importance: row.importance } : {}),
            ...(typeof row.content === 'string' && row.content.trim().length > 0 ? { content: row.content.trim() } : {}),
            ...(typeof row.reason === 'string' && row.reason.trim().length > 0 ? { reason: row.reason.trim() } : {}),
        });
    }
    return out;
}
/** 一次 LLM 往返。返回原始文本，或返回没有产出文本的原因——
 * 原因会写入日志（一句干巴巴的 "verify call failed" 曾掩盖了六次实时 tick
 * 的根本原因）。流报告用量样本时会一并携带：
 * 它就是巡逻监视的 dream token 锚点。 */
async function collectText(llm, deps, userPrompt) {
    const budgetMs = deps.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS;
    try {
        return await withDeadline(async (signal) => {
            const byIndex = new Map();
            let truncated = false;
            let usage;
            const chunks = llm.stream({
                provider: deps.route.provider,
                model: deps.route.model,
                // DSH llm 接缝接收的是内容块，而不是裸字符串（宿主
                // 调用 content.some(...)——传字符串会抛出 "content.some is not a
                // function"，并在每个 tick 静默失败）。
                messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
                maxTokens: VERIFY_MAX_TOKENS,
                sessionId: deps.sessionId,
                purpose: 'compaction',
                signal,
            });
            for await (const raw of chunks) {
                const chunk = raw;
                if (chunk.type === 'text-delta' && typeof chunk.index === 'number' && typeof chunk.text === 'string') {
                    byIndex.set(chunk.index, (byIndex.get(chunk.index) ?? '') + chunk.text);
                }
                else if (chunk.type === 'usage') {
                    // 与历史学家的收集器相同：保留数值字段。
                    const reported = raw.usage;
                    const numeric = {};
                    for (const [key, value] of Object.entries(reported ?? {})) {
                        if (typeof value === 'number')
                            numeric[key] = value;
                    }
                    usage = numeric;
                }
                else if (chunk.type === 'finish') {
                    // 与历史学家的收集器相同的终止原因语义：
                    // error/aborted 以失败详情失败。max-tokens 在这里
                    // 不是致命的：裁决列表是扁平 JSON 数组，所以在上限
                    // 之前产出的任何对象仍然值得入账（MC 的 "a timed-out
                    // batch banks what it verified"）；没有裁决的行保持
                    // 未验证，稍后的 tick 会重试。
                    const reason = raw.reason;
                    if (reason !== undefined && (reason.kind === 'error' || reason.kind === 'aborted')) {
                        const detail = reason.failure?.message ?? reason.failure?.code;
                        return { ok: false, why: `stream finished (${reason.kind})${detail === undefined ? '' : `: ${detail}`}` };
                    }
                    if (reason?.kind === 'max-tokens')
                        truncated = true;
                }
            }
            const text = [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join('');
            if (text.length === 0) {
                return { ok: false, why: truncated ? 'stream hit max-tokens with no text' : 'stream produced no text deltas' };
            }
            return { ok: true, text, truncated, ...(usage === undefined ? {} : { usage }) };
        }, budgetMs);
    }
    catch (error) {
        // 预算耗尽会像其他失败调用一样报告（由
        // 调用方记日志，下个 tick 重试）——重点在于它确实会被报告。
        return { ok: false, why: error instanceof LlmDeadlineError ? `deadline ${error.message}` : error instanceof Error ? error.message : String(error) };
    }
}
function renderRow(row, nowMs) {
    const ageDays = Math.max(0, Math.round((nowMs - row.createdAt) / 86_400_000));
    const content = row.content.length > CONTENT_PREVIEW ? row.content.slice(0, CONTENT_PREVIEW) + '…' : row.content;
    return `- id ${String(row.id)} [${row.category}] (age ${String(ageDays)}d): ${content.replace(/\s+/g, ' ')}`;
}
/** 运行一个维护 tick。永不抛出——每个失败都会写入日志。 */
export async function runMaintenanceTick(deps) {
    const now = (deps.now ?? Date.now)();
    const writer = deps.writer;
    const identity = deps.identity;
    const tally = { expired: 0, verified: 0, updated: 0, archived: 0, verifyRan: false };
    if (!writer || !identity)
        return { ...tally, reason: 'writer-unavailable' };
    if (writer.status.readOnly === true)
        return { ...tally, reason: 'read-only' };
    // 1) TTL 过期——归档是契约动作，所以变更日志和
    //    权限守卫在批量维护中仍保持权威。
    for (const id of writer.listExpired(identity, now, EXPIRE_BATCH)) {
        const result = writer.archiveMemory({ identity, id, reason: 'ttl-expired' });
        if (result.ok)
            tally.expired += 1;
    }
    // 2) 验证——仅使用已配置路由，否则不做（没有可继承的会话）。
    if (!deps.llm || !deps.route) {
        const pool = writer.stats(identity).unverified;
        deps.journal.info('maintenance', `maintenance: expired ${String(tally.expired)} (verify off: no llm route; pool ${String(pool)})`, {
            expired: tally.expired,
            poolUnverified: pool,
            verify: 'off',
        });
        return { ...tally };
    }
    // 未验证过滤在 SQL 中执行（在 limit 之前）：如果过滤固定的
    // 渲染窗口，清扫会在前几行被验证后卡住，
    // 因为验证刻意不改 `updated_at`，
    // 那些行会一直占着窗口槽位。复现（seen_count ≥ 2）会插队
    // ——见 listMemoriesSql。
    //
    // 第二道防卡死守卫（2026-11-11）：`skip` 裁决（"仅凭
    // 文本无法判断"）过去不留任何痕迹，所以同一批行每个 tick
    // 都会被再次询问——如果有 ≥ VERIFY_BATCH 行像这样，清扫就会
    // 永远打转，而每个 tick 都在为一次 LLM 调用付费。现在裁决会记在
    // `metadata_json` 中（按内容哈希），已记住的行会在这里被跳过。
    // 哈希是与当前内容比较的，所以任何编辑（一次
    // `stale` 重写、人工编辑、重新晋升）都会自动让该行回到
    // 候选池中。
    const window = writer.listMemories(identity, { limit: VERIFY_SCAN, now, unverifiedOnly: true });
    const skipHashes = window.length === 0
        ? undefined
        : writer.verifySkipHashes(identity, window.map(row => row.id));
    const candidates = [];
    let rememberedSkips = 0;
    for (const row of window) {
        if (skipHashes?.get(row.id) === memoryContentHash(row.content)) {
            rememberedSkips += 1;
            continue;
        }
        candidates.push(row);
        if (candidates.length === VERIFY_BATCH)
            break;
    }
    if (candidates.length === 0) {
        deps.journal.info('maintenance', `maintenance: expired ${String(tally.expired)} (nothing to verify)`, {
            expired: tally.expired,
            poolUnverified: 0,
            ...rememberedSkips === 0 ? {} : { rememberedSkips },
            verify: 'idle',
        });
        return { ...tally };
    }
    const prompt = VERIFY_INSTRUCTION
        + '\n\nProject identity: ' + identity + '\nMemories:\n'
        + candidates.map(row => renderRow(row, now)).join('\n');
    const call = await collectText(deps.llm, deps, prompt);
    if (!call.ok) {
        deps.journal.warn('maintenance', `maintenance: verify call failed (retried next tick): ${call.why}`, {
            candidates: candidates.length,
            why: call.why,
            route: `${deps.route.provider}/${deps.route.model}`,
            verify: 'failed',
        });
        return { ...tally, reason: 'llm-failed' };
    }
    const text = call.text;
    const verdicts = parseVerdicts(text);
    // Dream token 锚点：与历史学家入账的
    // {inputTokens,outputTokens} 形态相同，mc-report 因此能一致地解析两条 lane。
    const usage = call.usage !== undefined
        ? { inputTokens: call.usage.inputTokens ?? 0, outputTokens: call.usage.outputTokens ?? 0 }
        : undefined;
    const verifiedIds = [];
    const scored = [];
    const lagMs = [];
    const known = new Map(candidates.map(row => [row.id, row]));
    let skipped = 0;
    for (const verdict of verdicts) {
        const row = known.get(verdict.id);
        if (row === undefined)
            continue;
        // 分数与裁决方向无关——只要模型给出了分数
        // 就入账；classifyMemories 会自行过滤已归档/外来行。
        if (verdict.importance !== undefined)
            scored.push({ id: verdict.id, importance: verdict.importance });
        if (verdict.verdict === 'verified') {
            verifiedIds.push(verdict.id);
            lagMs.push(now - row.createdAt);
        }
        else if (verdict.verdict === 'stale' && verdict.content !== undefined) {
            const result = writer.updateMemory({ identity, id: verdict.id, content: verdict.content });
            if (result.ok) {
                tally.updated += 1;
                lagMs.push(now - row.createdAt);
            }
        }
        else if (verdict.verdict === 'wrong') {
            const result = writer.archiveMemory({ identity, id: verdict.id, reason: 'verify-wrong' });
            if (result.ok) {
                tally.archived += 1;
                lagMs.push(now - row.createdAt);
            }
        }
        else if (verdict.verdict === 'skip') {
            skipped += 1;
            // 记住它（只改元数据，不改状态：skip 仍是不确定）。
            // 以内容哈希为键，这样之后的编辑会重新打开该行。
            writer.recordVerifySkip({
                identity,
                id: verdict.id,
                contentHash: memoryContentHash(row.content),
                at: now,
            });
        }
    }
    if (verifiedIds.length > 0)
        tally.verified += writer.markVerified(identity, verifiedIds, now);
    // 分类评分搭乘同一次裁决往返（MC 的 classify 切片）：
    // 只改元数据，在内容裁决之后应用，这样 stale 重写会
    // 按其修正后的文本评分，而已归档行会通过状态子句
    // 自行过滤。喂给 m[0] 的重要性排名（记忆选择顺序）。
    const scoredApplied = scored.length > 0 ? writer.classifyMemories(identity, scored, now) : 0;
    tally.verifyRan = true;
    // 记忆 lane 的遥测锚点（mc-report 聚合这些）：
    // 验证滞后时间和未验证池大小是阶段触发
    // 线，错误率来自已归档数/裁决数。
    const lagHours = lagMs.map(ms => ms / 3_600_000);
    const lagMaxH = lagHours.length > 0 ? Math.max(...lagHours) : undefined;
    const lagAvgH = lagHours.length > 0 ? lagHours.reduce((sum, value) => sum + value, 0) / lagHours.length : undefined;
    const round1 = (value) => Math.round(value * 10) / 10;
    const pool = writer.stats(identity).unverified;
    deps.journal.info('maintenance', `maintenance: expired ${String(tally.expired)} · verified ${String(tally.verified)}`
        + ` · updated ${String(tally.updated)} · archived ${String(tally.archived)}`
        + ` · scored ${String(scoredApplied)} · pool ${String(pool)}`
        + (usage !== undefined ? ` · tokens ${String(usage.inputTokens)}/${String(usage.outputTokens)}` : '')
        + (call.truncated ? ` (truncated: banked ${String(verdicts.length)}/${String(candidates.length)} verdicts)` : ''), {
        expired: tally.expired,
        verified: tally.verified,
        updated: tally.updated,
        archived: tally.archived,
        scored: scoredApplied,
        skipped,
        candidates: candidates.length,
        verdicts: verdicts.length,
        poolUnverified: pool,
        verify: 'ran',
        ...rememberedSkips === 0 ? {} : { rememberedSkips },
        ...(usage !== undefined ? { usage } : {}),
        ...(lagMaxH !== undefined ? { lagMaxH: round1(lagMaxH) } : {}),
        ...(lagAvgH !== undefined ? { lagAvgH: round1(lagAvgH) } : {}),
        ...call.truncated ? { truncated: true } : {},
        route: `${deps.route.provider}/${deps.route.model}`,
    });
    return { ...tally };
}
