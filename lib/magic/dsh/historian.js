/**
 * 历史学家——local-context-cost 的摘要器，转化为一个持久化的
 * 隔间（compartment），而不是带内检查点。
 *
 * 完整保留 local-context-cost 的纪律：
 *  - 从一次处理过程的视角看，历史学家是一种无模型变换：
 *    它的 LLM 调用在带外运行，只写入一条存储行；不会因为它在传输层发生
 *    任何改变（发布是另一个独立的、会触发 busting 的过程）；
 *  - 它从上下文的前端消化一段连续区间，绝不触及受保护的尾部，也绝不
 *    选取会破坏工具调用配对关系的区间；
 *  - 只有当可选取的区间值得一次调用时才触发（local-context-cost 的
 *    触发预算：窗口的 5%，限制在 5k–50k token 之间）；
 *  - 失败或无效的响应不会改变任何东西（fail closed，只做一次修复尝试）。
 *
 * 与 local-context-cost 存在有意为之且有文档记录的差异：四个细节层级
 * 在一次调用中产出（MC 的阶梯是跨调用累积的），而 token 估算使用
 * chars/4 而非真正的分词器。
*/
import { estimateTokens, HistorianOutputError, parseHistorianOutput, } from "../core/compartments.js";
import { REFERENCE_ANCHORS } from "../core/reference-seeds.js";
import { errText } from "../core/types.js";
import { spanRequestMessages } from "./seams.js";
/**
 * 历史学家默认的实际耗时预算，仅作为运行时保护，用于尚不包含
 * `policy.historianTimeoutMs` 的策略对象（核心策略表现在始终带有该字段；
 * 参见 `DEFAULT_POLICY`）。
*/
export const DEFAULT_HISTORIAN_TIMEOUT_MS = 120_000;
/**
 * 本次运行超出了实际耗时预算。与 provider 失败区分开，这样
 * 日志就能说明*为什么*没有存储任何内容。
*/
export class HistorianTimeoutError extends Error {
    timeoutMs;
    constructor(timeoutMs) {
        super(`historian call timed out after ${String(timeoutMs)}ms`);
        this.timeoutMs = timeoutMs;
        this.name = 'HistorianTimeoutError';
    }
}
/**
 * provider 在 JSON 契约完成之前就触达了输出 token 上限而停止。
 * 在生产环境中以 `historianMaxTokens: 2048` 观测到：模型把部分预算
 * 花在推理上，摘要始终没有闭合，导致每次运行都失败，从未存储任何
 * 隔间（因此也从未存储任何事实）。
 *
 * 以提升后的上限重试一次——与传输错误不同，请求本身是有效的，
 * 只是答案太长了。
*/
export class HistorianTruncatedError extends Error {
    maxTokens;
    partialChars;
    providerDetail;
    constructor(maxTokens, 
    /** 触达上限时已经流式输出的字符数——0 表示全部
     * 预算都花在了推理上，较大的值表示 JSON 契约本身太长。 */
    partialChars = 0, 
    /** provider 自身的终止消息，保存在失败行中。 */
    providerDetail) {
        super(`historian call truncated at the ${String(maxTokens)}-token output cap `
            + `(incomplete digest, ${String(partialChars)} chars streamed)`
            + (providerDetail === undefined ? '' : `; provider: ${providerDetail}`));
        this.maxTokens = maxTokens;
        this.partialChars = partialChars;
        this.providerDetail = providerDetail;
        this.name = 'HistorianTruncatedError';
    }
}
/**
 * 四层 JSON 契约无法可靠闭合的输出上限下限。
 * 配置的 `historianMaxTokens` 低于此下限时会被提升至该值（并且该提升
 * 会记入日志），因为更小的上限必然导致截断，而不是一种偏好。上限
 * 与最大有效答案相匹配，并使单次尝试保持在默认实际耗时预算之内。
*/
export const HISTORIAN_MIN_OUTPUT_TOKENS = 8_192;
/** 单次历史学家回答的硬性上限。 */
export const HISTORIAN_MAX_OUTPUT_TOKENS = 32_768;
/**
 * local-context-cost 的触发预算：可选取的区间必须超过上下文窗口的 5%，
 * 且限制在 [5k, 50k] token 范围内，才值得发起一次调用。
*/
export function historianTriggerBudget(contextWindow, assumedWindow, minBudgetTokens = 5_000) {
    const window = contextWindow === undefined || contextWindow <= 0 ? assumedWindow : contextWindow;
    const floor = Math.max(1, minBudgetTokens);
    return Math.max(floor, Math.min(50_000, Math.round(window * 0.05)));
}
/** 文本以回收标记开头的节点（占位符，或内联携带摘要的手动
 * 检查点）不含值得消化的内容。 */
