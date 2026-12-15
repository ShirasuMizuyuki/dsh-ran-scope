import { estimateTokens } from "../core/compartments.js";
import { parseTagRanges } from "../core/policy.js";
import { enumerateSurfaceToolResults, originalContentOfToolCall, toolResultAt, } from "./seams.js";
/** 加载模式诊断的探测：解析动态导入构造器。 */
export function resolveDefineTool() {
    // 主机构造器接受自己的（更宽的）选项类型；接缝命名
    // 我们编写的子集，因此调用点保留其参数类型。
    return import('@deepseek-ai/dsh-tools').then(module => module.defineTool);
}
/**
 * 主机提供运行上下文时的会话 id。工具绝不能因上下文缺失而抛出
 * （主机可能裸调它）：记忆工具随后在无会话的情况下作答，
 * 并把召回决策留给主机的回调。
 */
function sessionIdOf(exec) {
    return exec?.agent?.session.id;
}
function ackText(lines) {
    return [{ type: 'text', text: lines.join('\n') }];
}
/** `message` 与区间边界共用的十进制写法；不允许空白或符号。 */
const DECIMAL_SEQ = /^(?:0|[1-9]\d*)$/;
/** 校验一个区间边界的写法，且绝不把它强制转为数字。 */
function rangeBound(raw, label) {
    if (typeof raw !== 'string' || !DECIMAL_SEQ.test(raw)) {
        return { reason: `${label} must be a non-negative decimal integer string` };
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
        return { reason: `${label} must be a non-negative decimal integer string` };
    }
    return { value };
}
/**
 * 解析 `tag`（规范的单个）、`tags`（已弃用的多标签别名）、
 * `message`（DSH 日志事件 seq；T3），或包含式 `start`/`end` 区间
 * （V1.1）。空的可选字符串视为缺省，唯独单独的 `message` 例外，
 * 它仍是无效值而非静默穿透。
 *
 * 优先级刻意区间优先：真实区间加另一定位器
 * 属于混合定位器错误，即使另一对定位器本身无效；
 * 当存在 tag/message 时，主机填充 `start="0",end="0"` 会被忽略。
 */
