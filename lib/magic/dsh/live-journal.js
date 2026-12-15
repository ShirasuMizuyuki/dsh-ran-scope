/**
 * 实时日志包装器——为何存在（在此适配器上实测）：
 *
 * `journal.*` 叶子被声明为 `.volatile()`，以便设置表单能编辑它们，
 * 但仅 volatile 的提交绝不会重新挂载插件——而日志过去
 * 在 `apply()` 内只构造一次，因此每次表单编辑都保存干净，
 * 随后在下次应用启动前毫无作用（“死选项”审计，2026-10-10）。
 * 包装器把打开/关闭和旋钮读取移到使用时刻：
 *
 *  - `enabled`：false 立即停止记录；true 在下次写入时惰性（重新）打开日志。
 *  - `level` / `mirror`：作为 GETTER 传给 `openJournal`，因此编辑
 *    作用于紧接着的条目（无需重开）。
 *  - `retentionDays`：过去只在打开时运行的清理会在
 *    写入首次观察到配置值变化时重新运行（下限为 1
 *    天，使手动 YAML 的误写零不能清空整张表）。
 *
 * 有一个刻意的不对称：当日志在启动时被禁用，适配器仍然接线
 * `journal: undefined`（见 index.ts）——维护节拍将缺失日志视为“不运行”，
 * 而启动时的退出选择必须继续就是这个意思。
 * 此包装器只服务于启动时日志已开启的组合。
 */
import { join } from 'node:path';
import { openJournal } from "../core/journal.js";
import { liveBoolean, liveNumber, liveString } from "./volatile.js";
import { errText } from "../core/types.js";
export function liveJournal(options) {
    const { config, stores, storeDir, logger } = options;
    const desiredRetention = () => Math.max(1, liveNumber(config.journal?.retentionDays, 30));
    let inner;
    let lastRetention;
    /** 惰性（重新）打开日志；保留值变化时重新清理。 */
    const ensure = () => {
        if (inner === undefined) {
            inner = openJournal({
                stores,
                level: () => liveString(config.journal?.level, 'info'),
                mirrorPath: () => liveBoolean(config.journal?.mirror, true)
                    ? join(storeDir, 'activity.log')
                    : undefined,
                retentionDays: desiredRetention(),
                logger,
            });
            lastRetention = desiredRetention();
            return inner;
        }
        const retention = desiredRetention();
        if (retention !== lastRetention) {
            lastRetention = retention;
            try {
                const pruned = stores.pruneJournal(Date.now() - retention * 24 * 60 * 60_000);
                if (pruned > 0) {
                    logger?.info(`magic-context journal: pruned ${String(pruned)} entries past ${String(retention)}d retention (retention edited at runtime)`);
                }
            }
            catch (error) {
                logger?.warn(`magic-context journal: retention re-prune failed: ${errText(error)}`);
            }
        }
        return inner;
    };
    const record = (level, kind, summary, data, sessionId) => {
        if (liveBoolean(config.journal?.enabled, true) === false)
            return;
        ensure().record(level, kind, summary, data, sessionId);
    };
    return {
        get enabled() { return liveBoolean(config.journal?.enabled, true) !== false; },
        record,
        info: (kind, summary, data, sessionId) => record('info', kind, summary, data, sessionId),
        warn: (kind, summary, data, sessionId) => record('warn', kind, summary, data, sessionId),
        error: (kind, summary, data, sessionId) => record('error', kind, summary, data, sessionId),
        tail: (limit = 50, sessionId) => inner?.tail(limit, sessionId) ?? [],
        byKind: since => inner?.byKind(since) ?? [],
        get mirrorPath() {
            return liveBoolean(config.journal?.mirror, true) ? join(storeDir, 'activity.log') : undefined;
        },
    };
}
