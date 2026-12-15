import { errText } from "./types.js";
/** `[compacted §C<n>§]` 占位符（local-context-cost 的丢弃后压缩标记）。 */
export function compactedPlaceholder(compartmentId) {
    return `[compacted §C${compartmentId}§]`;
}
/** 用于触发和预算的粗略 token 估算（chars/4，最小 1）。 */
export function estimateTokens(text) {
    return estimateTokensFromLength(text.length);
}
/** 仅长度形式，用于已携带 `textLength` 的表层节点。 */
export function estimateTokensFromLength(length) {
    return Math.max(1, Math.ceil(length / 4));
}
/**
 * 根据重要性和年龄为一个隔间选择细节层级。
 * 对 local-context-cost 衰减数学的适配器侧近似（有记录的分歧）：
 * 四个固定年龄带，按重要性提升/降低一级。
 */
export function selectTier(importance, ageMs) {
    const bands = ['p1', 'p2', 'p3', 'p4'];
    const age = Math.max(0, ageMs);
    let index = age < 10 * 60_000 ? 0 : age < 2 * 60 * 60_000 ? 1 : age < 24 * 60 * 60_000 ? 2 : 3;
    if (importance >= 80)
        index -= 1;
    else if (importance <= 20)
        index += 1;
    return bands[Math.min(bands.length - 1, Math.max(0, index))];
}
/** 一个隔间在其自然层级下的文本。 */
export function tierText(compartment, now) {
    const tier = selectTier(compartment.importance, now - compartment.createdAt);
    return { tier, text: compartment.tiers[tier] };
}
/** 在渲染基线中标识一个隔间的头部行。 */
export function compartmentHeader(compartment, now) {
    const { tier } = tierText(compartment, now);
    const minutes = Math.max(0, Math.round((now - compartment.createdAt) / 60_000));
    return `§C${compartment.compartmentId}§ [${tier}, importance ${String(compartment.importance)}, ${String(minutes)}m ago]`;
}
/**
 * 将一个隔间渲染为基线块：头部、摘要，以及提取的事实/事件。
 * `mostCompressedTier` 向下限定保真度
 * （预算路径会对自然层级更详细的隔间强制 p4）。
 */
export function renderCompartment(compartment, now, mostCompressedTier) {
    const natural = tierText(compartment, now);
    const order = ['p1', 'p2', 'p3', 'p4'];
    const forced = mostCompressedTier !== undefined
        && order.indexOf(mostCompressedTier) > order.indexOf(natural.tier);
    const tier = forced ? mostCompressedTier : natural.tier;
    const lines = [`${compartmentHeader(compartment, now)}`, compartment.tiers[tier]];
    if (compartment.facts.length > 0) {
        lines.push(`facts: ${compartment.facts.map(fact => fact.category.length === 0 ? fact.content : `[${fact.category}] ${fact.content}`).join(' | ')}`);
    }
    if (compartment.events.length > 0)
        lines.push(`events: ${compartment.events.join(' | ')}`);
    return lines.join('\n');
}
/** 在节点内包裹注入基线的带内哨兵。 */
export const BASELINE_OPEN = '<magic-context>';
export const BASELINE_CLOSE = '</magic-context>';
/**
 * local-context-cost 的可见性哨兵：该变更只翻转该行的
 * 跨项目可见性，内容不变（§6.2）。
 */
