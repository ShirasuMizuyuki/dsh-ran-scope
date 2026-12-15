/**
 * 路由健康——易变的“此路由配额已耗尽”观察通道。
 *
 * 这里有两个决策，都刻意很小：
 *
 *  1. **什么算配额耗尽。** 仅措辞——DSH 自身识别的规范
 *     提供方中性措辞族（`insufficient
 *     quota/balance/credits`、`quota/usage limit exceeded…`），加上此部署实际产生的
 *     中文限额措辞（`已达到 7 天使用上限`）。
 *     瞬时节流不算：`quota resets in one minute` 说明路由
 *     还活着，因此绝不能触发跳过（DSH 自己的分类器也做同样区分）。
 *
 *  2. **一次观察保持多久。** 固定保持，不持久化。
 *     信号的拥有者是真实流量——主机的 `agent/request-error` 事件
 *     在主线对话持续于该路由失败时会不断重新触发，而没有流量时
 *     保持期过后就自然失效。这正是要点：外部重置的配额
 *     （管理员重置、启用按量付费、提前恢复）不能被过期猜测困住，
 *     因为没有会过期的持久状态——最坏情况只是跳过一轮
 *     保持期内的维护，而维护节拍的下一次探测会
 *     以一次廉价被拒请求的代价重新发现真相。
 */
/**
 * 配额耗尽措辞。`detail` 是失败表层暴露的任何内容
 * （优先消息，代码作回退）——调用方拼接各自内容。
 */
export function isQuotaExhaustedDetail(detail) {
    return /insufficient[\s_-]*(?:quota|balance|credits?)/i.test(detail)
        || /(?:quota|usage[\s_-]*limit)[\s_-]*(?:exceeded|exhausted|reached)/i.test(detail)
        || /exceed(?:ed|s)?[\s_-]*(?:(?:your|the)[\s_-]*)?(?:current[\s_-]*)?quota/i.test(detail)
        || /(?:balance|credits?)[\s_-]*(?:exhausted|depleted)/i.test(detail)
        || /使用上限|额度(?:已)?(?:用尽|耗尽)|余额不足/.test(detail);
}
/** 一次配额观察抑制维护通道的时长。 */
export const ROUTE_QUOTA_HOLD_MS = 45 * 60_000;
/**
 * 观察映射表。按设计易失：进程生命周期，无持久化、
 * 无重置时间解析。`now` 始终注入，使保持可测试。
 */
export class RouteHealth {
    quotaAt = new Map();
    /** 为一个提供方开启跳过。幂等；最新观察胜出。 */
    observeQuotaFailure(provider, at) {
        if (provider.length === 0)
            return;
        this.quotaAt.set(provider, at);
    }
    /**
     * 此提供方最近一次配额观察距今的毫秒数（若该观察仍在保持期内）；
     * 路由未被抑制时为 `undefined`（无观察或观察已过期）。
     */
    quotaSince(provider, now, holdMs = ROUTE_QUOTA_HOLD_MS) {
        const at = this.quotaAt.get(provider);
        if (at === undefined)
            return undefined;
        const age = now - at;
        return age >= 0 && age < holdMs ? age : undefined;
    }
    /** 只读副本，用于日志和 doctor 界面。 */
    snapshot(now, holdMs = ROUTE_QUOTA_HOLD_MS) {
        const out = new Map();
        for (const [provider, at] of this.quotaAt) {
            if (now - at < holdMs)
                out.set(provider, at);
        }
        return out;
    }
}
/**
 * 维护节拍实际使用的跳过决策——刻意比观察更窄。
 * 事件携带提供方但不携带模型，而配额是路由范围（提供方/模型）：
 * 实际 2026-10-09 事故中 provider-a/model-a 耗尽而 provider-a/model-b
 * 正常验证，按提供方作键的跳过本会抑制这条实时路由。
 * 因此观察只能抑制主线对话自身的精确路由：
 * 节拍路由的提供方和模型都必须等于最后一个会话路由，
 * 且观察必须针对该提供方。与主线对话不一致的固定路由
 * 从不跳过——一次廉价的被拒请求胜过悄悄卡死一条可用路由。
 */
export function quotaSkipSince(health, tickRoute, lastSessionRoute, now, holdMs = ROUTE_QUOTA_HOLD_MS) {
    if (tickRoute === undefined || lastSessionRoute === undefined)
        return undefined;
    if (tickRoute.provider !== lastSessionRoute.provider || tickRoute.model !== lastSessionRoute.model)
        return undefined;
    return health.quotaSince(tickRoute.provider, now, holdMs);
}
/**
 * 维护通道的路由，每节拍解析一次。
 *
 * 显式优先于跟随：固定的 `maintenance.verifyProvider`
 * 胜出（它是回滚杠杆），主线对话的最新路由为默认，
 * 两者都不可用意味着该通道只运行无 LLM 的步骤——正是既有行为。
 * “最新”在并发会话间为后见者胜出，这对只要求
 * “用户当前信任的路由”的通道足够。
 */
export function resolveMaintenanceRoute(explicit, lastSession) {
    if (explicit !== undefined && explicit.provider.length > 0 && explicit.model.length > 0)
        return explicit;
    if (lastSession !== undefined && lastSession.provider.length > 0 && lastSession.model.length > 0)
        return lastSession;
    return undefined;
}
