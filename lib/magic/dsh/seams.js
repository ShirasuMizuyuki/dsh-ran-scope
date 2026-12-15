import { randomUUID } from 'node:crypto';
/**
 * 适配器的应急带会作出反应的、与提供方无关的代码。特意在本地定义：
 * 此处的运行时导入会破坏跨仓库补丁叠加加载模式（适配器运行时不导入
 * 任何 `@deepseek-ai` 模块）。漂移防护：上游在 `@deepseek-ai/dsh-llm` 中持有此字符串
 * （导出为 CONTEXT_WINDOW_EXCEEDED_CODE）；接缝契约测试将其固定。
 */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED';
/** 接缝事件名称，集中管理，使重命名只触及一个文件。 */
export const DSH_EVENTS = {
    preStep: 'agent/pre-step',
    postToolExecute: 'tools/post-execute',
    sessionEvent: 'session/event',
    requestError: 'agent/request-error',
};
/**
 * 准入时的消息打标被刻意设为 ABSENT（于 2026-10-08 移除）。
 *
 * `tagUserMessage` 过去会在准入的用户批次前加上 `§N§ ` 前缀。那些
 * 句柄是死的：此适配器的每条回收通道都只针对表层工具结果解析标签，
 * 因此 `ctx_reduce` 会拒绝它们（"no such tool-output
 * tag on the current surface"）。然而该前缀是持久的，所以它会进入
 * 会话记录，并——通过 `session-title` 的确定性
 * 首提示回退（读取第一条 `source: 'user'` 消息）——进入会话标题。
 * opencode/pi 从无此问题，因为它们给每次调用的数组打标，主机随后丢弃；
 * DSH 从日志派生每个请求，因此此处打上的任何内容都无法保持不可见。
 * 工具结果仍携带其句柄：它们在落地时打标（`tools/post-execute`，index.ts），
 * 这是唯一有回收消费者的通道。裁定：`docs/dsh-port-feasibility-2026-10-06.md`
 * §7.4。
 */
/** 工具结果内容投影的打标副本。 */
export function tagToolResultContent(content, prefix, tag) {
    const firstText = content.findIndex(block => block.type === 'text');
    if (firstText === -1) {
        return [{ type: 'text', text: prefix(tag) }, ...content];
    }
    return content.map((block, index) => index === firstText && block.type === 'text'
        ? { ...block, text: `${prefix(tag)}${block.text}` }
        : block);
}
/**
 * 持久丢弃：将一个 `tool/result` 表层节点替换为引用原始事件的
 * 占位符，使重放能恢复完整保真结果
 * （DSH 中对 local-context-cost 的 `[dropped §N§]` + ctx_expand 的写法）。
 * 返回替换事件的 seq。
 */
export function replaceToolResultWithPlaceholder(session, targetSeq, placeholderText) {
    return replaceToolResultContent(session, targetSeq, [{ type: 'text', text: placeholderText }]);
}
const DROPPED_PATTERN = /^\[dropped §(\d+)§\]$/;
/**
 * 当内容是 `[dropped §N§]` 占位内容时返回其标签编号。
 * 占位符是适配器自己的落地格式（`dropPlaceholderContent`），
 * 因此检查精确并锚定于第一个块。
 */
export function dropTagOfContent(content) {
    const first = content[0];
    const firstText = first?.type === 'text' ? first.text : undefined;
    if (firstText === undefined)
        return undefined;
    const dropped = DROPPED_PATTERN.exec(firstText);
    return dropped === null ? undefined : Number(dropped[1]);
}
/**
 * 枚举当前工具结果表层节点（模型可见顺序——
 * `session.surface.nodes` 排除被遮蔽的日志事件，这正是
 * replace 校验器要求目标所处的位置）。
 * @param tagOf - 根据节点的 callId 解析其适配器标签。
 */