function expandRequest(args) {
    const tag = typeof args.tag === 'string' ? args.tag.trim() : '';
    const tags = typeof args.tags === 'string' ? args.tags.trim() : '';
    const rangeIntent = (args.start !== undefined && args.start !== '')
        || (args.end !== undefined && args.end !== '');
    if (args.verbose !== undefined && typeof args.verbose !== 'boolean') {
        return rangeIntent ? { reason: 'verbose must be a boolean', locator: 'range' } : { reason: 'verbose must be a boolean' };
    }
    const verbose = args.verbose === true;
    const startProvided = args.start !== undefined && args.start !== '';
    const endProvided = args.end !== undefined && args.end !== '';
    if (startProvided !== endProvided) {
        return { reason: 'pass both start and end (DSH log event seq, inclusive)', locator: 'range' };
    }
    const hasTagOrMessage = tag !== '' || tags !== '' || (args.message !== undefined && args.message !== '');
    if (startProvided && endProvided) {
        // 当支持区间的主机同时填充
        // 边界时，上游会发送此填充；它仅在存在另一定位器时才表示“无区间”。
        const filler = args.start === '0' && args.end === '0';
        if (!(filler && hasTagOrMessage)) {
            if (hasTagOrMessage) {
                return { reason: 'pass either tag, tags, message, or start/end, not more than one', locator: 'range' };
            }
            const start = rangeBound(args.start, 'start');
            if ('reason' in start)
                return { ...start, locator: 'range' };
            const end = rangeBound(args.end, 'end');
            if ('reason' in end)
                return { ...end, locator: 'range' };
            if (start.value > end.value)
                return { reason: 'start must not be greater than end', locator: 'range' };
            return { kind: 'range', start: start.value, end: end.value, verbose };
        }
    }
    if (tag !== '' && tags !== '')
        return { reason: 'pass either tag or tags, not both' };
    // 空的可选字符串是主机表示“未设置”的常见方式（tag/tags 也
    // 同样如此）。仅在存在另一定位器时忽略它；单独出现时它
    // 仍是无效的 `message`，而非静默穿透到“无标签”。
    if (args.message !== undefined && args.message !== '') {
        if (tag !== '' || tags !== '') {
            return { reason: 'pass either tag, tags, or message, not more than one' };
        }
        if (typeof args.message !== 'string' || !DECIMAL_SEQ.test(args.message)) {
            return { reason: 'message must be a non-negative decimal integer string' };
        }
        const seq = Number(args.message);
        if (!Number.isSafeInteger(seq)) {
            return { reason: `"${args.message}" is outside the safe integer range` };
        }
        return { kind: 'message', message: seq };
    }
    if (tag === '' && tags === '') {
        if (args.message !== undefined) {
            return { reason: 'message must be a non-negative decimal integer string' };
        }
        if (args.verbose !== undefined)
            return { reason: 'verbose requires start and end', locator: 'range' };
        if (args.start !== undefined || args.end !== undefined) {
            return { reason: 'start and end must both be provided', locator: 'range' };
        }
        return { reason: 'no tag given (pass tag: "N")' };
    }
    const source = tag !== '' ? tag : tags;
    // 请求顺序即负载顺序（契约 D4/Q3）：“9,2”先恢复 9。
    // 仅此路径保留该顺序；`ctx_reduce` 保持升序。
    const parsed = parseTagRanges(source, { preserveOrder: true });
    if (parsed.length === 0)
        return { reason: `"${source}" names no tag number` };
    if (tag !== '' && parsed.length !== 1) {
        return { reason: `"${source}" is not a single tag number (use tags for several)` };
    }
    return { kind: 'tags', tags: parsed };
}
/** `getTag` 之后的门控，供标签和消息定位器共用。 */
function restoreResolvedTag(deps, sessionId, tag, original) {
    const state = deps.stores.dropState(sessionId, tag);
    if (state === 'pending')
        return { reason: 'not dropped yet' };
    if (original.kind === 'missing-event')
        return { reason: 'tag no longer available' };
    // 已落地的丢弃在日志中有占位事件；应急丢弃
    // 绕过了队列，但留下了同样的占位符。该守卫
    // 成立是因为执行后钩子会给每个带标签的工具结果加前缀，所以
    // 一个无前缀、呈占位符形状的事件只能是丢弃。
    if (state !== 'landed' && original.droppedTag === undefined) {
        return { reason: 'not dropped' };
    }
    if (original.kind === 'missing-source')
        return { reason: 'raw source unavailable' };
    return { content: original.content };
}
/** 每个已恢复标签一个负载，按请求顺序（契约 D4/Q3）。 */
function joinExpandPayloads(payloads) {
    if (payloads.length === 0)
        return undefined;
    const blocks = [];
    for (const [index, content] of payloads.entries()) {
        // 分隔符是一个块，因此非文本负载原样
        // 传递；纯文本投影读到 `p1\n\n---\n\np2`。
        if (index > 0)
            blocks.push({ type: 'text', text: '\n\n---\n\n' });
        blocks.push(...content);
    }
    return blocks;
}
/** V1.1 区间预算：chars/4，与适配器其余部分相同的估算。 */
const CTX_EXPAND_RANGE_TOKEN_BUDGET = 15_000;
/** 每部分详细预览长度（与上游兼容）。 */
const CTX_EXPAND_PREVIEW_CHARS = 200;
/** 为头部、续接和 token 估算取整预留空间。 */
const CTX_EXPAND_HEADER_RESERVE = 400;
const COMPACTED_RANGE_TEXT = /^\[compacted §C\d+§\]$/;
const EXCLUDED_RANGE_SOURCE_KINDS = new Set(['magic-context', 'compact-checkpoint']);
function isRangeReadableEvent(event) {
    return event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result';
}
function rangeContent(event) {
    return event.type === 'user/message' ? event.data.content : event.data.message.content;
}
function rangeSourceKind(event) {
    const source = event.type === 'user/message' ? event.data.source : event.data.message.source;
    return source?.kind;
}
/** 从转录输出中排除适配器/主机簿记与已压缩标记。 */
function isExcludedRangeEvent(event) {
    const kind = rangeSourceKind(event);
    // 用户消息只有在来自用户时才属于转录。
    // 适配器通知、压缩检查点及其他插件注入的用户
    // 消息属于上下文而非对话；未知的未来 kind 一并排除。
    if (event.type === 'user/message' && kind !== undefined && kind !== 'user')
        return true;
    if (kind !== undefined && EXCLUDED_RANGE_SOURCE_KINDS.has(kind))
        return true;
    return rangeContent(event).some(block => block.type === 'text' && COMPACTED_RANGE_TEXT.test(block.text.trim()));
}
function compactArguments(raw) {
    if (typeof raw !== 'string') {
        try {
            return JSON.stringify(raw) ?? '';
        }
        catch {
            return '';
        }
    }
    try {
        return JSON.stringify(JSON.parse(raw)) ?? raw;
    }
    catch {
        return raw;
    }
}
function previewPart(text) {
    // 按码点切片，使预览绝不以孤立代理项结尾。
    return Array.from(text.replace(/\s+/gu, ' ').trim()).slice(0, CTX_EXPAND_PREVIEW_CHARS).join('');
}
function blockName(block) {
    if (block.type !== 'image')
        return block.type;
    const image = block;
    const detail = typeof image.attachment?.name === 'string'
        ? image.attachment.name
        : typeof image.attachment?.mediaType === 'string'
            ? image.attachment.mediaType
            : '';
    return detail === '' ? 'image' : `image ${detail}`;
}
function rangeLabel(event, toolNames) {
    if (event.type === 'user/message')
        return 'user/message';
    if (event.type === 'assistant/message')
        return 'assistant/message';
    const callId = String(event.data.message.toolCallId);
    const name = toolNames.get(callId);
    return name === undefined ? `tool/result (${callId})` : `tool/result ${name} (${callId})`;
}
/** 将一个可读事件渲染为文本；工具调用是文本，绝非可执行块。 */
function renderRangeEvent(event, toolNames, verbose) {
    const lines = [`[${String(event.seq)}] ${rangeLabel(event, toolNames)}`];
    for (const block of rangeContent(event)) {
        if (block.type === 'text') {
            if (verbose) {
                if (block.text !== '')
                    lines.push(`  • [text] ${previewPart(block.text)}`);
            }
            else if (block.text !== '') {
                lines.push(block.text);
            }
            continue;
        }
        if (block.type === 'tool-call') {
            const call = String(block.id);
            const identity = `${block.name} (${call})`;
            const args = compactArguments(block.arguments);
            if (verbose) {
                lines.push(`  • [tool-call] ${identity} ${previewPart(args)}`);
            }
            else {
                lines.push(`[${String(event.seq)}] tool call ${identity}`);
                lines.push(args);
            }
            continue;
        }
        // 推理不是转录内容；其他非文本部分只显示名称。
        if (block.type === 'reasoning')
            continue;
        lines.push(verbose ? `  • [${blockName(block)}]` : `[${blockName(block)}]`);
    }
    return lines.join('\n');
}
function truncateToTokenBudget(text, maxTokens) {
    if (maxTokens <= 0)
        return '';
    if (estimateTokens(text) <= maxTokens)
        return text;
    let low = 0;
    let high = text.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(text.slice(0, mid)) <= maxTokens)
            low = mid;
        else
            high = mid - 1;
    }
    let end = low;
    // 不要在预算边界拆分 UTF-16 代理对。
    if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1] ?? ''))
        end -= 1;
    return text.slice(0, end);
}
/**
 * 在共享预算下渲染选中的可读事件。`skipped` 计数
 * 所有未成为已渲染区段的范围内事件，包括被排除的类型/来源 kind，
 * 以及普通预算截断之后的所有内容；seq 间隙不是事件，从不计数。
 */
