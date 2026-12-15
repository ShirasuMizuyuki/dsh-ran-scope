/**
 * 易变引用读取器与决策点策略解析器
 * （从 index.ts 原样移出，以便每个接线模块以同样的方式读取配置）。
 * Schemastery 的易变字段以活跃引用形式到达；
 * `live*` 辅助函数会解包它们（递归——嵌套对象每一层都会包装），
 * 这样设置表单的编辑无需重新挂载即可生效。
*/
import { DEFAULT_POLICY } from "../core/policy.js";
/** 与 {@link liveNumber} 相同，但用于字符串（如日志级别这样的易变枚举）。 */
export function liveString(value, fallback) {
    const resolved = liveValue(value);
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : fallback;
}
/**
 * 解包一条 schemastery 易变引用链。嵌套配置对象每一层都会包装，
 * 因此 `config.a?.b?.c` 可能返回一个引用，其 `.get()`
 * 本身又是引用——只解引用一次并不总是够（实测：
 * `maintenance.verifyProvider` 在单次解包时打印了 `[object Object]`）。
*/
export function liveValue(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return liveValue(value.get());
    }
    return value;
}
/** 读取一个可能是普通数字或易变引用的值。 */
export function liveNumber(value, fallback) {
    const resolved = liveValue(value);
    return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : fallback;
}
/** 与 {@link liveNumber} 相同，但用于布尔值（易变开关）。 */
export function liveBoolean(value, fallback) {
    if (typeof value === 'boolean')
        return value;
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        const current = value.get();
        if (typeof current === 'boolean')
            return current;
    }
    return fallback;
}
/**
 * 实时读取 provider/model 路由固定项。
 *
 * 只有当两半都非空时，固定项才是固定项（与宿主
 * 对维护路由应用的规则相同）：否则半填的一对会作为路由传给
 * 历史学家，并以 "no configured model" 导致运行失败。`undefined` 表示
 * “跟随会话路由”。
*/
export function liveRoute(provider, model) {
    const providerValue = typeof provider === 'string' ? provider : liveString(provider, '');
    const modelValue = typeof model === 'string' ? model : liveString(model, '');
    return providerValue.length > 0 && modelValue.length > 0
        ? { provider: providerValue, model: modelValue }
        : undefined;
}
/**
 * 在决策点求值的有效压力策略。
 *
 * 这正是设置表单编辑无需重启即可生效的原因：
 * 表单写入一个易变值，加载器把它提交进引用，
 * 下一轮在此处重新读取它。
*/
export function policyOf(configured) {
    const raw = (configured ?? {});
    // 有意不加类型标注：把这里标注为 `PressurePolicy` 会让下面每个
    // 属性变成只读赋值（45 个编译错误），尽管
    // 展开已经产生了可变副本。返回类型仍然会检查它。
    const policy = { ...DEFAULT_POLICY };
    for (const key of Object.keys(DEFAULT_POLICY)) {
        const value = raw[key];
        if (value === undefined)
            continue;
        const fallback = DEFAULT_POLICY[key];
        if (typeof fallback === 'number') {
            policy[key] = liveNumber(value, fallback);
        }
        else if (typeof fallback === 'boolean') {
            policy[key] = liveBoolean(value, fallback);
        }
        else if (typeof fallback === 'string') {
            policy[key] = liveString(value, fallback);
        }
        else {
            policy[key] = value;
        }
    }
    return policy;
}