export function enumerateSurfaceToolResults(session, tagOf) {
    const nodes = [];
    const events = session.snapshotEvents();
    const toolNameByCallId = new Map();
    for (const event of events) {
        if (event.type === 'tool/call') {
            toolNameByCallId.set(event.data.callId, event.data.name);
        }
    }
    for (const seq of session.surface.nodes) {
        const event = events.find(candidate => candidate.seq === seq);
        if (event?.type !== 'tool/result')
            continue;
        const callId = event.data.message.toolCallId;
        const droppedTag = dropTagOfContent(event.data.message.content);
        const textLength = event.data.message.content.reduce((total, block) => total + (block.type === 'text' ? block.text.length : 0), 0);
        nodes.push({
            seq,
            callId,
            turn: event.data.turn,
            step: event.data.step,
            tagNumber: tagOf(callId),
            isPlaceholder: droppedTag !== undefined,
            droppedTag,
            ...toolNameByCallId.get(callId) === undefined ? {} : { toolName: toolNameByCallId.get(callId) },
            textLength,
        });
    }
    return nodes;
}
/**
 * 替换一个当前工具结果节点的内容，同时保留其完整的
 * 身份封套（surface 校验器将 tool/result 改写限制为
 * 仅 content 字段）。
 */
export function replaceToolResultContent(session, targetSeq, content) {
    const events = session.snapshotEvents();
    const original = events.find((event) => event.seq === targetSeq && event.type === 'tool/result');
    if (original === undefined) {
        throw new Error(`magic-context dsh adapter: seq ${targetSeq} is not a tool/result surface node`);
    }
    const { content: _replaced, ...messageRest } = original.data.message;
    const replacement = session.append('tool/result', {
        turn: original.data.turn,
        step: original.data.step,
        message: { ...messageRest, content: [...content] },
        ...original.data.error === undefined ? {} : { error: original.data.error },
        ...original.data.meta === undefined ? {} : { meta: original.data.meta },
    }, {
        surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq },
        sourceEventSeqs: [original.seq],
    });
    return replacement.seq;
}
/** `[dropped §N§]` 占位内容（local-context-cost 的规范字符串）。 */
export function dropPlaceholderContent(tagNumber) {
    return [{ type: 'text', text: `[dropped §${tagNumber}§]` }];
}
/** 占位节点引用的完整保真原始内容（若可恢复）。 */
export function originalContentOfPlaceholder(session, placeholderSeq) {
    const events = session.snapshotEvents();
    const node = events.find((event) => event.seq === placeholderSeq);
    if (node?.type !== 'tool/result')
        return undefined;
    const cited = node.sourceEventSeqs;
    if (cited === undefined || cited.length !== 1)
        return undefined;
    const original = events.find((event) => event.seq === cited[0]);
    if (original?.type !== 'tool/result')
        return undefined;
    return [...original.data.message.content];
}
/**
 * 已持久化工具调用的原始结果内容，从会话日志按调用身份
 * 解析——即 `ctx_expand` 的结果返回路径的读取侧。
 * 从不要求占位符仍存活：被丢弃节点的原始事件保留在日志中
 * （被遮蔽而非删除），旧式的原地恢复本身也是一个非占位符事件。
 *
 * 优先选择完整保真事件；当仅剩占位符时，沿其引用的来源追踪
 * （与 `originalContentOfPlaceholder` 使用的相同引用路径）。
 * 从不编造，也从不重新执行工具。
 */
export function originalContentOfToolCall(session, callId) {
    const events = session.snapshotEvents();
    const results = [];
    for (const event of events) {
        if (event.type !== 'tool/result')
            continue;
        if (event.data.message.toolCallId !== callId)
            continue;
        results.push(event);
    }
    if (results.length === 0)
        return { kind: 'missing-event' };
    let droppedTag;
    for (const event of results) {
        droppedTag ??= dropTagOfContent(event.data.message.content);
    }
    const withDrop = droppedTag === undefined ? {} : { droppedTag };
    // 该调用自身的完整保真结果（其落地记录，或旧式原地
    // 恢复）。占位符仅引用此类事件，因此第一个就是
    // 原始事件。
    for (const event of results) {
        if (dropTagOfContent(event.data.message.content) !== undefined)
            continue;
        return { kind: 'content', content: [...event.data.message.content], ...withDrop };
    }
    // 仅剩占位符：追踪最新引用的原始事件（落地
    // 在表层替换原始事件，但两者都留在日志中）。
    for (const event of [...results].reverse()) {
        const content = originalContentOfPlaceholder(session, event.seq);
        if (content === undefined)
            continue;
        if (dropTagOfContent(content) !== undefined)
            continue;
        return { kind: 'content', content, ...withDrop };
    }
    return { kind: 'missing-source', ...withDrop };
}
/**
 * 将一个 DSH 日志事件 seq 解析为已持久化的 `tool/result` 身份，而
 * 不读取其内容。三分结果让“无此 seq”区别于
 * “seq 存在但不是 tool/result”，供 `ctx_expand` 消息定位器使用；
 * 调用级占位符证据来自 `originalContentOfToolCall`。
 */
