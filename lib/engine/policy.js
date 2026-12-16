/** 压缩触发策略：阈值、强制阈值、手动与冷却。 */
export function pressureOf(usedTokens, contextWindow) {
  if (!(contextWindow > 0) || !Number.isFinite(usedTokens)) return { ratio: null, percent: null };
  const ratio = Math.max(0, usedTokens / contextWindow);
  return { ratio, percent: Math.round(ratio * 1000) / 10 };
}
export function evaluatePolicy({ usedTokens, contextWindow, config, manual = false, now, lastCompactionAt }) {
  const mode = config?.engine?.enabled ?? 'shadow';
  if (mode === 'off') return { active: false, mode, trigger: false, level: 'off', reason: 'engine disabled' };
  const { ratio, percent } = pressureOf(usedTokens, contextWindow);
  const exec = Number(config?.engine?.executeThreshold ?? 65);
  const force = Number(config?.engine?.forceThreshold ?? 85);
  const pct = ratio === null ? 0 : ratio * 100;
  // 手动忽略冷却与阈值；自动与 force 都受冷却约束（冷却优先于压力判断）。
  if (manual) return { active: true, mode, trigger: true, level: 'manual', pressure: percent, reason: 'manual wrapup' };
  const cooldownMs = Math.max(0, Number(config?.engine?.cooldownSec ?? 180)) * 1000;
  if (lastCompactionAt !== undefined && now - lastCompactionAt < cooldownMs) {
    return { active: false, mode, trigger: false, level: 'cooldown', pressure: percent, reason: `cooldown ${Math.ceil((cooldownMs - (now - lastCompactionAt)) / 1000)}s remaining` };
  }
  if (pct >= force) return { active: true, mode, trigger: true, level: 'force', pressure: percent, reason: `pressure ${percent}% >= force ${force}%` };
  if (pct >= exec) return { active: true, mode, trigger: true, level: 'auto', pressure: percent, reason: `pressure ${percent}% >= execute ${exec}%` };
  return { active: false, mode, trigger: false, level: 'idle', pressure: percent, reason: `pressure ${percent === null ? 'unknown' : percent + '%'} below execute ${exec}%` };
}