export const MEMORY_VISIBILITY_SENTINEL = '__mc_visibility__';
/** MC inject-compartments.ts:1142 —— 每次 delta 渲染的强制行数，硬上限。 */
export const MAX_FORCED_MEMORIES_PER_DELTA = 10;
export const MEMORY_UPDATES_OPEN = '<memory-updates>';
export const MEMORY_UPDATES_CLOSE = '</memory-updates>';
export const MEMORY_UPDATES_HEADER = 'These memories changed since the snapshot below — trust these:';
/** 属性转义（MC `memory_render.rs:36-47`）：`& < > "`。 */
function escapeAttribute(value) {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
/** 文本转义（MC `memory_render.rs:36-47`）：`& < >`。 */
function escapeText(value) {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/**
 * 渲染 local-context-cost 的 `<memory-updates>` 块，无话可说时为 `''`。
 * 仅头部即表示“空”（§6.4），因此空的 delta
 * 贡献零字节——缓存前缀不变式依赖于此。
 *
 * @param options.renderedIds - 其内容已在同一 m[1] 区域的兄弟
 *   `<new-memories>` 块中渲染的 id。针对其中之一的 `<updated>`
 *   行会被丢弃，使任何记忆的内容不会被渲染两次；
 *   指针行（`<superseded>`/`<removed>`）仍会发出。
 * @param options.baselineIds - 在 m[0] 基线中渲染的 id。若给出，
 *   对任何其他目标的变更会完全丢弃（MC
 *   inject-compartments.ts:2843-2848）：模型从未见过该 id，因此针对它的
 *   `<updated>`/`<removed>` 指针会是幻影。
 */
export function renderMemoryUpdates(updates, options = {}) {
    const lines = [MEMORY_UPDATES_HEADER];
    const emitted = new Set();
    // MC inject-compartments.ts:2822-2869 —— 模型从未在 m[0] 见过的行
    // 仍可被强制放入 `<new-memories>`：`superseded` 替换与
    // 可见性翻转的目标即使不在基线中也符合条件。
    const forcedIds = new Set();
    for (const update of [...updates].sort((left, right) => left.id - right.id)) {
        const target = update.targetMemoryId;
        // 当调用方提供符合条件集合时它是权威的（MC）；
        // 没有它时无法检查旧调用方——保持宽松。
        const eligible = options.eligibleIds === undefined || options.eligibleIds.has(target);
        if (update.mutationType === 'superseded') {
            // MC 顺序（:2825-2841）：替换先被强制（即使
            // 目标本身从未在基线中），随后指针行仅在
            // 目标曾在基线中时才渲染——否则它是幻影。
            const replacement = update.supersededById;
            const replacementVisible = options.eligibleIds === undefined
                || (replacement !== undefined && options.eligibleIds.has(replacement));
            const replacementResolvable = update.replacementResolvable === true && replacementVisible;
            if (replacement !== undefined && replacementResolvable
                && options.baselineIds?.has(replacement) !== true) {
                forcedIds.add(replacement);
            }
            if (options.baselineIds !== undefined && !options.baselineIds.has(target))
                continue;
            emitted.add(target);
            lines.push(replacement !== undefined && replacementResolvable
                ? `  <superseded id="${String(target)}" by="${String(replacement)}"/>`
                : `  <removed id="${String(target)}"/>`);
            continue;
        }
        if (options.baselineIds !== undefined && !options.baselineIds.has(target)) {
            // 基线外目标：可见性翻转仍会呈现该行
            // （强制），其他保持静默（MC :2843-2848）。
            if (update.mutationType === 'update'
                && update.category === MEMORY_VISIBILITY_SENTINEL
                && eligible) {
                forcedIds.add(target);
            }
            continue;
        }
        // 上游合并已确保每个目标一行；这是
        // 防御性的第二道门（“同一变更绝不出现两次”）。
        if (emitted.has(target))
            continue;
        if (update.mutationType !== 'update') {
            emitted.add(target);
            lines.push(`  <removed id="${String(target)}"/>`);
            continue;
        }
        if (options.renderedIds?.has(target) === true)
            continue;
        const content = update.content;
        if (content === undefined || content.length === 0) {
            emitted.add(target);
            lines.push(`  <removed id="${String(target)}"/>`);
            continue;
        }
        emitted.add(target);
        const category = update.category;
        // MC 对空类别和可见性
        // 哨兵省略属性（它不是真实类别）——§6.4。
        const hasCategory = category !== undefined
            && category.length > 0
            && category !== MEMORY_VISIBILITY_SENTINEL;
        lines.push(hasCategory
            ? `  <updated id="${String(target)}" category="${escapeAttribute(category)}">${escapeText(content)}</updated>`
            : `  <updated id="${String(target)}">${escapeText(content)}</updated>`);
    }
    const forcedMemoryIds = [...forcedIds].sort((left, right) => left - right)
        .slice(0, MAX_FORCED_MEMORIES_PER_DELTA);
    if (lines.length === 1)
        return { block: '', count: 0, forcedMemoryIds };
    return {
        block: [MEMORY_UPDATES_OPEN, ...lines, MEMORY_UPDATES_CLOSE].join('\n'),
        count: lines.length - 1,
        forcedMemoryIds,
    };
}
/**
 * 组合 m[0] 基线 / m[1] delta 块。m[0] 是冻结的历史
 * （在上次硬重建时或之前创建的隔间，加上项目记忆）；
 * m[1] 是之后累积的 delta。m[1] 内最新在前，
 * m[0] 内最旧在前，使模型读到稳定、按时间排列的主干。
 *
 * @param budgetTokens - 软上限；较旧的 m[0] 隔间降级到其压缩层级，
 *   预算耗尽后退出。m[1] 从不被截断
 *   （它是不应丢失的部分）。
 */
export function renderBaseline(input) {
    const sections = [];
    const profileLines = input.profileLines ?? [];
    if (profileLines.length > 0) {
        sections.push(['<user-profile>', ...profileLines, '</user-profile>'].join('\n'));
    }
    if (input.memories.length > 0) {
        sections.push(['<project-memories>', ...input.memories, '</project-memories>'].join('\n'));
    }
    if (input.baseline.length > 0) {
        const ordered = [...input.baseline].sort((left, right) => left.createdAt - right.createdAt);
        const rendered = [];
        let used = 0;
        for (const compartment of ordered) {
            const full = renderCompartment(compartment, input.now);
            const fullCost = estimateTokens(full);
            if (used + fullCost <= input.budgetTokens) {
                rendered.push(full);
                used += fullCost;
                continue;
            }
            const compressed = renderCompartment(compartment, input.now, 'p4');
            const compressedCost = estimateTokens(compressed);
            if (used + compressedCost <= input.budgetTokens) {
                rendered.push(compressed);
                used += compressedCost;
            }
        }
        if (rendered.length > 0)
            sections.push(['<compartment-baseline>', ...rendered, '</compartment-baseline>'].join('\n'));
    }
    // m[1] 从这里开始：以下每个区段都是 delta 形状，可以改变而
    // 不触碰上方区段的任何一个字节（缓存前缀不变式）。
    const memoryUpdates = renderMemoryUpdates(input.memoryUpdates ?? [], {
        ...input.newMemoryIds === undefined ? {} : { renderedIds: new Set(input.newMemoryIds) },
        ...input.baselineIds === undefined ? {} : { baselineIds: new Set(input.baselineIds) },
        ...input.eligibleIds === undefined ? {} : { eligibleIds: new Set(input.eligibleIds) },
    });
    if (memoryUpdates.block.length > 0)
        sections.push(memoryUpdates.block);
    const forcedMemoryLines = input.forcedMemoryLines ?? [];
    const budgetedNewMemories = input.newMemories ?? [];
    const newMemories = budgetedNewMemories.length > 0 || forcedMemoryLines.length > 0
        ? [...budgetedNewMemories, ...forcedMemoryLines]
        : [];
    if (newMemories.length > 0) {
        sections.push(['<new-memories>', ...newMemories, '</new-memories>'].join('\n'));
    }
    const newProfileLines = input.newProfileLines ?? [];
    if (newProfileLines.length > 0) {
        sections.push(['<new-user-profile>', ...newProfileLines, '</new-user-profile>'].join('\n'));
    }
    if (input.delta.length > 0) {
        const ordered = [...input.delta].sort((left, right) => right.createdAt - left.createdAt);
        sections.push([
            '<compartment-delta>',
            ...ordered.map(compartment => renderCompartment(compartment, input.now)),
            '</compartment-delta>',
        ].join('\n'));
    }
    if (sections.length === 0)
        return '';
    return [BASELINE_OPEN, ...sections, BASELINE_CLOSE].join('\n');
}
/** 基线块在消息文本中的索引（若携带）。 */
export function findBaselineRange(text) {
    const start = text.indexOf(BASELINE_OPEN);
    if (start === -1)
        return undefined;
    const close = text.indexOf(BASELINE_CLOSE, start + BASELINE_OPEN.length);
    if (close === -1)
        return undefined;
    return { start, end: close + BASELINE_CLOSE.length };
}
/** 从消息文本中剥离任何先前注入的基线块。 */
export function stripBaseline(text) {
    const range = findBaselineRange(text);
    if (range === undefined)
        return text;
    return (text.slice(0, range.start) + text.slice(range.end)).trim();
}
export class HistorianOutputError extends Error {
    constructor(message) {
        super(`magic-context historian output rejected: ${message}`);
        this.name = 'HistorianOutputError';
    }
}
function asTier(value, key) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new HistorianOutputError(`summary.${key} must be a non-empty string`);
    }
    return value.trim();
}
function asStringArray(value) {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value))
        throw new HistorianOutputError('facts/events must be arrays');
    return value.filter((item) => typeof item === 'string' && item.trim().length > 0)
        .map(item => item.trim());
}
/**
 * 事实形如 `{category, content}`（local-context-cost 的可提升形状）。
 *
 * 旧式纯字符串仍被 HISTORIAN 契约接受——返回 `["..."]` 的模型
 * 绝不能使整个运行失败——但它们不带类别，因此不可提升；
 * 它们保留为 `category: ''`，使隔间仍渲染它们，
 * 日志也能解释为何被跳过。未知类别同理原样保留：
 * local-context-cost 在提升时丢弃它们，而非解析时。
 */