export function toolResultAt(session, seq) {
    const event = session.snapshotEvents().find(candidate => candidate.seq === seq);
    if (event === undefined)
        return { kind: 'unknown' };
    if (event.type !== 'tool/result')
        return { kind: 'not-tool-result', seq: event.seq };
    return { kind: 'tool-result', seq: event.seq, callId: event.data.message.toolCallId };
}
/** 压力计算所需的已记录请求封套信息。 */
export function requestContextOf(session) {
    const context = session.requestContext();
    if (context === undefined)
        return {};
    return {
        provider: context.provider,
        model: context.model,
        contextWindow: context.contextWindow,
    };
}
/** 从 `assistant/message` 持久事件读取的中性用量字段。 */
export function readUsageFields(event) {
    if (event.type !== 'assistant/message')
        return undefined;
    // 宽容读取：此辅助函数运行在 `session/event` 监听器中，主机
    // 会在每次追加时发出（包括用户自己的消息）。助手事件形状的
    // 漂移必须跳过用量行（fail-open；下一条
    // 助手消息会锚定新的一行），而不是向该发射抛出异常。
    const data = event.data;
    const source = data?.message?.source;
    const usage = data?.usage;
    if (source === undefined)
        return undefined;
    return {
        seq: event.seq,
        turn: data?.turn ?? 0,
        step: data?.step ?? 0,
        provider: source.provider,
        model: source.model,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        cacheReadTokens: usage?.cacheReadTokens,
        cacheWriteTokens: usage?.cacheWriteTokens,
    };
}
/** 判断一个 Cordis 上下文是否暴露此适配器所需的接缝表层。 */
export function probeDshSeams(ctx) {
    const problems = [];
    if (typeof ctx.on !== 'function')
        problems.push('ctx.on is not a function (Cordis event API missing)');
    if (typeof ctx.logger?.info !== 'function')
        problems.push('ctx.logger missing (diagnostics would be invisible)');
    return { ok: problems.length === 0, problems };
}
const ROLE_BY_TYPE = {
    'system/message': 'system',
    'developer/message': 'developer',
    'user/message': 'user',
    'assistant/message': 'assistant',
    'tool/result': 'tool',
};
const PLACEHOLDER_PATTERN = /^\[(?:dropped|compacted) §(?:C)?\d+§\]$/;
/**
 * 带消息的表层事件的消息内容块。
 *
 * 两种形状都很重要：只读取 `data.message.content` 会让每个用户节点
 * 的文本为空，从而静默禁用 `refreshBaseline` 的字节完全相同短路——
 * 即每次执行遍都会重写基线节点（新的 `mc-baseline-<uuid>` id，replaceGeneration++），
 * 而非保持缓存前缀不动（实测：docs/dsh-plugin-memory-goal-status）。
 */
function contentOf(event) {
    const data = event.data;
    return data?.message?.content ?? data?.content ?? [];
}
/** 表层事件的拼接文本，忽略 tool-call/reasoning 块。 */
export function textOfSurfaceEvent(event) {
    return contentOf(event)
        .filter((block) => block.type === 'text')
        .map(block => block.text)
        .join('\n');
}
/**
 * 带消息的表层事件的 `data.source.kind`。`user/message` 将
 * 消息本身作为其数据，因此 source 位于 `data.source`；其他
 * 消息类型将其包裹（`data.message.source`）。
 */