const SKIPPABLE_PLACEHOLDER = /^\[(?:dropped|compacted|checkpoint) §/;
/**
 * 选择最旧的连续可选取区间。
 *
 * 跳过：系统头部、组合后的基线节点（我们自己的合成节点）、
 * 已被隔间覆盖的任何内容，以及空的回收占位符。该区间绝不触及
 * 最新的 `protectedNodes` 个表面节点，并且其两端都会被拉齐到工具配对
 * 边界：绝不以工具结果开头（其 assistant tool-call 位于区间之前），
 * 也绝不以工具结果或请求了工具的 assistant 结尾（其结果落在区间之外）。
 * 任一违规都会使辅助请求在使用工具类 provider 时结构无效，这些 provider
 * 会在历史学家产出任何内容之前就拒绝请求。
*/
/** 当节点无法把内容带入历史学家重放时为真。 */
export function isHistorianSkippableNode(node, covered, baselineNodeSeq) {
    return node.role === 'system'
        || node.seq === baselineNodeSeq
        || covered.has(node.seq)
        || node.isPlaceholder
        || SKIPPABLE_PLACEHOLDER.test(node.text.trim())
        || !node.hasText;
}
/**
 * 对候选区间应用历史学家的头部/尾部工具配对规则。
 *
 * `tool` 节点绝不能开启重放：它的 assistant tool-call 在表面中位于其之前，
 * 因此以它开头会发送一个孤立的 `tool_result`，严格的 provider 会在历史学家
 * 看到任何 token 之前拒绝请求。区间也绝不以 `tool` 结果或请求了工具的
 * assistant 结尾。自动范围扫描和 `/ctx-wrapup` 共用这套规则。
*/
export function historianSpanBounds(input) {
    const { nodes } = input;
    let start = Math.max(0, Math.min(input.start, nodes.length));
    let cut = Math.max(start, Math.min(input.cut, nodes.length));
    while (start < cut && isHistorianSkippableNode(nodes[start], input.covered, input.baselineNodeSeq))
        start += 1;
    while (start < cut && nodes[start].role === 'tool')
        start += 1;
    if (start >= cut)
        return undefined;
    for (;;) {
        while (cut > start && nodes[cut]?.role === 'tool')
            cut -= 1;
        if (cut > start && nodes[cut - 1]?.hasToolCalls === true) {
            cut -= 1;
            continue;
        }
        break;
    }
    if (cut <= start)
        return undefined;
    return { start, cut };
}
export function selectHistorianRange(input) {
    const { nodes } = input;
    const candidateCut = Math.max(0, nodes.length - Math.max(0, input.protectedNodes));
    const bounds = historianSpanBounds({
        nodes,
        start: 0,
        cut: candidateCut,
        covered: input.covered,
        ...input.baselineNodeSeq === undefined ? {} : { baselineNodeSeq: input.baselineNodeSeq },
    });
    if (bounds === undefined)
        return undefined;
    const slice = nodes.slice(bounds.start, bounds.cut);
    if (slice.length < Math.max(1, input.minNodes))
        return undefined;
    const tokens = slice.reduce((total, node) => total + estimateTokens(node.text), 0);
    if (tokens <= 0)
        return undefined;
    return { nodes: slice, tokens };
}
/** 历史学家必须返回的 JSON 契约（由 parseHistorianOutput 校验）。 */
export const HISTORIAN_INSTRUCTION = [
    'You are now acting as the HISTORIAN for this coding assistant.',
    'Condense the conversation ABOVE into durable context for a model that will continue this work after the span is removed from its context window.',
    '',
    'Return ONLY one JSON object, no prose, no code fences, with exactly this shape:',
    '{',
    '  "summary": { "p1": "...", "p2": "...", "p3": "...", "p4": "..." },',
    '  "importance": 0,',
    '  "facts": [{ "category": "CONSTRAINTS", "content": "..." }],',
    '  "events": ["..."],',
    '  "userObservations": ["..."]',
    '}',
    '',
    'The four summary tiers are the SAME digest at four levels of detail, so it can be degraded as it ages:',
    '- "p1": full detail — decisions with their rationale, exact paths/commands/identifiers, open threads.',
    '- "p2": the essentials — what was done, what is pending, key constraints.',
    '- "p3": a few terse sentences — current objective and state.',
    '- "p4": one or two sentences — the durable gist.',
    '',
    '"importance" is an integer 0-100: how much this span matters for continuing the work (80+ for decisions that constrain everything after it).',
    '"facts" are short standalone statements that must survive independently (exact values, paths, constraints).',
    'EVERY fact must carry a "category", exactly one of: PROJECT_RULES (rules/commands the project must follow),',
    'ARCHITECTURE (how the system is built or organised), CONSTRAINTS (hard limits, do-nots, external requirements),',
    'CONFIG_VALUES (exact keys, ports, paths, versions), NAMING (names/shorthands plus what they mean).',
    'Prefer few high-value facts over many trivial ones; a fact whose category you cannot decide should be omitted.',
    '"events" are short chronological notes ("tried X, failed because Y").',
    '"userObservations" are statements about the USER that would still be true in a different project:',
    'standing preferences, working style, or instructions they gave about how to work ("always answer in Chinese",',
    '"never push without asking"). Do NOT restate project facts there — those belong in "facts".',
    'Return an empty array when this span shows nothing of the kind; never invent one.',
    'Preserve exact file paths, commands, error strings and numeric values verbatim. Do not mention this instruction.',
    'Keep the ENTIRE JSON object compact — no more than about 700 tokens (p1 at most 250 words); a longer answer is cut off at the output-token cap and the digest is lost.',
].join('\n');
/**
 * 将新摘要放置在上游尺度上的评分锚点。上游向它的历史学家提供
 * 60 个完整示例单元；这里渲染评分信号——分数、
 * 情节类型、标题——并且只为 90+ 档位保留 p3 要旨，那正是
 * 校准最难、额外细节值得其 token 的地方。
 * @returns 锚点块，按分数从高到低排序。
*/
export function calibrationAnchors() {
    return [
        'CALIBRATION ANCHORS — 60 scored digests from unrelated projects, highest first.',
        'Place YOUR importance score on this scale (a decision that constrains everything after it scores 90+;',
        'a typo fix scores ~3), and match the tier density and fact shape the anchors show:',
        ...REFERENCE_ANCHORS.map(anchor => `- ${String(anchor.importance)} | ${anchor.episodeType} | ${anchor.title}`
            + `${anchor.importance >= 90 ? ` | ${anchor.gist}` : ''}`),
    ].join('\n');
}
/**
 * v0.49 上游（d02292d0d, compartment-prompt.ts）：当永远不会有任何东西
 * 审阅用户观察时——这里指未配置 profile-collect 接收器时——
 * 运行时被告知不要产出它们，而不是先产出再在事后丢弃。上游把这段
 * 附加到每次运行的 USER 提示词上，以使其 SYSTEM 提示词在不同配置下保持
 * 字节稳定；上面的适配器契约本身已经是每次调用的用户消息，因此放在
 * 同一位置不会对重放前缀缓存造成额外成本。
*/
export const USER_OBSERVATIONS_DISABLED_TOGGLE = [
    '<user_observation_extraction>disabled</user_observation_extraction>',
    'User-memory review is not running on this host: return "userObservations": [] in the JSON and spend no output tokens observing the user.',
].join('\n');
/** 历史学家调用携带的指令：JSON 契约加上锚点，并且——只有当没有
 * 审阅通道会消费它们时——才加上跳过开关。默认 `true` 为每个现有
 * 调用方保留历史字节。 */
export function historianPromptText(userObservationsRequested = true) {
    const base = `${HISTORIAN_INSTRUCTION}\n\n${calibrationAnchors()}`;
    return userObservationsRequested ? base : `${base}\n\n${USER_OBSERVATIONS_DISABLED_TOGGLE}`;
}
/** 将分块流消费为文本，遵循终止 finish reason。
 *
 * @param maxTokens - 请求携带的上限，用于截断错误。
*/
async function collectText(chunks, maxTokens) {
    const byIndex = new Map();
    let usage;
    // 流的终止原因，如果有到达的话。一个截断
    // 流却没有发送 `finish` 块的 provider 会让它保持未定义——这正是产生
    // 无效 JSON 又没有任何 max-tokens 信号的情形（13:06 实测：JSON
    // 在 3.2KB 处被截断，未归类为截断，烧掉了四次尝试）。
    let finishReason;
    for await (const raw of chunks) {
        const chunk = raw;
        switch (chunk.type) {
            case 'text-delta': {
                const delta = chunk;
                byIndex.set(delta.index, (byIndex.get(delta.index) ?? '') + delta.text);
                break;
            }
            case 'usage': {
                const reported = chunk.usage;
                const numeric = {};
                for (const [key, value] of Object.entries(reported)) {
                    if (typeof value === 'number')
                        numeric[key] = value;
                }
                usage = numeric;
                break;
            }
            case 'finish': {
                const reason = chunk.reason;
                finishReason = reason.kind;
                if (reason.kind === 'error' || reason.kind === 'aborted') {
                    // 宿主会把 provider 抛出的异常转成终止错误块；
                    // 错误码保留在 `reason.failure.code` 上，而不在抛出的 Error 上。
                    if (isOutputLimitCode(reason.failure?.code)) {
                        throw new HistorianTruncatedError(maxTokens, 0, reason.failure?.message);
                    }
                    throw new Error(`historian call failed: ${reason.failure?.message ?? reason.kind}`);
                }
                if (reason.kind === 'max-tokens') {
                    const partial = [...byIndex.entries()]
                        .sort(([a], [b]) => a - b)
                        .map(([, value]) => value)
                        .join('');
                    throw new HistorianTruncatedError(maxTokens, partial.length);
                }
                break;
            }
            default:
                break;
        }
    }
    const text = [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join('');
    return { text, ...usage === undefined ? {} : { usage }, ...finishReason === undefined ? {} : { finishReason } };
}
/**
 * 正在运行的历史学家任务，每个会话一个：local-context-cost 从不为
 * 一个会话运行两个历史学家。关键在值（而不仅是一个标志）——
 * 强制档位和 provider 溢出路径可以等待正在运行的摘要
 * （`historianInFlight`），而不是在一个隔间几秒后就要落地时丢弃工具结果
 * （来自 mon3stera 的 local-context-cost `engine.inFlight` 的 ready-bank 模式）。
*/
const inFlight = new Map();
/** 某个会话中正在运行的历史学家任务（若有）。 */
export function historianInFlight(sessionId) {
    return inFlight.get(sessionId);
}
/**
 * provider 可能在宿主发出 `finish` 块之前就拒绝一次空的、受 token 限制的
 * 补全（在 commandcode 上测得：`OUTPUT_TOKEN_LIMIT`）。当异常直接
 * 传到我们这里时，错误码在 Error 上；当宿主先捕获适配器的抛出时，
 * 错误码在 `finish.reason.failure.code` 上。两条路径都必须归化为截断，
 * 否则设计的提升上限重试就永远不会触发。
*/
function isOutputLimitCode(code) {
    return code === 'OUTPUT_TOKEN_LIMIT';
}
function isOutputLimitFailure(error) {
    return error instanceof Error && isOutputLimitCode(error.code);
}
/**
 * 一次尝试的流，受本次运行剩余实际耗时预算的约束。
 *
 * 有意双重执行预算：abort 信号通知配合的 provider 流停止（从而释放
 * socket），而 `Promise.race` 即使在接缝完全忽略信号时也会拒绝。没有
 * 这个 race，一个 `llm.stream()` 永不落定的宿主会让该运行——以及会话的
 * `inFlight` 槽位——永远挂起，这正是它防范的“开始后没有终止事件”故障。
*/
async function collectAttempt(deps, options, budgetMs, outerSignal) {
    const controller = new AbortController();
    const relayAbort = () => controller.abort(outerSignal?.reason);
    if (outerSignal !== undefined) {
        if (outerSignal.aborted)
            relayAbort();
        else
            outerSignal.addEventListener('abort', relayAbort, { once: true });
    }
    let timer;
    const expiry = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new HistorianTimeoutError(budgetMs));
        }, budgetMs);
        timer.unref?.();
    });
    try {
        try {
            return await Promise.race([
                collectText(deps.llm.stream({ ...options, signal: controller.signal }), options.maxTokens),
                expiry,
            ]);
        }
        catch (error) {
            // 将 provider 在 finish 之前的 token 上限拒绝规范化为
            // 截断路径，这样下一次尝试会把上限翻倍并请求
            // 更短的 JSON 对象。
            if (isOutputLimitFailure(error)) {
                throw new HistorianTruncatedError(options.maxTokens, 0, error instanceof Error ? error.message : String(error));
            }
            throw error;
        }
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
        outerSignal?.removeEventListener('abort', relayAbort);
    }
}
/**
 * 在单次运行的所有调用之间按数字键累计。provider 用它自己的键名
 * 报告用量（`inputTokens`/`outputTokens` 是常见的宿主形态），
 * 而分块运行会发起多次调用——所以 done 行按 provider 报告的键原样
 * 携带各键合计值（不对语义做猜测）。从未产出用量块的尝试
 * （超时、传输错误）不贡献任何内容：它们的成本已经体现在 `attempts` 中。
*/
function addUsage(total, reported) {
    if (reported === undefined)
        return total;
    const merged = { ...total };
    for (const [key, value] of Object.entries(reported)) {
        if (typeof value === 'number' && Number.isFinite(value))
            merged[key] = (merged[key] ?? 0) + value;
    }
    return merged;
}
/** 以日志的词汇说明历史学家运行为何没有产出摘要。 */
function classifyFailure(error) {
    if (error instanceof HistorianTimeoutError)
        return 'timeout';
    if (error instanceof HistorianTruncatedError)
        return 'max-tokens';
    if (error instanceof HistorianOutputError)
        return 'invalid-output';
    if (error instanceof Error && error.name === 'AbortError')
        return 'aborted';
    return 'stream-error';
}
/**
 * 单次尝试携带的上限：遵循下限的上限，重试时翻倍，并
 * 限制在封顶值（`HISTORIAN_MAX_OUTPUT_TOKENS`，除非策略
 * 带有显式的 `historianMaxTokensCeiling`）。
*/
function attemptOutputCap(effective, attempt, ceiling = HISTORIAN_MAX_OUTPUT_TOKENS) {
    return Math.min(ceiling, effective * 2 ** attempt);
}
/**
 * 重试封顶值，采取防御性读取：`historianMaxTokensCeiling` 是
 * 可选策略键，因此该适配器在有或没有 Config
 * 条目时都能工作。封顶值不允许低于第一次尝试的上限。
*/
function retryCeiling(policy, effective) {
    const configured = policy.historianMaxTokensCeiling;
    const ceiling = Math.min(HISTORIAN_MAX_OUTPUT_TOKENS, typeof configured === 'number' && Number.isFinite(configured) && configured > 0
        ? configured
        : HISTORIAN_MAX_OUTPUT_TOKENS);
    return Math.max(effective, ceiling);
}
/**
 * 将超大的区间拆成约 `chunkTokens` token 的连续块
 * （绝不拆分节点，最多 4 块，且仅当区间至少有 4 个节点时——
 * 更小的区间和以前一样在一次调用中消化）。
*/
export function planChunkSpans(nodes, spanTokens, chunkTokens) {
    if (chunkTokens === undefined || chunkTokens <= 0 || spanTokens <= chunkTokens || nodes.length < 4) {
        return [nodes];
    }
    const count = Math.min(4, Math.max(2, Math.ceil(spanTokens / chunkTokens)));
    const target = Math.ceil(spanTokens / count);
    const groups = [];
    let current = [];
    let acc = 0;
    for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index];
        current.push(node);
        acc += Math.max(1, Math.ceil(node.text.length / 4));
        if (acc < target || groups.length >= count - 1)
            continue;
        // 分块边界上的 TOOL-PAIRING，而不仅是上面扫描所守护的区间边界：
        // 一个块不得以工具结果开头（其 assistant tool-call
        // 会落在前一个块中），也不得以请求了工具的 assistant
        // 结尾（其结果会落入下一个块）。provider
        // 拒绝这两种情况（`host: packages/core/session/src/repair.ts:164`: "providers
        // reject dangling assistant calls"），而真实故障正是这种形态——一个
        // 分块运行，其第二次调用以工具结果开头，返回了 400
        // "tool_result ... must have a corresponding tool_use block in the previous
        // message"。等待下一个安全边界会让目标近似：
        // 块数是一个上限，不是承诺。
        const next = nodes[index + 1];
        if (next === undefined || next.role === 'tool' || node.hasToolCalls)
            continue;
        groups.push(current);
        current = [];
        acc = 0;
    }
    if (current.length > 0)
        groups.push(current);
    return groups.length > 0 ? groups : [nodes];
}
/** 合并步骤的契约：从部分摘要产出一个最终 JSON 对象。 */
export const HISTORIAN_MERGE_INSTRUCTION = [
    'You are the HISTORIAN merging PARTIAL digests of ONE long span into the final single JSON object.',
    'Return ONLY one JSON object with exactly the same shape: summary {p1,p2,p3,p4}, importance, facts [{category,content}], events.',
    'Merge and deduplicate the partials; keep the most durable facts; preserve exact paths, commands and error strings verbatim.',
    'p1 at most 250 words; the other tiers one or two sentences each; at most about 700 tokens overall.',
].join('\n');
/**
 * 对一个区间运行历史学家的辅助调用并返回已校验的
 * 摘要，但不存储它（手动/检查点路径负责结果）。
 *
 * `start` 事件之后的每个出口都恰好写入一个终止事件：
 * 校验通过的摘要写 `done`，其他所有结果写 `failed`（附带 `reason`、`durationMs`、
 * `attempts`）。两次修复尝试共用一个实际耗时预算，
 * 这样运行时长不会超过 `timeoutMs`。
*/
export async function callHistorian(deps, input) {
    const route = deps.route ?? input.route;
    if (route === undefined || route.provider.length === 0 || route.model.length === 0) {
        throw new Error('no routed provider/model available for the historian call');
    }
    const reasoningEffort = route.reasoningEffort?.trim() === '' ? undefined : route.reasoningEffort?.trim();
    const trigger = input.trigger ?? 'automatic';
    const spanTokens = input.nodes.reduce((total, node) => total + Math.max(1, Math.ceil(node.text.length / 4)), 0);
    const clock = deps.now ?? Date.now;
    const startedAt = clock();
    const timeoutMs = deps.timeoutMs ?? deps.policy.historianTimeoutMs ?? DEFAULT_HISTORIAN_TIMEOUT_MS;
    // 低于契约下限的上限必然导致截断，而不是一种
    // 偏好：生产故障是 `historianMaxTokens: 2048`，模型
    // 在 JSON 闭合之前就把这些预算花在了推理上。
    const configuredMaxTokens = deps.policy.historianMaxTokens;
    const effectiveMaxTokens = Math.min(HISTORIAN_MAX_OUTPUT_TOKENS, Math.max(HISTORIAN_MIN_OUTPUT_TOKENS, configuredMaxTokens));
    const ceiling = retryCeiling(deps.policy, effectiveMaxTokens);
    // 所有可能抛出的操作都在 `start` 行之前准备好。该不变量
    // 是“没有行，或者 `start` + 恰好一个终止兄弟行”，而准备
    // 阶段的失败（例如在 `spanRequestMessages` 内部抛出的会话存储）
    // 绝不能让 `start` 缺少终止事件。
    const coveredSeqs = input.nodes.map(node => node.seq);
    const chunks = planChunkSpans(input.nodes, spanTokens, input.chunkTokens);
    const merging = chunks.length > 1;
    const plannedCalls = chunks.length + (merging ? 1 : 0);
    // D3：运行预算随调用次数扩展（单次调用的尝试共享
    // 它），封顶为 MC 的 600 秒历史学家实际耗时。额外的槽位
    // 为合并调用预留预算——实测（17:50 超时）：四个
    // 带重试的块花掉了 4×180 秒预算中的约 5.9 分钟，留给
    // 合并 129 秒，而合并超时了。
    const deadline = startedAt + Math.min(600_000, timeoutMs * plannedCalls + (merging ? timeoutMs : 0));
    const spanSeqsOf = (call) => chunks[Math.min(call, chunks.length - 1)].map(node => node.seq);
    const replayOf = (call) => {
        const seqs = spanSeqsOf(call);
        return spanRequestMessages(input.session, input.systemSeq === undefined ? seqs : [input.systemSeq, ...seqs]);
    };
    // d02292d0d：只有当某个接收器已就绪要消费
    // 观察时才会请求它们；否则每次调用的指令会说明这一点（见开关）。
    const userObservationsRequested = deps.profileCollect !== undefined;
    const baseMessages = [
        ...replayOf(0),
        { role: 'user', content: [{ type: 'text', text: historianPromptText(userObservationsRequested) }] },
    ];
    const baseData = {
        trigger,
        nodes: input.nodes.length,
        tokens: spanTokens,
        route: `${route.provider}/${route.model}`,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
        maxTokens: effectiveMaxTokens,
        ...effectiveMaxTokens === configuredMaxTokens ? {} : { configuredMaxTokens },
        timeoutMs,
        ...merging ? { chunks: chunks.length } : {},
    };
    deps.journal?.info('historian', `historian ${trigger} run started over ${String(input.nodes.length)} nodes${merging ? ` in ${String(chunks.length)} chunks` : ''}`, {
        phase: 'start',
        trigger,
        nodes: input.nodes.length,
        tokens: spanTokens,
        route: `${route.provider}/${route.model}`,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
        maxTokens: effectiveMaxTokens,
        ...effectiveMaxTokens === configuredMaxTokens ? {} : { configuredMaxTokens },
        timeoutMs,
        ...merging ? { chunks: chunks.length } : {},
    }, input.sessionId);
    let terminal = false;
    let attempts = 0;
    let failure;
    // 最后一次尝试的流实际做了什么：它的终止原因（未定义
    // 于 provider 从未发送 finish 块时）以及多少字符
    // 成功输出。两者都落在无效输出行上，这样被截断的流
    // 就能与模型单纯写出了坏 JSON 区分开来。
    let lastFinish;
    let lastText = '';
    /** 本次运行成功调用的按键盘名用量合计（日志观察到的成本）。 */
    let usageTotal;
    /** 各次尝试依次携带的输出上限（是否发生了提升？）。 */
    const attemptCaps = [];
    // 失败应归因到的阶段：随运行推进而更新
    // （'start' → 'chunk 2/4' → 'merge'），这样失败行能说明它死在哪里。
    let stage = 'start';
    try {
        const partials = [];
        let finalDraft;
        let lastCap = effectiveMaxTokens;
        for (let call = 0; call < plannedCalls; call += 1) {
            const isMerge = merging && call === plannedCalls - 1;
            stage = isMerge ? 'merge' : `chunk ${String(call + 1)}/${String(chunks.length)}`;
            if (isMerge) {
                // 合并过程在超时之前是不可见的（17:50 的故障）——
                // 给它和分块一样的每次调用心跳。
                deps.journal?.info('historian', `historian merging ${String(partials.length)} partial digest(s)`, {
                    phase: 'merge',
                    partials: partials.length,
                    ...baseData,
                }, input.sessionId);
            }
            // 有类型标注：没有它的话，嵌套三元表达式会把消息字面量拓宽
            // （`type: 'text'` 变成 `string`），整个数组坍缩为
            // `unknown[]`，随后会被 LLM 接缝拒绝。
            const baseMessagesForCall = isMerge
                ? [
                    {
                        role: 'user',
                        content: [{
                                type: 'text',
                                text: `${HISTORIAN_MERGE_INSTRUCTION}\n\n${partials
                                    .map((partial, index) => `Partial digest ${String(index + 1)}:\n${JSON.stringify(partial)}`)
                                    .join('\n\n')}`,
                            }],
                    },
                ]
                : call === 0
                    ? baseMessages
                    : [
                        ...replayOf(call),
                        { role: 'user', content: [{ type: 'text', text: historianPromptText(userObservationsRequested) }] },
                    ];
            let callDraft;
            for (let attempt = 0; attempt < 2; attempt += 1) {
                attempts += 1;
                const maxTokens = attemptOutputCap(effectiveMaxTokens, attempt, ceiling);
                lastCap = maxTokens;
                attemptCaps.push(maxTokens);
                const truncated = failure instanceof HistorianTruncatedError;
                const messages = attempt === 0
                    ? baseMessagesForCall
                    : [
                        ...baseMessagesForCall,
                        {
                            role: 'user',
                            content: [{
                                    type: 'text',
                                    text: truncated
                                        ? `Your previous response was cut off at the ${String(attemptOutputCap(effectiveMaxTokens, attempt - 1, ceiling))}-token output cap before the JSON closed. `
                                            + 'Return ONLY the JSON object, and keep it far shorter: p1 at most 150 words, the other tiers one or two sentences.'
                                        : `Your previous response was rejected: ${failure?.message ?? 'invalid output'}. `
                                            + 'Return ONLY the JSON object described above.',
                                }],
                        },
                    ];
                const budgetMs = deadline - clock();
                if (budgetMs <= 0)
                    throw new HistorianTimeoutError(timeoutMs);
                try {
                    const collected = await collectAttempt(deps, {
                        provider: route.provider,
                        model: route.model,
                        ...reasoningEffort === undefined ? {} : { reasoningEffort },
                        messages,
                        maxTokens,
                        sessionId: input.sessionId,
                        purpose: 'compaction',
                    }, budgetMs, input.signal);
                    lastFinish = collected.finishReason;
                    lastText = collected.text;
                    if (collected.usage !== undefined)
                        usageTotal = addUsage(usageTotal, collected.usage);
                    const parsed = parseHistorianOutput(collected.text);
                    if (isMerge) {
                        finalDraft = parsed;
                    }
                    else {
                        partials.push(parsed);
                        if (merging) {
                            deps.journal?.info('historian', `historian chunk ${String(call + 1)}/${String(chunks.length)} digested (importance ${String(parsed.importance)})`, {
                                phase: 'chunk',
                                index: call + 1,
                                of: chunks.length,
                                nodes: chunks[call].length,
                                importance: parsed.importance,
                                facts: parsed.facts.length,
                                events: parsed.events.length,
                                attempts,
                            }, input.sessionId);
                        }
                    }
                    callDraft = parsed;
                    break;
                }
                catch (error) {
                    // 截断和被拒绝的摘要是可重试的（一次，以更长的
                    // 上限或修复提示）。provider 或传输故障则不是：
                    // 请求本身已经失败，重试只会让成本加倍。
                    if (!(error instanceof HistorianTruncatedError) && !(error instanceof HistorianOutputError))
                        throw error;
                    failure = error;
                    deps.logger.warn(`magic-context historian: ${merging ? `call ${String(call + 1)}/${String(plannedCalls)} ` : ''}attempt ${String(attempt + 1)} rejected at ${String(maxTokens)} tokens (${failure.message})`);
                }
            }
            if (callDraft === undefined)
                throw failure ?? new Error('historian produced no digest');
        }
        const draft = finalDraft ?? partials[0]
            ?? (() => { throw new Error('historian produced no digest'); })();
        deps.journal?.info('historian', `historian digest ready (importance ${String(draft.importance)}, ${String(input.nodes.length)} nodes)`, {
            phase: 'done',
            ...baseData,
            maxTokens: lastCap,
            importance: draft.importance,
            facts: draft.facts.length,
            events: draft.events.length,
            attempts,
            durationMs: clock() - startedAt,
            // 本次运行观察到的 LLM 成本，按 provider 报告的键名
            // （provider 从未发送用量块时缺省）。
            ...(usageTotal !== undefined ? { usage: usageTotal } : {}),
            // 健康运行时为 'stop'；'none' 表示流在没有任何终止
            // 原因的情况下结束，尽管 JSON 解析成功了（值得注意）。
            finishReason: lastFinish ?? 'none',
        }, input.sessionId);
        terminal = true;
        return draft;
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // 这里修复的不变量：一个没有终止兄弟行的 `start` 行
        // 与卡死的运行无法区分。任何逃出尝试
        // 循环的东西——provider 错误、中止的流、超时、无效摘要
        // 两次——都会恰好一次落在这里。
        if (!terminal) {
            terminal = true;
            deps.journal?.error('historian', `historian run failed (${classifyFailure(error)}): ${reason}`, {
                phase: 'failed',
                ...baseData,
                // 它死在哪里：长分块运行之后的合并是观测到的
                // 故障点（17:50 超时），所以显式指出阶段。
                stage,
                kind: classifyFailure(error),
                reason,
                errorName: error instanceof Error ? error.name : typeof error,
                attempts,
                // 依次尝试过的每个上限：提升过的重试一眼可见
                // （而没有提升的运行就是模型侧截断的线索）。
                attemptCaps,
                durationMs: clock() - startedAt,
                // 截断的实际形态：答案有多少
                // 在到达上限之前成功输出。0 字符 ⇒ 预算花在了推理上；
                // 很长的部分内容 ⇒ 请求的摘要本身太大了。
                ...error instanceof HistorianTruncatedError
                    ? { maxTokens: error.maxTokens, partialChars: error.partialChars }
                    : {},
                // 被拒绝的摘要本身并不说明*为什么*：同样的
                // "invalid JSON" 既可能来自被截断的流，也可能来自话太多的模型。
                // 最后一次尝试的终止原因及其输出长度（再加一段
                // 短尾部）用来在两者之间判断——`finishReason: 'none'` 表示
                // provider 在没有 `finish` 块的情况下关闭了流。
                ...error instanceof HistorianOutputError
                    ? {
                        finishReason: lastFinish ?? 'none',
                        outputChars: lastText.length,
                        // 400，而不是原来的 120：所有实时无效 JSON 故障都终结于
                        // 最后一个字符，而记录的尾部格式良好，这
                        // 意味着缺陷在中间，120 个字符显示不出来。
                        outputTail: lastText.slice(-400),
                    }
                    : {},
            }, input.sessionId);
        }
        deps.logger.warn(`magic-context historian: run failed (${classifyFailure(error)}): ${reason}`);
        throw error;
    }
}
/**
 * #802（上游 e9075bfec）：一次没有发布任何内容的运行不得
 * 在同样的消息上重试——否则后续每一轮都会为同样的失败再次付费。
 * 水印存放在存储的 meta kv 中（无模式变更）：
 * `historian_no_progress:<sessionId>` → `{endSeq, at, kind}`。
 * 自动运行会等到表面上出现一个比失败区间末尾更新的节点；手动路径
 * （`forcedRange`、检查点/重压缩通道）完全绕过该闸门，呼应上游的
 * “接近满员和紧急路径仍然获得一次尝试”。
*/
const NO_PROGRESS_KEY_PREFIX = 'historian_no_progress:';
/** 失败开放：无法读取的记录绝不阻塞运行，而没有 meta 访问权限的
 * 存储替身（测试假对象）会退化为“无水印”。 */