function asFactArray(value) {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value))
        throw new HistorianOutputError('facts must be an array');
    const facts = [];
    for (const item of value) {
        if (typeof item === 'string') {
            const content = item.trim();
            if (content.length > 0)
                facts.push({ category: '', content });
            continue;
        }
        if (item !== null && typeof item === 'object') {
            const record = item;
            const content = typeof record.content === 'string' ? record.content.trim() : '';
            if (content.length === 0)
                continue;
            const category = typeof record.category === 'string' ? record.category.trim() : '';
            facts.push({ category, content });
        }
    }
    return facts;
}
/**
 * 对 JSON 风格文本为何不平衡的一行描述，用于失败日志。
 *
 * 四次实际发生的 `invalid-output` 失败（2026-10-08..10-10）
 * 都在输出的最后一个字符报告 JSON 语法错误——
 * 位置 = `outputChars - 1`——而日志保留的尾部却是良构结尾
 * （`...".` 后接 `}`）。解析器只有在更早处有未闭合时才在最后的 `}` 出错，
 * 所以文本两端看似完整而缺陷在中间，恰好是日志什么都没保留的地方。
 * 统计开启符与闭合符、同时在字符串字面量内忽略两者，
 * 把这一点变成已记录的事实，而不是关于模型的猜测。
 */
