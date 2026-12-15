/**
 * S(t) —— 共享记忆衰减分数，借自 mon3stera 的
 * local-context-cost `memory.js`，并按本适配器的契约重塑。
 *
 *   S = clamp(0, 100, I · (1 + α·ln(1 + k)) · exp(−(ln2/τ_eff)·Δt))
 *   τ_eff = τ / (1 + β·k)
 *
 * I 是共享存储的重要性（1–100）。命中次数 k 会减缓衰减并
 * 提高分数（LRU 式：用过的记忆不会腐烂）；τ 是类别
 * 半衰期（天），null = 永生；对于没有侧车统计的行，
 * 命中计数为零不会造成任何衰减（冷启动行受到优待，而非
 * 惩罚 —— 侧车无论如何都会在首次召回时填充）。
 *
 * 纯函数，无 I/O，且不导入 MC。分数只把关适配器的
 * 注入排名；它从不写入共享存储（写入者契约
 * 纪律）：低于阈值的行在此停止注入，并保持完全
 * 可搜索 —— 而一次将行抬回阈值以上的命中会在下次召回时
 * 取消其退役状态。
 */
/**
 * 半衰期默认值，将 mon3stera 的理念转译为 MC 的分类法：持久
 * 类别永生；精确值和名称会腐烂；旧有类别在存在时采用
 * MC TTL（KNOWN_ISSUES/WORKFLOW_RULES），否则采用保守的
 * 折中方案。
 *
 * 自 2026-10-13 的分发决策起，`enabled` 默认 TRUE：
 * 排名接管才是功能本身（仅有统计只是仪表板），语料库归
 * 插件所有，且影子遥测显示零回归。profile 中显式的
 * `false` 仍然优先。
 */
export const DEFAULT_MEMORY_SCORING = {
    enabled: true,
    alpha: 0.4,
    beta: 0.2,
    archiveThreshold: 2,
    halfLives: {
        PROJECT_RULES: null,
        ARCHITECTURE: null,
        CONSTRAINTS: null,
        CONFIG_VALUES: 60,
        NAMING: 90,
        USER_PREFERENCES: 14,
        WORKFLOW_RULES: 30,
        KNOWN_ISSUES: 30,
        ENVIRONMENT: 90,
    },
};
export function halfLifeFor(config, category) {
    const value = config.halfLives[category];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
/** 一条记忆的当前分数，基于共享存储的 1–100 刻度（钳制）。 */
export function scoreMemory(memory, config, now) {
    const importance = Number.isFinite(memory.importance) ? Math.max(0, memory.importance) : 0;
    const hits = Number.isInteger(memory.hits) && memory.hits > 0 ? memory.hits : 0;
    const boost = 1 + config.alpha * Math.log(1 + hits);
    const halfLifeDays = halfLifeFor(config, memory.category);
    let decay = 1;
    if (halfLifeDays !== null && memory.lastHitAt !== undefined) {
        const tauEff = halfLifeDays / (1 + config.beta * hits);
        const dtDays = Math.max(0, (now - memory.lastHitAt) / 86_400_000);
        decay = Math.exp(-(Math.LN2 / tauEff) * dtDays);
    }
    return Math.min(100, Math.max(0, importance * boost * decay));
}
