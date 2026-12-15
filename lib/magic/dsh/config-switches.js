import { liveBoolean, liveNumber } from "./volatile.js";
import { vectorBackfillEnabled } from "./maintenance-wiring.js";
/** 每个被跟踪的开关。布尔值在 `went-off` 时告警；其余只报告变化。 */
export const SWITCH_KEYS = [
    'write',
    'autoPromote',
    'embedBackfill',
    'vectorBackfill',
    'scoring',
    'userRender',
    'userCollect',
    'userReview',
    'machine',
    'machineAutoStage',
    'forceWaitMs',
];
/** 本次挂载有效的开关值，默认值已应用。 */
export function buildSwitchSnapshot(config) {
    return {
        write: liveBoolean(config.memory?.write, true),
        autoPromote: liveBoolean(config.memory?.autoPromote, true),
        embedBackfill: liveBoolean(config.memory?.embedBackfill, true),
        vectorBackfill: vectorBackfillEnabled(config.memory),
        scoring: liveBoolean(config.memory?.scoring?.enabled, true),
        userRender: liveBoolean(config.memory?.global?.user?.render, true),
        userCollect: liveBoolean(config.memory?.global?.user?.collect, true),
        userReview: liveBoolean(config.memory?.global?.user?.review, true),
        machine: liveBoolean(config.memory?.global?.machine?.enabled, true),
        machineAutoStage: liveBoolean(config.memory?.global?.machine?.autoStage, true),
        // liveNumber 会解包 schemastery 易变引用——原始读取
        // 会把引用对象序列化进启动行（12:31 实测：
        // 已退役的 guard-mode 开关到达时是 {"get":"[depth]"}）。解包
        // 规则在这里的每个易变字段上仍然适用。
        forceWaitMs: liveNumber(config.policy?.forceWaitReadyMs, 0),
    };
}
/** 对两次快照之间的变化进行分类；相同的值不产生任何行。 */
export function diffSwitches(before, after) {
    const rows = [];
    for (const key of SWITCH_KEYS) {
        // 快照值按构造只可能是 boolean | string | number。
        const was = before[key];
        const now = after[key];
        if (was === undefined || now === undefined || was === now)
            continue;
        if (typeof was === 'boolean' && typeof now === 'boolean') {
            rows.push({ key, before: was, after: now, severity: was && !now ? 'went-off' : 'came-on' });
        }
        else {
            rows.push({ key, before: was, after: now, severity: 'changed' });
        }
    }
    return rows;
}
/** 保存上一次挂载的 JSON 快照的 meta 表键。 */
export const SWITCH_SNAPSHOT_META_KEY = 'switch_snapshot';