function sourceKindOf(event) {
    const data = event.data;
    const kind = data?.source?.kind ?? data?.message?.source?.kind;
    return typeof kind === 'string' ? kind : undefined;
}
/** 节点 `tool-call` 块所请求的提供方调用 id。 */
function toolCallIdsOf(blocks) {
    return blocks
        .filter((block) => block.type === 'tool-call')
        .map(block => block.id);
}
/** 一个节点视图；当事件不携带表层消息时为 undefined。 */
function surfaceNodeOf(seq, event) {
    const role = ROLE_BY_TYPE[event.type];
    if (role === undefined)
        return undefined;
    const text = textOfSurfaceEvent(event);
    const sourceKind = sourceKindOf(event);
    const blocks = contentOf(event);
    return {
        seq,
        type: event.type,
        role,
        text,
        hasText: text.trim().length > 0,
        isPlaceholder: PLACEHOLDER_PATTERN.test(text.trim()),
        hasToolCalls: blocks.some(block => block.type === 'tool-call'),
        ...(role === 'assistant' ? { toolCallIds: toolCallIdsOf(blocks) } : {}),
        ...(event.type === 'tool/result' ? { toolCallId: event.data.message.toolCallId } : {}),
        ...sourceKind === undefined ? {} : { sourceKind },
    };
}
/**
 * 按提供方可见顺序枚举当前表层。`session.surface.nodes`
 * 排除被遮蔽的事件，这正是历史学家可消化、
 * 发布通道可替换的实时窗口。
 */
export function enumerateSurfaceNodes(session) {
    const events = session.snapshotEvents();
    const bySeq = new Map(events.map(event => [event.seq, event]));
    const nodes = [];
    for (const seq of session.surface.nodes) {
        const event = bySeq.get(seq);
        if (event === undefined)
            continue;
        const node = surfaceNodeOf(seq, event);
        if (node !== undefined)
            nodes.push(node);
    }
    return nodes;
}
/**
 * 扩大窗口 `nodes[first..last]`，直到没有存活节点跨越
 * 窗口边界成对，并拉入孤立结果——某 `tool/result` 的
 * `toolCallId` 若没有任何存活助手请求，就再也无法配对，因此将其折叠进
 * 同一替换是让它离开传输的唯一办法。
 *
 * 为何存在：提供方会拒绝 `tool_result` 块
 * 缺少前一条助手消息中匹配 `tool_use` 的请求。发布一个切断了
 * 配对的区间会让一侧孤立，整个下一回合就会以
 * `invalid_request_error` 失败——2026-10-09 实测，当时丢弃占位符
 * （`[dropped §N§]`）在发布计算其位置区间前几刻将结果重排到了表层尾部。
 *
 * 扩大是位置区间操作——旧窗口与被拉入节点之间的一切
 * 都被同一替换遮蔽——因此窗口只增不减、从不分裂。
 * 孤立结果仅向前拉入，使窗口不能向后漂移到表层头部冻结的 m[0] 基线。
 * @returns 闭区间窗口；调用方必须据此切分 `nodes`。
 */
export function pairingClosedWindow(nodes, first, last) {
    const liveCallIds = new Set();
    for (const node of nodes) {
        for (const id of node.toolCallIds ?? [])
            liveCallIds.add(id);
    }
    let lo = first;
    let hi = last;
    let changed = true;
    while (changed) {
        changed = false;
        const windowCallIds = new Set();
        const windowResultIds = new Set();
        for (let i = lo; i <= hi; i += 1) {
            const node = nodes[i];
            if (node === undefined)
                continue;
            for (const id of node.toolCallIds ?? [])
                windowCallIds.add(id);
            if (node.toolCallId !== undefined)
                windowResultIds.add(node.toolCallId);
        }
        for (let i = 0; i < nodes.length; i += 1) {
            if (i >= lo && i <= hi)
                continue;
            const node = nodes[i];
            if (node === undefined)
                continue;
            const pairsWithWindow = (node.toolCallId !== undefined && windowCallIds.has(node.toolCallId))
                || (node.toolCallIds ?? []).some(id => windowResultIds.has(id));
            const stranded = node.toolCallId !== undefined && !liveCallIds.has(node.toolCallId) && i > hi;
            if (!pairsWithWindow && !stranded)
                continue;
            if (i < lo) {
                lo = i;
                changed = true;
            }
            if (i > hi) {
                hi = i;
                changed = true;
            }
        }
    }
    return { first: lo, last: hi };
}
/**
 * 其 tool-call id 没有任何存活助手请求的存活 `tool/result` 节点。
 *
 * 线上出现一个这样的节点就会让每个严格提供方请求失败
 * （`invalid_request_error: unexpected tool_use_id ... found in tool_result
 * blocks`）——这是唯一能让主对话瘫痪的适配器故障模式。
 * 当它非空时决策层会强制进入执行带，该遍的修复通道会清扫它。
 * 刻意保持轻量：不提取文本，因此前处理步骤能在每个模型步骤负担得起。
 */
