/**
 * 何时一条上下文压力读数值得写入日志行。
 *
 * 宿主的 `contextPressure` 投影几乎每一步都会变化，
 * 监听器过去会记录每个不同读数：在重度工作期间实测约 10 行/分钟
 *（2026-10-07 有 2,516 行，2026-10-08 的 44 分钟内有 413 行）。
 * 仪表只需要真正新的读数，因此当读数与上一次
 * 已记录读数至少相差 {@link CONTEXT_PRESSURE_MIN_DELTA_TOKENS}
 * 或窗口的 {@link CONTEXT_PRESSURE_MIN_DELTA_RATIO} 时才记录——
 * 此外窗口本身变化时记录，会话首次读数总是记录。
 *
 * 面板读取最新行，因此可见代价是仪表可能滞后
 * 最多该阈值（≤ 窗口的 0.25%）；收益是日志
 * 中的压力历史可读，而不是一面几乎相同的行墙。
 */
/** 绝对下限：低于此值的变化无论窗口大小都是噪声。 */
export const CONTEXT_PRESSURE_MIN_DELTA_TOKENS = 512;
/** 相对门控：让阈值在超大窗口上仍有意义。 */
export const CONTEXT_PRESSURE_MIN_DELTA_RATIO = 0.0025;
/** 仪表会显示的令牌数：投影自身的偏好顺序。 */
export function pressureUsedTokens(reading) {
    return reading.projectedTokens ?? reading.pressureTokens ?? 0;
}
export function shouldLogContextPressure(previous, reading) {
    const used = pressureUsedTokens(reading);
    const window = reading.contextWindow ?? 0;
    // 会话的首次读数总是值得记录一行（它锚定仪表）。
    if (previous === undefined)
        return true;
    // 窗口变化是另一项测量，而不是小幅移动。
    if (window !== previous.window)
        return true;
    const delta = Math.abs(used - previous.used);
    return delta >= Math.max(CONTEXT_PRESSURE_MIN_DELTA_TOKENS, Math.round(window * CONTEXT_PRESSURE_MIN_DELTA_RATIO));
}
