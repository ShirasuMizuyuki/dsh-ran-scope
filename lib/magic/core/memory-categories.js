/**
 * local-context-cost 的记忆分类法，逐字复制，以便适配器能够
 * 写入 local-context-cost 会接受的行，而无需导入其 TypeScript。
 *
 * 事实来源（有意保持同步，以
 * `memory-bridge.ts` 中的模式版本围栏作为绊线）：`packages/plugin/src/features/
 * local-context-cost/memory/constants.ts` + `normalize-hash.ts`。
 *
 * 契约版本：MC 存储模式 v95（见 MEMORY_SCHEMA_MAX_VERSION）。
 */
/** v2 分类法——新写入唯一可用的类别。 */
export const V2_MEMORY_CATEGORIES = [
    'PROJECT_RULES',
    'ARCHITECTURE',
    'CONSTRAINTS',
    'CONFIG_VALUES',
    'NAMING',
];
/**
 * 历史记录器可提升的类别。旧值仍可提升，
 * 以便 v2 之前的行和残留的旧写入继续工作（MC: constants.ts:17）。
 */
export const PROMOTABLE_CATEGORIES = [
    ...V2_MEMORY_CATEGORIES,
    'ARCHITECTURE_DECISIONS',
    'CONFIG_DEFAULTS',
    'USER_PREFERENCES',
    'USER_DIRECTIVES',
    'ENVIRONMENT',
    'WORKFLOW_RULES',
    'KNOWN_ISSUES',
];
/** 注入记忆时使用的渲染/优先级顺序（MC: CATEGORY_PRIORITY）。 */
export const MEMORY_CATEGORY_PRIORITY = [
    ...V2_MEMORY_CATEGORIES,
    'USER_DIRECTIVES',
    'USER_PREFERENCES',
    'CONFIG_DEFAULTS',
    'ARCHITECTURE_DECISIONS',
    'ENVIRONMENT',
    'WORKFLOW_RULES',
    'KNOWN_ISSUES',
];
export const MEMORY_CATEGORY_ORDER_UNKNOWN = 99;
export function memoryCategoryOrder(category) {
    const index = MEMORY_CATEGORY_PRIORITY.indexOf(category);
    return index === -1 ? MEMORY_CATEGORY_ORDER_UNKNOWN : index;
}
/** 各类别的 TTL（毫秒）；缺失 = 永久（MC: CATEGORY_DEFAULT_TTL）。 */
export const CATEGORY_DEFAULT_TTL = {
    WORKFLOW_RULES: 90 * 24 * 60 * 60 * 1000,
    KNOWN_ISSUES: 30 * 24 * 60 * 60 * 1000,
};
/**
 * 新行的 `expires_at`：只有旧版 TTL 类别会过期
 *（MC: promotion.ts:36-39 → `resolveExpiresAt`）。
 */
export function resolveExpiresAt(category, now) {
    const ttl = CATEGORY_DEFAULT_TTL[category];
    return ttl === undefined ? undefined : now + ttl;
}
/**
 * 应用于 HISTORIAN 提升行的 TTL（2026-10-16 用户决定）。
 *
 * 提升池单调增长且没有任何约束：在
 * 实时语料库上实测有 1,941 条非域行，其中 67% 的活跃行从未被召回，
 * 且 `expires_at` 非空的行恰好为零——契约的 TTL 表
 * 只覆盖两个旧类别，因此过期清理无事可做。
 * 现在每条提升的事实都带有 90 天窗口；仍在被
 * 重新观察到的事实会刷新它（见 `promoteFacts`），因此只有被遗弃的行会老去。
 */
export const HISTORIAN_MEMORY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * 被提升的历史记录器行的 `expires_at`：类别自身有 TTL 时用类别 TTL
 *（较短者优先——KNOWN_ISSUES 已经在 30 天后过期），否则用
 * 历史记录器窗口。与 `resolveExpiresAt` 不同，它绝不返回 undefined：
 * 每条提升行都会获得一个窗口。
 */
export function resolveHistorianExpiresAt(category, now) {
    return now + (CATEGORY_DEFAULT_TTL[category] ?? HISTORIAN_MEMORY_TTL_MS);
}
export function isPromotableCategory(category) {
    return typeof category === 'string' && PROMOTABLE_CATEGORIES.includes(category);
}