function renderRangeTranscript(events, inBoundsCount, start, end, verbose, toolNames) {
    const bodyBudget = CTX_EXPAND_RANGE_TOKEN_BUDGET - CTX_EXPAND_HEADER_RESERVE;
    const sections = [];
    const included = [];
    let trailer = '';
    for (const event of events) {
        const section = renderRangeEvent(event, toolNames, verbose);
        const candidate = [...sections, section].join('\n\n');
        if (estimateTokens(candidate) <= bodyBudget) {
            sections.push(section);
            included.push(event.seq);
            continue;
        }
        if (sections.length === 0) {
            // 一个超大事件：保留有界头部，而不是返回
            // 无界结果。续接提示不得建议 start=<seq+1>，
            // 那会跳过未读的剩余部分。
            const marker = '[event truncated]';
            const continuation = `Event ${String(event.seq)} truncated at the budget; narrow start/end to read the remainder (tag/message only restore dropped tool results).`;
            const available = Math.max(1, bodyBudget - estimateTokens(marker) - estimateTokens(continuation) - 2);
            sections.push(`${truncateToTokenBudget(section, available)}\n${marker}`);
            included.push(event.seq);
            trailer = continuation;
        }
        else {
            const last = included[included.length - 1] ?? start;
            const verbosity = verbose ? ' verbose=true' : '';
            trailer = `Truncated at event ${String(last)} (budget: ~15000 estimated tokens). Call again with start=${String(last + 1)} end=${String(end)}${verbosity}.`;
        }
        break;
    }
    const skipped = Math.max(0, inBoundsCount - included.length);
    const header = verbose
        ? `Events ${String(start)}-${String(end)} (verbose; ${String(included.length)} events, ${String(skipped)} skipped). Recover a full dropped tool result with tag or message.`
        : `Events ${String(start)}-${String(end)} (${String(included.length)} events, ${String(skipped)} skipped):`;
    return {
        text: [header, ...sections, ...trailer === '' ? [] : [trailer]].join('\n\n'),
        events: included,
        skipped,
    };
}
export function defineCtxReduceTool(deps) {
    const defineTool = deps.defineTool;
    return defineTool({
        name: 'ctx_reduce',
        description: 'Mark conversation items you no longer need so their tokens are reclaimed. '
            + 'Pass tag IDs you saw on tool outputs: drop: "3-5, 1, 9". '
            + 'Marks are queued and land when the context manager opens its reclaim band; '
            + 'dropped tool outputs become `[dropped §N§]` placeholders. Nothing is lost: '
            + 'ctx_expand returns any original as a new result (the placeholder stays dropped).',
        parameters: { drop: { type: 'string', required: true } },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => {
                const payload = value;
                const lines = [];
                const queued = payload.queued ?? [];
                // 计数而非列表（对齐 MC 0.49.1）：标签来自代理自己的
                // 表层，回显它们纯属噪声，且噪声随批量
                // 线性增长。拒绝保持逐标签：每条都是
                // 代理绝不能盲目重试的可操作失败。
                if (queued.length > 0) {
                    lines.push(`Queued ${String(queued.length)} ${queued.length === 1 ? 'tag' : 'tags'} for reclaim.`);
                }
                for (const refused of payload.refused ?? []) {
                    lines.push(`§${refused.tag}§ not queued: ${refused.reason ?? 'unavailable'}.`);
                }
                if (lines.length === 0)
                    lines.push('Nothing queued.');
                return ackText(lines);
            },
        },
        async execute(args, exec) {
            const startedAt = Date.now();
            const sessionId = sessionIdOf(exec);
            if (sessionId === undefined)
                return { ok: false, queued: [], refused: [], reason: 'no-session' };
            const requested = parseTagRanges(args.drop);
            const nodes = enumerateSurfaceToolResults(exec.agent.session, callId => deps.stores.getTag(sessionId, { kind: 'tool-result', callId }));
            const queued = [];
            const refused = [];
            const now = Date.now();
            for (const tag of requested) {
                // 优先使用持久生命周期（#13 A）：已用尽的标签即使
                // 其占位符已离开实时表层（历史学家发布）也仍被拒绝，
                // 已排队的标签会明确以 `already queued` 拒绝，而
                // 非被再次写入。
                const state = deps.stores.dropState(sessionId, tag);
                if (state === 'landed') {
                    refused.push({ tag, ok: false, reason: 'already dropped' });
                    continue;
                }
                if (state === 'pending') {
                    refused.push({ tag, ok: false, reason: 'already queued' });
                    continue;
                }
                const node = nodes.find(candidate => candidate.tagNumber === tag);
                if (node === undefined) {
                    refused.push({ tag, ok: false, reason: 'no such tool-output tag on the current surface' });
                    continue;
                }
                if (node.isPlaceholder) {
                    // 应急带执行的丢弃从未进入队列，因此其
                    // 持久状态仍为 `none`；实时占位符就是记录。
                    refused.push({ tag, ok: false, reason: 'already dropped' });
                    continue;
                }
                deps.stores.queueDrop(sessionId, tag, now);
                queued.push(tag);
            }
            deps.journal?.info('tool-call', `ctx_reduce: queued ${String(queued.length)}, refused ${String(refused.length)}`, {
                tool: 'ctx_reduce',
                requested,
                queued,
                refused: refused.map(entry => ({ tag: entry.tag, reason: entry.reason })),
                ms: Date.now() - startedAt,
            }, sessionId);
            return { ok: true, queued, refused };
        },
    });
}
export function defineCtxExpandTool(deps) {
    const defineTool = deps.defineTool;
    return defineTool({
        name: 'ctx_expand',
        description: 'Read or restore context. Locators (mutually exclusive): tag — or the deprecated tags alias — restores '
            + 'a dropped tool result as a new result; message restores one dropped tool result by DSH log event seq; '
            + 'start/end reads an inclusive range of DSH log events as a read-only transcript. '
            + 'Ranges use DSH log event seq, not upstream Magic Context message ordinals. '
            + 'A range does not require a prior drop and never changes drop state; verbose previews each event '
            + '(200 characters per part) instead of returning full bodies. '
            + 'For tag/message, the original content returns as this tool result; the old `[dropped §N§]` placeholder '
            + 'stays in place and its tag stays spent (drop the new result if you no longer need it).',
        parameters: {
            tag: { type: 'string', description: 'Canonical single tag, e.g. "3".' },
            tags: { type: 'string', description: 'Deprecated multi-tag alias, e.g. "3, 7".' },
            message: {
                type: 'string',
                description: 'DSH log event seq of a dropped tool/result or its `[dropped §N§]` placeholder; '
                    + 'not the original Magic Context message number; `[compacted §C…§]` is not accepted.',
            },
            start: {
                type: 'string',
                description: 'Inclusive DSH log event seq range start (decimal string). Not an upstream message ordinal. '
                    + 'Requires end; mutually exclusive with tag/tags/message.',
            },
            end: {
                type: 'string',
                description: 'Inclusive DSH log event seq range end (decimal string). Requires start.',
            },
            verbose: {
                type: 'boolean',
                description: 'Preview each range event (200 characters per part) instead of full bodies.',
            },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => {
                const payload = value;
                const lines = [];
                if (payload.reason !== undefined)
                    lines.push(`ctx_expand refused: ${payload.reason}.`);
                for (const refused of payload.refused ?? []) {
                    lines.push(`§${refused.tag}§ not restored: ${refused.reason ?? 'unavailable'}.`);
                }
                const content = payload.content ?? [];
                if (content.length > 0) {
                    // 负载就是恢复的原始内容。部分成功的多标签请求
                    // （已弃用的 `tags`）会在负载后附加其拒绝信息，使
                    // 成功的单标签结果与原始内容逐字节一致。
                    return lines.length === 0
                        ? [...content]
                        : [...content, { type: 'text', text: `\n\n${lines.join('\n')}` }];
                }
                if (lines.length === 0)
                    lines.push('Nothing restored.');
                return ackText(lines);
            },
        },
        async execute(args, exec) {
            const startedAt = Date.now();
            const sessionId = sessionIdOf(exec);
            if (sessionId === undefined)
                return { ok: false, restored: [], refused: [], reason: 'no-session' };
            const request = expandRequest(args);
            if ('reason' in request) {
                if (request.locator === 'range') {
                    deps.journal?.info('tool-call', 'ctx_expand: read 0 events (refused)', {
                        tool: 'ctx_expand',
                        locator: 'range',
                        start: args.start,
                        end: args.end,
                        verbose: args.verbose,
                        events: [],
                        skipped: 0,
                        reason: request.reason,
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, locator: 'range', reason: request.reason };
                }
                deps.journal?.info('tool-call', 'ctx_expand: restored 0, refused 0', {
                    tool: 'ctx_expand',
                    requested: [],
                    restored: [],
                    refused: [],
                    reason: request.reason,
                    ms: Date.now() - startedAt,
                }, sessionId);
                return { ok: false, restored: [], refused: [], reason: request.reason };
            }
            const session = exec.agent.session;
            if (request.kind === 'range') {
                const events = session.snapshotEvents();
                const inBounds = events.filter(event => event.seq >= request.start && event.seq <= request.end);
                const readable = inBounds
                    .filter(isRangeReadableEvent)
                    .filter(event => !isExcludedRangeEvent(event));
                if (readable.length === 0) {
                    const reason = `no readable events in range ${String(request.start)}-${String(request.end)}`;
                    deps.journal?.info('tool-call', 'ctx_expand: read 0 events (no readable)', {
                        tool: 'ctx_expand',
                        locator: 'range',
                        start: request.start,
                        end: request.end,
                        verbose: request.verbose,
                        events: [],
                        skipped: inBounds.length,
                        reason,
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, locator: 'range', reason };
                }
                const live = new Set(session.surface.nodes);
                if (readable.every(event => live.has(event.seq))) {
                    const text = `Events ${String(request.start)}-${String(request.end)} are already on the live surface; no raw history was read.`;
                    deps.journal?.info('tool-call', 'ctx_expand: read 0 events (live surface)', {
                        tool: 'ctx_expand',
                        locator: 'range',
                        start: request.start,
                        end: request.end,
                        verbose: request.verbose,
                        events: [],
                        skipped: inBounds.length - readable.length,
                        liveSurface: true,
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: true, locator: 'range', events: [], content: [{ type: 'text', text }] };
                }
                const toolNames = new Map();
                for (const event of events) {
                    if (event.type === 'tool/call')
                        toolNames.set(event.data.callId, event.data.name);
                }
                const rendered = renderRangeTranscript(readable, inBounds.length, request.start, request.end, request.verbose, toolNames);
                deps.journal?.info('tool-call', `ctx_expand: read ${String(rendered.events.length)} event(s)`, {
                    tool: 'ctx_expand',
                    locator: 'range',
                    start: request.start,
                    end: request.end,
                    verbose: request.verbose,
                    events: rendered.events,
                    skipped: rendered.skipped,
                    ms: Date.now() - startedAt,
                }, sessionId);
                return {
                    ok: true,
                    locator: 'range',
                    events: rendered.events,
                    content: [{ type: 'text', text: rendered.text }],
                };
            }
            if (request.kind === 'message') {
                const lookup = toolResultAt(session, request.message);
                if (lookup.kind === 'unknown') {
                    deps.journal?.info('tool-call', 'ctx_expand: restored 0, refused 0', {
                        tool: 'ctx_expand',
                        requested: [],
                        message: request.message,
                        restored: [],
                        refused: [],
                        reason: 'no such message',
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, restored: [], refused: [], reason: 'no such message' };
                }
                if (lookup.kind === 'not-tool-result') {
                    deps.journal?.info('tool-call', 'ctx_expand: restored 0, refused 0', {
                        tool: 'ctx_expand',
                        requested: [],
                        message: request.message,
                        restored: [],
                        refused: [],
                        reason: 'not a tool-result message',
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, restored: [], refused: [], reason: 'not a tool-result message' };
                }
                const original = originalContentOfToolCall(session, lookup.callId);
                const registeredTag = deps.stores.getTag(sessionId, { kind: 'tool-result', callId: lookup.callId });
                // 一条消息可能指向原始事件，而同一调用同时
                // 有一个占位符；调用级 droppedTag 才是证据，而不是
                // 调用方所指事件的形状。
                const callDroppedTag = original.kind === 'missing-event' ? undefined : original.droppedTag;
                const tag = registeredTag ?? callDroppedTag;
                if (tag === undefined) {
                    deps.journal?.info('tool-call', 'ctx_expand: restored 0, refused 0', {
                        tool: 'ctx_expand',
                        requested: [],
                        message: request.message,
                        restored: [],
                        refused: [],
                        reason: 'not a tool-result tag',
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, restored: [], refused: [], reason: 'not a tool-result tag' };
                }
                if (registeredTag === undefined) {
                    deps.journal?.info('tool-call', 'ctx_expand: restored 0, refused 0', {
                        tool: 'ctx_expand',
                        requested: [],
                        message: request.message,
                        restored: [],
                        refused: [],
                        reason: 'tag no longer available',
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, restored: [], refused: [], reason: 'tag no longer available' };
                }
                const outcome = restoreResolvedTag(deps, sessionId, tag, original);
                if ('reason' in outcome) {
                    deps.journal?.info('tool-call', 'ctx_expand: restored 0, refused 0', {
                        tool: 'ctx_expand',
                        requested: [],
                        message: request.message,
                        restored: [],
                        refused: [],
                        reason: outcome.reason,
                        ms: Date.now() - startedAt,
                    }, sessionId);
                    return { ok: false, restored: [], refused: [], reason: outcome.reason };
                }
                deps.journal?.info('tool-call', 'ctx_expand: restored 1, refused 0', {
                    tool: 'ctx_expand',
                    requested: [],
                    message: request.message,
                    restored: [tag],
                    refused: [],
                    ms: Date.now() - startedAt,
                }, sessionId);
                return { ok: true, restored: [tag], refused: [], content: outcome.content };
            }
            // 解析标签已持久化的调用身份——无需存活占位符，
            // 因此历史学家发布过或重启后的会话也从日志读到相同
            // 原始内容（契约 D1.4、E4）。
            const records = new Map(deps.stores.listTags(sessionId).map(record => [record.tagNumber, record]));
            const restored = [];
            const refused = [];
            const payloads = [];
            for (const tag of request.tags) {
                const record = records.get(tag);
                if (record === undefined) {
                    // 标签编号按会话独立（契约 D5）。全局索引仅在此会话
                    // 完全没有任何标签记录时才指出
                    // 外来所有者：一旦它拥有自己的任何标签，其编号就是生效的，因此它
                    // 从未用过的编号只是笔误，而非另一个会话的句柄。
                    const crossSession = records.size === 0
                        && deps.stores.tagSessions(tag).some(other => other !== sessionId);
                    refused.push({ tag, ok: false, reason: crossSession ? 'cross-session tag' : 'no such tag' });
                    continue;
                }
                if (record.target.kind !== 'tool-result') {
                    refused.push({ tag, ok: false, reason: 'not a tool-result tag' });
                    continue;
                }
                const original = originalContentOfToolCall(session, record.target.callId);
                const outcome = restoreResolvedTag(deps, sessionId, tag, original);
                if ('reason' in outcome) {
                    refused.push({ tag, ok: false, reason: outcome.reason });
                    continue;
                }
                payloads.push(outcome.content);
                restored.push(tag);
            }
            const content = joinExpandPayloads(payloads);
            deps.journal?.info('tool-call', `ctx_expand: restored ${String(restored.length)}, refused ${String(refused.length)}`, {
                tool: 'ctx_expand',
                requested: request.tags,
                restored,
                refused: refused.map(entry => ({ tag: entry.tag, reason: entry.reason })),
                ms: Date.now() - startedAt,
            }, sessionId);
            return { ok: true, restored, refused, ...content === undefined ? {} : { content } };
        },
    });
}
export function defineCtxMemoryTool(deps) {
    const defineTool = deps.defineTool;
    /**
     * 会话的项目身份，每次写入都必须携带：local-context-cost
     * 只允许代理改动自己项目的记忆。
     */
    const identityFor = (exec) => {
        try {
            return deps.resolveIdentity?.(exec);
        }
        catch {
            return undefined;
        }
    };
    return defineTool({
        name: 'ctx_memory',
        description: 'Read and maintain the project memory store (shared with the other coding agents on this machine): '
            + 'durable facts, constraints, configuration values and naming rules. '
            + 'Actions: list (optionally with query), search (hybrid keyword+semantic retrieval over the pool, '
            + 'optionally bounded by from/to dates), '
            + 'get (by id), write (new memory), update (rewrite one), '
            + 'archive (retire one, optionally superseded by another), merge (fold duplicates into one), '
            + 'review_global (present pending global-domain candidates — the work and global audiences — to the user as '
            + 'approval cards, one at a time; an approved candidate is published into the shared domain), '
            + 'promote (memory_id + optional domain machine|org — machine is the GLOBAL domain every project on '
            + 'this machine sees, org is the WORK domain limited to its member projects: enqueue one project memory '
            + 'into that domain and IMMEDIATELY raise its approval card — approved publishes, rejected retires it for '
            + 'good; the human-judged lane with no recurrence gate, so a single fresh write can be shared '
            + 'right away). '
            + 'Writes are scoped to this project and deduplicated by normalized content. '
            + 'Every action accepts an optional project (an absolute path or git root): use it when the '
            + 'memory belongs to ANOTHER project than the one this session was opened in — reading a '
            + "project's memories or writing facts about it while you work on it from a different session.",
        parameters: {
            action: { type: 'string', enum: ['list', 'search', 'get', 'write', 'update', 'archive', 'merge', 'review_global', 'promote'] },
            query: { type: 'string' },
            limit: { type: 'integer' },
            from: { type: 'string' },
            to: { type: 'string' },
            id: { type: 'integer' },
            ids: { type: 'array', items: { type: 'integer' } },
            category: { type: 'string' },
            content: { type: 'string' },
            importance: { type: 'integer' },
            reason: { type: 'string' },
            superseded_by: { type: 'integer' },
            target_id: { type: 'integer' },
            project: { type: 'string' },
            memory_id: { type: 'integer' },
            domain: { type: 'string' },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => {
                const payload = value;
                if (payload.reason !== undefined)
                    return ackText([`Memory store unavailable: ${payload.reason}`]);
                if (payload.search !== undefined)
                    return ackText([String(payload.search)]);
                if (payload.outcome !== undefined) {
                    return ackText([payload.outcome, ...payload.detail === undefined ? [] : [payload.detail]]);
                }
                if (payload.memory !== undefined) {
                    return ackText([
                        `Memory ${String(payload.memory.id)} [${payload.memory.category}] (importance ${String(payload.memory.importance)}):`,
                        payload.memory.content,
                    ]);
                }
                if (payload.empty === true || payload.lines === undefined || payload.lines.length === 0) {
                    return ackText(['No matching project memories.']);
                }
                return ackText([
                    `Project memories (${String(payload.lines.length)} shown):`,
                    ...payload.lines,
                ]);
            },
        },
        async execute(args, exec) {
            const startedAt = Date.now();
            const sessionId = sessionIdOf(exec);
            const action = typeof args.action === 'string' ? args.action : 'list';
            // 生效范围：会话所属项目，除非模型通过 `project` 指定另一个
            // 项目。无法解析的规格会得到结构化拒绝——
            // 模型因此知道写入/读取并未在某个猜测的范围下发生。
            const explicitProject = typeof args.project === 'string' && args.project.trim() !== ''
                ? args.project.trim()
                : undefined;
            let identity = identityFor(exec);
            const finish = (payload) => {
                const summary = payload.outcome
                    ?? (payload.memory !== undefined
                        ? `memory ${payload.memory.id}`
                        : payload.search !== undefined
                            ? `search: ${String(payload.hits ?? 0)} result(s)`
                            : `${String(payload.lines?.length ?? 0)} line(s)`);
                deps.journal?.info('tool-call', `ctx_memory ${action}: ${String(summary)}`, {
                    tool: 'ctx_memory',
                    action,
                    identity,
                    ...explicitProject === undefined ? {} : { explicitProject },
                    query: args.query,
                    id: args.id,
                    // 面板的读取行显示命中数（`detail.hits`）；否则
                    // 一条搜索记录只能写成“search”。
                    ...typeof payload.hits === 'number' ? { hits: payload.hits } : {},
                    ms: Date.now() - startedAt,
                    ok: typeof payload.ok === 'boolean' ? payload.ok : payload.reason === undefined,
                }, sessionId);
                return payload;
            };
            if (explicitProject !== undefined) {
                let resolved;
                if (explicitProject.startsWith('git:') || explicitProject.startsWith('dir:')) {
                    resolved = explicitProject;
                }
                else {
                    try {
                        resolved = deps.resolveIdentityOf?.(explicitProject);
                    }
                    catch {
                        resolved = undefined;
                    }
                }
                if (resolved === undefined || resolved === '') {
                    return finish({
                        outcome: `project "${explicitProject}" could not be resolved to a project identity `
                            + '(directory missing, or not inside a git repository and not an identity string). '
                            + 'Nothing was read or written.',
                        ok: false,
                    });
                }
                identity = resolved;
            }
            if (action === 'review_global') {
                if (deps.reviewGlobal === undefined) {
                    return finish({ reason: 'global review is not wired in this host' });
                }
                const result = await deps.reviewGlobal(exec);
                return finish(result);
            }
            if (action === 'promote') {
                if (deps.promoteGlobal === undefined) {
                    return finish({ reason: 'global promotion is not wired in this host' });
                }
                if (typeof args.memory_id !== 'number' || !Number.isInteger(args.memory_id)) {
                    return finish({
                        outcome: 'promote needs an integer memory_id (the project memory to enqueue for approval). '
                            + 'Nothing was promoted.',
                        ok: false,
                    });
                }
                const domain = typeof args.domain === 'string' && args.domain.trim() !== '' ? args.domain.trim() : undefined;
                const result = await deps.promoteGlobal({ memoryId: args.memory_id, ...(domain === undefined ? {} : { domain }) }, exec);
                return finish(result);
            }
            if (action === 'list' || (action === 'get' && args.id === undefined)) {
                const recall = deps.recall;
                if (recall === undefined) {
                    return finish({ reason: 'memory recall is not wired in this host' });
                }
                // 运行上下文随请求一起交给主机：其召回回调
                // 按 `config.memory.project ?? session cwd` 限定范围的主机
                // 没有其他途径看到会话（index.ts），而 `identity` 是
                // 本工具已为同一目的解析的身份。两个
                // 模型提供的字段在此收窄：`args` 是已校验的
                // 参数记录，类型错误的 `query`/`limit` 绝不能
                // 作为非字符串/非数字到达主机的召回。
                const query = typeof args.query === 'string' ? args.query : undefined;
                const limit = typeof args.limit === 'number' ? args.limit : undefined;
                const result = recall({
                    ...query === undefined ? {} : { query },
                    ...limit === undefined ? {} : { limit },
                    ...identity === undefined ? {} : { identity },
                }, exec);
                if (result === undefined)
                    return finish({ empty: true });
                // 主机完全读不了的存储（受围栏的 schema、不可读文件）
                // 必须说明：`{ empty: true }` 会被读成“你的项目没有
                // 记忆”，那是另一回事。
                if (result.lines.length === 0 && result.reason !== undefined) {
                    return finish({ reason: result.reason });
                }
                // 检索遥测（契约 §9.1）：代理在此显式搜索，
                // 因此它收到的行会被计数。遥测从不代表正确性，所以
                // 受围栏/被权限阻止/失败的存储会被吞掉，而代理
                // 仍拿到其行。自动注入路径绝不能到达这里。
                const recalledIds = result.ids;
                if (recalledIds !== undefined && recalledIds.length > 0 && identity !== undefined) {
                    try {
                        deps.writer?.recordRetrieval({ identity, ids: [...recalledIds] });
                    }
                    catch {
                        // 绝不因计数器无法递增而让读取失败
                    }
                }
                return finish({ lines: [...result.lines], digest: result.digest });
            }
            if (action === 'search') {
                const query = typeof args.query === 'string' ? args.query.trim() : '';
                if (query.length === 0)
                    return finish({ outcome: 'search needs a query.' });
                if (deps.search === undefined) {
                    return finish({ reason: 'memory search is not wired in this host' });
                }
                if (identity === undefined) {
                    return finish({ reason: 'no project identity could be resolved for this session' });
                }
                // A3：`from`/`to` 接受 ISO 日期（YYYY-MM-DD，本地午夜/
                // 当日结束）或 epoch 毫秒；无效值被忽略。
                const parseBound = (raw, endOfDay) => {
                    if (typeof raw === 'number' && Number.isFinite(raw))
                        return raw;
                    if (typeof raw !== 'string')
                        return undefined;
                    const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : raw);
                    if (Number.isNaN(ms))
                        return undefined;
                    return endOfDay ? ms + 24 * 3600 * 1000 - 1 : ms;
                };
                const from = parseBound(args.from, false);
                const to = parseBound(args.to, true);
                const visibleMemoryIds = deps.visibleMemoryIdsOf?.(exec);
                const outcome = await deps.search({
                    query,
                    ...args.limit === undefined ? {} : { limit: args.limit },
                    identity,
                    ...visibleMemoryIds === undefined ? {} : { visibleMemoryIds },
                    ...from === undefined ? {} : { from },
                    ...to === undefined ? {} : { to },
                });
                if (!outcome.ok)
                    return finish({ reason: outcome.reason });
                // 检索遥测（契约 §9.1）：显式搜索会计数，在
                // MC 中仅通过 ctx_search——同一条规则，同一种调用形状。
                if (outcome.hits.length > 0) {
                    try {
                        deps.writer?.recordRetrieval({ identity, ids: outcome.hits.map(hit => hit.id) });
                    }
                    catch {
                        // 绝不因计数器无法递增而让读取失败
                    }
                }
                return finish({ search: outcome.text, hits: outcome.hits.length });
            }
            // 其余每个动作都会写入（或按 id 读一行）并需要
            // writer 和已解析的身份。
            const writer = deps.writer;
            if (writer === undefined) {
                return finish({ reason: 'memory writes are disabled (memory.enabled / memory.write)' });
            }
            if (identity === undefined) {
                return finish({ reason: 'no project identity could be resolved for this session' });
            }
            if (action === 'get') {
                const row = writer.getMemory(identity, args.id);
                if (row === undefined)
                    return finish({ outcome: `No memory ${String(args.id)} in this project.` });
                // 契约 §9.1：单行 get 不算一次检索——只有
                // 显式 list/query 搜索才算（MC search.ts:2258-2281：“行读取
                // 不是搜索”）。由 memory-retrieval-wiring.spec.ts 固定。
                return finish({
                    memory: { id: row.id, category: row.category, content: row.content, importance: row.importance ?? 50 },
                });
            }
            if (action === 'write') {
                if (typeof args.content !== 'string' || typeof args.category !== 'string') {
                    return finish({ outcome: 'write needs both category and content.' });
                }
                const result = writer.writeMemory({
                    identity,
                    category: args.category,
                    content: args.content,
                    ...args.importance === undefined ? {} : { importance: args.importance },
                    ...sessionId === undefined ? {} : { sessionId },
                });
                if (!result.ok)
                    return finish({ outcome: `write refused (${result.reason}).`, detail: result.detail });
                return finish({
                    outcome: result.created === false
                        ? `Already known (memory ${String(result.id)}, seen ${String(result.seenCount ?? 0)} times).`
                        : `Saved as memory ${String(result.id)} [${args.category}].`,
                });
            }
            if (action === 'update') {
                if (args.id === undefined || typeof args.content !== 'string') {
                    return finish({ outcome: 'update needs id and content.' });
                }
                const result = writer.updateMemory({
                    identity,
                    id: args.id,
                    content: args.content,
                    ...args.category === undefined ? {} : { category: args.category },
                    ...args.importance === undefined ? {} : { importance: args.importance },
                });
                if (!result.ok)
                    return finish({ outcome: `update refused (${result.reason}).`, detail: result.detail });
                return finish({ outcome: `Updated memory ${String(result.id)}.` });
            }
            if (action === 'archive') {
                if (args.id === undefined)
                    return finish({ outcome: 'archive needs id.' });
                const result = writer.archiveMemory({
                    identity,
                    id: args.id,
                    ...args.reason === undefined ? {} : { reason: args.reason },
                    ...args.superseded_by === undefined ? {} : { supersededBy: args.superseded_by },
                });
                if (!result.ok)
                    return finish({ outcome: `archive refused (${result.reason}).`, detail: result.detail });
                return finish({ outcome: `Archived memory ${String(result.id)}.` });
            }
            if (action === 'merge') {
                const target = (args.target_id ?? args.id);
                const sources = (args.ids ?? []);
                if (target === undefined || sources.length === 0 || typeof args.content !== 'string') {
                    return finish({ outcome: 'merge needs target_id, ids and the merged content.' });
                }
                const result = writer.mergeMemory({
                    identity,
                    targetId: target,
                    sourceIds: sources,
                    content: args.content,
                    ...args.category === undefined ? {} : { category: args.category },
                });
                if (!result.ok)
                    return finish({ outcome: `merge refused (${result.reason}).`, detail: result.detail });
                return finish({
                    outcome: `Merged ${String(result.superseded.length)} row(s) into memory ${String(result.id)}.`,
                });
            }
            return finish({ outcome: `Unknown action "${action}".` });
        },
    });
}