export function wireStrandedResults(session) {
    const events = session.snapshotEvents();
    const bySeq = new Map(events.map(event => [event.seq, event]));
    const liveCallIds = new Set();
    for (const seq of session.surface.nodes) {
        const event = bySeq.get(seq);
        if (event?.type !== 'assistant/message')
            continue;
        for (const block of contentOf(event)) {
            if (block.type === 'tool-call')
                liveCallIds.add(block.id);
        }
    }
    const stranded = [];
    for (const seq of session.surface.nodes) {
        const event = bySeq.get(seq);
        if (event?.type !== 'tool/result')
            continue;
        const callId = event.data.message.toolCallId;
        if (!liveCallIds.has(callId))
            stranded.push({ seq, callId });
    }
    return stranded;
}
/**
 * 显式 seq 的节点视图，包含被遮蔽事件。重摘要通道
 * 会重新消化已离开表层的历史（替换引用它所遮蔽的事件，
 * 而它们永远留在日志中），因此
 * `enumerateSurfaceNodes`——实时窗口——无法服务它。
 * @param session - 其日志为事实来源的会话。
 * @param seqs - 要渲染的 seq，按应出现的顺序。
 * @returns 每个可解析的带消息事件一个节点，跳过其余。
 */
export function nodesForSeqs(session, seqs) {
    const events = session.snapshotEvents();
    const bySeq = new Map(events.map(event => [event.seq, event]));
    const nodes = [];
    for (const seq of seqs) {
        const event = bySeq.get(seq);
        if (event === undefined)
            continue;
        const node = surfaceNodeOf(seq, event);
        if (node !== undefined)
            nodes.push(node);
    }
    return nodes;
}
/**
 * 表层区间的提供方可见消息，按表层顺序——即重放进
 * 辅助（历史学家）调用的前缀，使请求保持为上一个路由请求的
 * 真前缀，从而复用提供方的 KV 缓存。
 *
 * 消息对象按原样传递（包含身份封套）：运行时从助手消息读取
 * `source.replayState`（packages/llm/llm/src/index.ts:985），
 * 缩减投影既会破坏它，也会丢失与缓存相关的字节。
 */
/**
 * 带消息表层事件的提供方消息，采用 `deriveEventMessage` 所用的
 * 完全形状（packages/core/session/src/surface.ts:132-145）：
 * `user/message` 将消息本身作为 `event.data`，而
 * system/developer/assistant/tool 将其包在 `data.message` 中。只读
 * 包裹形状会静默丢掉历史学家重放前缀中的每一个用户回合。
 */
function messageOf(event) {
    const data = event.data;
    if (data === undefined)
        return undefined;
    return event.type === 'user/message' ? data : data.message;
}
/**
 * 重放一组表层 seq 会产生的请求消息。
 *
 * 返回类型是 LLM 接缝自身的消息契约：这是适配器拥有的唯一线路
 * 边界，其消费者（历史学家）将结果直接送入 `ctx.llm.stream`。
 * 事件的负载以 `unknown` 到达，因此每条消息的类型转换发生在这里，
 * 而不是每个调用点。
 */