function readHistorianNoProgress(stores, sessionId) {
    try {
        const raw = stores.getMeta(`${NO_PROGRESS_KEY_PREFIX}${sessionId}`);
        if (raw === undefined || raw === '')
            return undefined;
        const parsed = JSON.parse(raw);
        if (typeof parsed.endSeq !== 'number' || typeof parsed.at !== 'number' || typeof parsed.kind !== 'string') {
            return undefined;
        }
        return { endSeq: parsed.endSeq, at: parsed.at, kind: parsed.kind };
    }
    catch {
        return undefined;
    }
}
/** 失败开放：持久化水印失败不得掩盖本次运行的错误。 */
function writeHistorianNoProgress(stores, sessionId, value) {
    try {
        stores.setMeta(`${NO_PROGRESS_KEY_PREFIX}${sessionId}`, JSON.stringify(value));
    }
    catch {
        /* 该闸门是建议性的；存储小故障只会多花一次重试 */
    }
}
function clearHistorianNoProgress(stores, sessionId) {
    try {
        stores.setMeta(`${NO_PROGRESS_KEY_PREFIX}${sessionId}`, '');
    }
    catch {
        /* 同样的失败开放 */
    }
}
/**
 * 为一个会话运行一次历史学家处理。返回已存储的隔间，
 * 没有任何可选取内容时返回 undefined。已经在运行的任务会被加入——
 * 得到同一个最终隔间，绝不发起第二次并发调用。仅对
 * 调用或契约失败抛出（调用方记录并继续）。
*/
export function runHistorian(deps, input) {
    const existing = inFlight.get(input.sessionId);
    if (existing !== undefined)
        return existing;
    const run = runHistorianExclusive(deps, input).finally(() => {
        if (inFlight.get(input.sessionId) === run)
            inFlight.delete(input.sessionId);
    });
    inFlight.set(input.sessionId, run);
    return run;
}
async function runHistorianExclusive(deps, input) {
    // #802：在一次没有任何发布的运行之后，自动运行会等待一个节点
    // 比失败区间的末尾更新，然后才为同一区间再次付费。
    // 手动路径（`forcedRange`）绕过该闸门。
    if (input.forcedRange === undefined) {
        const noProgress = readHistorianNoProgress(deps.stores, input.sessionId);
        const lastNode = input.nodes.length > 0 ? input.nodes[input.nodes.length - 1] : undefined;
        if (noProgress !== undefined && lastNode !== undefined && noProgress.endSeq >= lastNode.seq) {
            deps.journal?.info('historian', 'historian auto-run skipped: the previous run published nothing and no newer message has arrived (#802)', {
                phase: 'no-progress-skip',
                failedEndSeq: noProgress.endSeq,
                lastSeq: lastNode.seq,
                failedAt: noProgress.at,
                kind: noProgress.kind,
            }, input.sessionId);
            return undefined;
        }
    }
    const range = input.forcedRange !== undefined
        ? { nodes: input.forcedRange, tokens: input.forcedRange.reduce((total, node) => total + estimateTokens(node.text), 0) }
        : selectHistorianRange({
            nodes: input.nodes,
            covered: deps.stores.coveredSeqs(input.sessionId),
            ...input.baselineNodeSeq === undefined ? {} : { baselineNodeSeq: input.baselineNodeSeq },
            protectedNodes: deps.policy.historianProtectedNodes,
            minNodes: deps.policy.historianMinNodes,
        });
    if (range === undefined)
        return undefined;
    const budget = historianTriggerBudget(input.contextWindow, deps.policy.historianAssumedWindow, deps.policy.historianMinBudgetTokens);
    if (input.forcedRange === undefined && range.tokens < budget) {
        deps.logger.info(`magic-context historian: eligible span ${String(range.tokens)} tokens is below the ${String(budget)}-token trigger`);
        return undefined;
    }
    const now = deps.now?.() ?? Date.now();
    const first = range.nodes[0];
    const last = range.nodes[range.nodes.length - 1];
    try {
        const draft = await callHistorian(deps, {
            sessionId: input.sessionId,
            session: input.session,
            nodes: range.nodes,
            trigger: input.trigger ?? 'automatic',
            // D1/D3：超大区间会按约 budget-token 的分块消化，并用一次合并
            // 调用；运行预算随块数扩展（封顶 600 秒）。
            chunkTokens: budget,
            ...input.route === undefined ? {} : { route: input.route },
            ...input.signal === undefined ? {} : { signal: input.signal },
            ...input.nodes.find(node => node.role === 'system')?.seq === undefined
                ? {}
                : { systemSeq: input.nodes.find(node => node.role === 'system')?.seq },
        });
        const baselineEpoch = deps.stores.baselineState(input.sessionId)?.epoch ?? 0;
        const compartment = deps.stores.allocateCompartment(input.sessionId, draft, {
            startSeq: first.seq,
            endSeq: last.seq,
            seqs: range.nodes.map(node => node.seq),
            tokens: range.tokens,
        }, baselineEpoch, now);
        // #802：已存储的隔间*就是*进展——释放水印，这样
        // 下一次自动运行会被按它自身的情况评判。
        clearHistorianNoProgress(deps.stores, input.sessionId);
        deps.logger.info(`magic-context historian: compartment §C${String(compartment.compartmentId)}§ stored `
            + `(${String(range.nodes.length)} nodes, ~${String(range.tokens)} tokens, importance ${String(draft.importance)})`);
        // WP5——`user` 域的收集部分。它在隔间
        // 持久化之后运行，因此无法暂存的候选永远不会让摘要付出代价。
        // 不像旁边的推事实流程（它可以从已存储的
        // 事实重试），观察只存在于这份草稿中：如果写入失败它们
        // 就消失了，所以失败会记入日志而不是被吞掉。
        const observations = draft.userObservations ?? [];
        if (deps.profileCollect !== undefined && observations.length > 0) {
            try {
                const staged = deps.profileCollect({
                    sessionId: input.sessionId,
                    observations,
                    compartmentStart: first.seq,
                    compartmentEnd: last.seq,
                });
                deps.journal?.info('historian', `staged ${String(staged?.inserted ?? observations.length)} user observation(s) for review`, {
                    phase: 'profile-collect',
                    compartmentId: compartment.compartmentId,
                    observations: observations.length,
                    ...staged === undefined ? {} : { inserted: staged.inserted, skipped: staged.skipped },
                }, input.sessionId);
            }
            catch (error) {
                deps.journal?.error('error', `user observation staging failed: ${errText(error)}`, {
                    scope: 'profile-collect',
                    compartmentId: compartment.compartmentId,
                    observations: observations.length,
                }, input.sessionId);
            }
        }
        deps.journal?.info('historian', `compartment §C${String(compartment.compartmentId)}§ stored (~${String(range.tokens)} tokens, importance ${String(draft.importance)})`, {
            phase: 'stored',
            compartmentId: compartment.compartmentId,
            nodes: range.nodes.length,
            tokens: range.tokens,
            importance: draft.importance,
            // WP5 可观测性：没有这两个字段，缺失的 profile-collect
            // 行就是有歧义的——“空观察”和“通道未启用”从日志
            // 里看起来一模一样。计数是草稿的原始输出；
            // 启用/关闭标志表示前置步骤处理是否提供了接收器。
            userObservations: observations.length,
            profileCollect: deps.profileCollect === undefined ? 'off' : 'armed',
            coveredStartSeq: first.seq,
            coveredEndSeq: last.seq,
        }, input.sessionId);
        return compartment;
    }
    catch (error) {
        // #802：没有发布任何内容——表面必须增长到超过 `last.seq`
        // 之后，自动通道才会再次为这个区间付费。
        writeHistorianNoProgress(deps.stores, input.sessionId, {
            endSeq: last.seq,
            at: deps.now?.() ?? Date.now(),
            kind: classifyFailure(error),
        });
        throw error;
    }
}
