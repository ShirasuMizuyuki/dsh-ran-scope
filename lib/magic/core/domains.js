/**
 * 适配器的全局域：`user`（个人）、`org`（组织
 * 知识）、`machine`（本机环境）。
 *
 * 显示命名（2026-10-25，docs/domain-naming-work-global-2026-10-25.md）：
 * 轴是受众，而非分发范围——`machine` 显示为全局/global
 * （本机上的每个项目），`org` 显示为工作/work（人工精选的工作
 * 项目成员集合）。下方内部 token 是存储键，绝不重命名。
 *
 * 为何存在域
 * ------------------------
 * *全局*记忆是不由任何单个项目拥有的记忆。Magic
 * Context 只交付了这样一条通道——用户 profile——因为 profile
 * “处处适用”，因此不需要激活规则。组织
 * 知识不具备该属性：公司数据库指针必须在开源项目的会话中
 * 不可见。因此域轴只回答一个问题——**在什么情况下它应该可见？**——
 * 并刻意不回答“它是关于什么的”（那是 `category`）。
 *
 * 一个域 = 一条激活规则 + 一个预算 + 由其派生的一个上限。
 * 种类集合刻意封闭为三种：新的种类必须用独立的激活规则、受众和预算
 * 证明自己的位置。
 *
 * 见 docs/dsh-plugin-platform-takeover-and-global-domains-2026-10-09.md。
 */
import { V2_MEMORY_CATEGORIES } from "./memory-categories.js";
/** 全局域的封闭集合。 */
export const DOMAIN_KINDS = ['user', 'org', 'machine'];
export function isDomainKind(value) {
    return typeof value === 'string' && DOMAIN_KINDS.includes(value);
}
/**
 * 每个域的*渲染*令牌预算。这是组合后的
 * 基线必须遵守的数值；它们与上限的来源（见下）不同，
 * 因为 `user` 跨两个块渲染（m[0] profile + m[1] 增量），同时
 * 仍是一个经过整理的较小集合。
 */
export const DEFAULT_DOMAIN_BUDGET_TOKENS = {
    user: 5000,
    org: 768,
    machine: 512,
};
/**
 * 域上限所依据的整理目标。它有意与 `user` 的
 * 渲染预算不同：profile 在 4000 令牌的 m[0] 预算下渲染，
 * 但无限制的行为备注集合并不是整理过的
 * profile——上限必须是表达为令牌目标的产品决策。
 */
export const DEFAULT_DOMAIN_CAP_BUDGET_TOKENS = {
    user: 750,
    org: 768,
    machine: 500,
};
/** 一条渲染记忆行的估计令牌数（内容 + 列表开销）。 */
export const DOMAIN_TOKENS_PER_LINE = 20;
/** 保留在上限预算以下的余量，使域永远不会正好顶到上限。 */
export const DOMAIN_CAP_SAFETY = 0.8;
/**
 * 域的上限是派生的，绝不拍脑袋选定：它是上限
 * 预算能容纳的行数，并保留余量。非有限和非正预算
 * 会坍缩到一行下限，而不是零（什么都装不下的域
 * 会静默拒绝每个候选）。
 */
export function deriveDomainCap(capBudgetTokens) {
    if (!Number.isFinite(capBudgetTokens) || capBudgetTokens <= 0)
        return 1;
    return Math.max(1, Math.floor((capBudgetTokens / DOMAIN_TOKENS_PER_LINE) * DOMAIN_CAP_SAFETY));
}
export function defaultDomainCap(kind) {
    return deriveDomainCap(DEFAULT_DOMAIN_CAP_BUDGET_TOKENS[kind]);
}
/** 在共享存储中拥有某域记录行的提供器标识。 */
export function domainIdentity(kind) {
    return `dir:global:${kind}`;
}
/** 允许列表缺失时意味着什么（契约自身的列默认值）。 */
export const DEFAULT_SHARE_CATEGORIES = ['CONSTRAINTS'];
/**
 * 按契约的失败关闭约定解析共享允许列表
 * （上游 `normalizeShareCategories`，workspaces.ts:69-97）：
 *
 *   缺失/null  -> 默认允许列表
 *   格式错误、不是数组或出现任何未知类别 -> `[]`，不共享任何内容
 *
 * 这种不对称是有意且关键的：损坏的允许列表绝不能
 * 悄悄扩大跨项目可见的内容。
 */
export function parseShareCategories(raw) {
    if (raw === null || raw === undefined)
        return [...DEFAULT_SHARE_CATEGORIES];
    if (typeof raw !== 'string')
        return [];
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return [];
    }
    if (!Array.isArray(parsed))
        return [];
    const valid = new Set(V2_MEMORY_CATEGORIES);
    const categories = [];
    for (const item of parsed) {
        if (typeof item !== 'string' || !valid.has(item))
            return [];
        if (!categories.includes(item))
            categories.push(item);
    }
    return categories.sort((left, right) => left.localeCompare(right));
}
/**
 * 序列化允许列表以供存储，拒绝未知类别。这也是
 * 发布时预检查：不在允许列表中的类别会被写入，然后永远不可见，
 * 这是静默失败——因此在此处拒绝。
 */
export function serializeShareCategories(categories) {
    const valid = new Set(V2_MEMORY_CATEGORIES);
    for (const category of categories) {
        if (!valid.has(category)) {
            throw new Error(`unknown share category '${category}' (allowed: ${V2_MEMORY_CATEGORIES.join(', ')})`);
        }
    }
    return JSON.stringify([...new Set(categories)].sort((left, right) => left.localeCompare(right)));
}