export function describeJsonImbalance(text) {
    const stack = [];
    let inString = false;
    let escaped = false;
    for (const char of text) {
        if (inString) {
            if (escaped)
                escaped = false;
            else if (char === '\\')
                escaped = true;
            else if (char === '"')
                inString = false;
            continue;
        }
        if (char === '"') {
            inString = true;
            continue;
        }
        if (char === '{' || char === '[') {
            stack.push(char);
            continue;
        }
        if (char === '}' || char === ']') {
            const want = char === '}' ? '{' : '[';
            if (stack.length === 0)
                return `unexpected '${char}'`;
            if (stack[stack.length - 1] !== want)
                return `'${stack[stack.length - 1]}' closed by '${char}'`;
            stack.pop();
        }
    }
    if (inString)
        return 'unterminated string';
    if (stack.length === 0)
        return '';
    const closers = new Map();
    for (const open of stack) {
        const close = open === '{' ? '}' : ']';
        closers.set(close, (closers.get(close) ?? 0) + 1);
    }
    return `unclosed ${[...closers.entries()].map(([close, count]) => `'${close}'×${String(count)}`).join('+')}`;
}
/**
 * 解析并校验历史学家响应。任何契约违例都会抛出 {@link HistorianOutputError}
 * ——运行随后 fail closed（无隔间行、无变更），
 * 而不是存储半份摘要。
 */
export function parseHistorianOutput(text) {
    const open = text.indexOf('{');
    const close = text.lastIndexOf('}');
    if (open === -1 || close <= open) {
        throw new HistorianOutputError('no JSON object found in the response');
    }
    let parsed;
    try {
        parsed = JSON.parse(text.slice(open, close + 1));
    }
    catch (error) {
        const imbalance = describeJsonImbalance(text.slice(open, close + 1));
        throw new HistorianOutputError(`invalid JSON (${errText(error)})${imbalance === '' ? '' : ` [${imbalance}]`}`);
    }
    if (parsed === null || typeof parsed !== 'object') {
        throw new HistorianOutputError('response is not a JSON object');
    }
    const record = parsed;
    const summary = record.summary;
    if (summary === null || typeof summary !== 'object') {
        throw new HistorianOutputError('summary must be an object with p1..p4');
    }
    const tiers = summary;
    const importanceRaw = record.importance;
    const importance = typeof importanceRaw === 'number' && Number.isFinite(importanceRaw)
        ? Math.min(100, Math.max(0, Math.round(importanceRaw)))
        : importanceRaw === undefined
            ? 50
            : undefined;
    if (importance === undefined)
        throw new HistorianOutputError('importance must be a number when present');
    return {
        tiers: {
            p1: asTier(tiers.p1, 'p1'),
            p2: asTier(tiers.p2, 'p2'),
            p3: asTier(tiers.p3, 'p3'),
            p4: asTier(tiers.p4, 'p4'),
        },
        importance,
        facts: asFactArray(record.facts),
        events: asStringArray(record.events),
        // WP5：在此字段存在前写的每份摘要中都缺失，也出现在任何
        // 通过省略空数组来遵循指令的模型上。
        userObservations: asStringArray(record.userObservations),
    };
}