export function spanRequestMessages(session, seqs) {
    const events = session.snapshotEvents();
    const bySeq = new Map(events.map(event => [event.seq, event]));
    const messages = [];
    const requested = new Set();
    for (const seq of seqs) {
        const event = bySeq.get(seq);
        if (event === undefined)
            continue;
        if (ROLE_BY_TYPE[event.type] === undefined)
            continue;
        const message = messageOf(event);
        if (message === undefined)
            continue;
        // 请求是一道线路边界：提供方会拒绝工具结果，其
        // tool-call 不在同一请求中（`host: packages/core/session/src/
        // repair.ts:164` 陈述了镜像规则——“提供方拒绝悬空
        // 助手调用”）。此适配器控制的每条边都保持配对安全
        // （`planChunkSpans`，历史学家的区间扫描），但由更旧
        // 构建写出的表层仍可能含有内部孤立项：发布通道过去
        // 只引用被覆盖的子集，而实时日志带有它
        // 产生的 400。丢弃孤立项，而不是发送注定失败的请求。
        if (event.type === 'assistant/message') {
            const content = message.content ?? [];
            for (const block of content) {
                if (block.type === 'tool-call' && typeof block.id === 'string')
                    requested.add(block.id);
            }
        }
        else if (event.type === 'tool/result') {
            const callId = message.toolCallId;
            if (typeof callId === 'string' && !requested.has(callId))
                continue;
        }
        messages.push(message);
    }
    return messages;
}
/**
 * 插件注入的上下文来源——此适配器为其编写的每个
 * 合成节点使用的唯一形状（基线刷新、隔间发布、遍通知）。
 * `form`/`summary` 是主机的显示词汇
 * （ui-chat ContextBody.tsx:551-591；`notice` 是唯一会在折叠行渲染其
 * summary 的形式），而生产者标签来自 `kind`
 * （ui-chat conversation-nodes/event-projection.ts:60-76）。
 * 模型无论如何都继续读取完整内容：改变的只是呈现方式。
 *
 * 合成节点绝不能声称 `{ kind: 'user' }`。按契约它们仅对模型可见
 * （`session/src/surface.ts:80-85`：“替换副本保持
 * model-only”），但 `session-title` 会折叠日志寻找第一条
 * `source.kind === 'user'` 消息，从而把插件编写的节点计为
 * 作者材料。
 * @param summary - 折叠行的一句话说明。
 * @returns 持久的 source 对象。
 */
export function magicContextSource(summary) {
    return { kind: 'magic-context', form: 'notice', summary };
}
/**
 * 主机的压缩检查点来源（`@deepseek-ai/dsh-compaction`
 * checkpoint.ts:33 `compactCheckpointSource`）。与其他接缝常量一样
 * 本地定义：此适配器运行时不导入任何 `@deepseek-ai/*`
 * （patch-overlay 加载模式）。该标记是承重的——Chat 客户端
 * 正是通过此 kind 将压缩卡关联到其检查点
 * （ui-chat conversation-nodes/command.ts:82-92）——因此用
 * 任何其他来源写的检查点对该关联不可见。
 * @param compactionId - 所属的 `compaction/start … compaction/end` 身份。
 * @param sourceCommandId - 发起的手动命令（若存在）。
 * @returns 持久的 source 对象。
 */
export function compactCheckpointSource(compactionId, sourceCommandId) {
    return {
        kind: 'compact-checkpoint',
        compactionId,
        ...sourceCommandId === undefined ? {} : { sourceCommandId },
    };
}
/**
 * 用一个全新的 `user/message` 节点替换表层区间，引用每个
 * 被遮蔽事件。区间以其首末当前节点的 seq 表示
 * （表层位置——校验器接受任一数字顺序）。返回替换事件的 seq。
 * @param source - 合成节点的持久来源：此适配器自己的节点用 `magicContextSource`，
 * 真实压缩检查点用 `compactCheckpointSource`。绝不 `{ kind: 'user' }`（见 `magicContextSource`）。
 */
export function replaceSurfaceRange(session, firstSeq, lastSeq, content, shadowed, id, source) {
    const replacement = session.append('user/message', {
        id,
        role: 'user',
        content: [...content],
        source,
    }, {
        surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: lastSeq },
        sourceEventSeqs: [...shadowed],
    });
    return replacement.seq;
}
/** 新的合成节点身份（会话校验消息形状，而非 id）。 */
export function syntheticNodeId(prefix) {
    return `${prefix}-${randomUUID()}`;
}
