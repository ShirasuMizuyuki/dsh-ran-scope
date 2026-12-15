export const DEFAULT_POLICY = {
    executeThreshold: 65,
    forceThreshold: 85,
    assumedContextWindow: 256_000,
    ttlMs: 5 * 60_000,
    protectedToolResults: 8,
    historianProtectedNodes: 8,
    historianMinNodes: 3,
    historianTimeoutMs: 120_000,
    historianMaxTokens: 8192,
    historianMaxTokensCeiling: 32_768,
    historianAssumedWindow: 128_000,
    historianMinBudgetTokens: 5_000,
    baselineTokens: 2000,
    memoryBudgetTokens: 8000,
    memoryLimit: 40,
    forceWaitReadyMs: 0,
};
/**
 * 请求的总输入 token，即提供者按窗口计数的量：DSH TokenUsage 将输入分为
 * 未缓存输入加上缓存读/写，因此压力必须求和三者（MC 的 OpenCode 用量数字
 * 已经是总数；这里是同一数量的重新组装）。
 */
export function totalInputTokens(usage) {
    return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}
/** 相对于模型上下文窗口的使用百分比，未知时为 undefined。 */
export function pressurePercent(latest, contextWindow) {
    if (latest === undefined || contextWindow === undefined || contextWindow <= 0)
        return undefined;
    const total = totalInputTokens(latest);
    if (total <= 0)
        return 0;
    return (total / contextWindow) * 100;
}
/**
 * 压力计算的分母：路由模型披露的窗口，或
 * 未披露时的 {@link PressurePolicy.assumedContextWindow}（也包括
 * 占位 0 或非有限读数）。
 *
 * 每个压力读取器都通过这里解析，因此一个数字统辖轮次
 * 决策、其 journal 行和 `/ctx-status`。需要事实本身——
 * 即披露的 DSH 路由窗口——的调用者仍读取 `contextWindow`。
 */
export function pressureWindowTokens(contextWindow, policy) {
    return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
        ? contextWindow
        : policy.assumedContextWindow;
}
/**
 * 一个轮次决策。对应 MC 的调度器：在阈值时执行，或
 * 当空闲时钟（上次已服务响应，而非上次准备请求）
 * 越过缓存 TTL 时；否则推迟。
 *
 * 铁律：适配器绝不能留下无法配对的主 wire。一个
 * 被搁浅的 `tool_result` 会让每个严格提供者请求 400，因此任何实时
 * wire 缺陷都会在考虑压力之前强制进入 execute 区间。
 */
export function decidePass(args) {
    if ((args.wireDefects ?? 0) > 0)
        return { kind: 'execute', reason: 'wire-repair' };
    if (args.latest === undefined)
        return { kind: 'defer', reason: 'no-usage' };
    if (args.pressure === undefined)
        return { kind: 'defer', reason: 'no-window' };
    if (args.pressure >= args.policy.executeThreshold)
        return { kind: 'execute', reason: 'execute-threshold' };
    if (args.now - args.latest.recordedAt > args.policy.ttlMs) {
        return { kind: 'execute', reason: 'cache-ttl-expired' };
    }
    return { kind: 'defer', reason: 'below-threshold' };
}
/**
 * 解析 MC 的丢弃范围语法：“3-5,8,12-15” → 唯一的标签号。
 *
 * 默认升序（`ctx_reduce` 契约：批次顺序无关）。
 * `ctx_expand` 传 `preserveOrder`，因为其载荷按请求
 * 顺序连接（契约 D4/Q3），因此 “9,2” 必须保持 9 在 2 之前。
 */
export function parseTagRanges(input, options) {
    const tags = [];
    const seen = new Set();
    const add = (tag) => {
        if (seen.has(tag))
            return;
        seen.add(tag);
        tags.push(tag);
    };
    for (const part of input.split(',')) {
        const token = part.trim();
        if (token.length === 0)
            continue;
        const range = token.match(/^(\d+)-(\d+)$/);
        if (range !== null) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start > 10_000)
                continue;
            for (let tag = start; tag <= end; tag++)
                add(tag);
            continue;
        }
        if (/^\d+$/.test(token)) {
            const tag = Number(token);
            if (tag >= 1)
                add(tag);
        }
    }
    return options?.preserveOrder === true ? tags : tags.sort((a, b) => a - b);
}
