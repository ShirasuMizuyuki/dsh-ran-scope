/**
 * WP10——`machine` 域：本机上每个项目都能共享的内容，
 * 配一份由操作员提供的排除列表。
 *
 * 它与其他两个域一样是普通域——相同的身份形态、相同的对等 lane、相同的
 * 上限推导——因此 recall、search 或水位线里都不需要知道它的存在。
 * 它特殊的地方只在于成员是谁：本机的项目，
 * 减去操作员排除的那些。
 *
 * 两个决定支撑着这个设计：
 *
 *  1. **成员身份只增不减，绝不推断移除。** 本进程见过的身份只是
 *     部分视图——它服务过部分项目而非全部——因此
 *     "没见过"永远不能表示"不是成员"。只有显式排除才会移除成员。
 *     弄错这一点会仅因某个小时没人打开过，就把同事的项目
 *     从域里删掉。
 *  2. **禁用可逆且绝不破坏性。** 关掉开关只会翻转该域的 `enabled` 标记，
 *     成员行保持不动，所以再打开时能精确恢复原样。
 *     激活函数读取这个标记，因此被禁用的域是真正不可见的，
 *     而不仅仅是不使用。
 */
import { DEFAULT_DOMAIN_BUDGET_TOKENS, defaultDomainCap, domainIdentity, } from "./domains.js";
/**
 * machine 域的初始白名单（2026-10-12，用户裁定 "A"）：原生
 * machine 事实是环境/配置约束，所以契约保守的 `["CONSTRAINTS"]` 默认值曾迫使它们全部
 * 伪装成 CONSTRAINTS 才能发布（#1515 这么做了，#1537 被拒）。范围是
 * v2 的五个共享类别（`parseShareCategories` 唯一接受的值）；
 * `ENVIRONMENT` 存在于八类别衰减表中，但并非共享
 * 类别。只适用于新域——已有行的手动编辑白名单
 * 在每次同步中都会保留，而线上行也依同一裁定被放宽。
 */
export const MACHINE_DEFAULT_SHARE_CATEGORIES = [
    'CONSTRAINTS',
    'CONFIG_VALUES',
    'ARCHITECTURE',
];
/**
 * 决定 machine 域的下一状态。纯函数，便于在不依赖存储的情况下测试成员规则。
 */
export function planMachineDomain(input) {
    const enabled = input.config.enabled === true;
    const excluded = new Set(input.config.excludeProjects ?? []);
    const existing = [...new Set(input.existingMembers)];
    if (!enabled) {
        // 关闭期间不碰成员：唯一变化的是
        // 标记（由调用方应用），因为关闭必须像开启一样可逆。
        return { enabled: false, members: existing, add: [], remove: [], changed: false };
    }
    const target = [...new Set(input.identities.filter(identity => !excluded.has(identity)))].sort();
    const targetSet = new Set(target);
    const existingSet = new Set(existing);
    const add = target.filter(identity => !existingSet.has(identity));
    // 只有显式排除才会移除成员——绝不凭局部身份视图。
    const remove = existing.filter(identity => excluded.has(identity));
    return {
        enabled: true,
        members: [...new Set([...target, ...existing.filter(identity => !excluded.has(identity))])].sort(),
        add,
        remove,
        changed: add.length > 0 || remove.length > 0,
    };
}
/**
 * 应用计划。幂等：相同输入的第二次调用返回
 * `changed: false` 且不写入，因此可以安全地每轮执行。
 */
export function syncMachineDomain(stores, input) {
    const domainId = domainIdentity('machine');
    const existing = stores.getDomain(domainId);
    const enabled = input.config.enabled === true;
    // 没有任何配置且没有记住任何内容：连需要同步的行都没有。
    if (existing === undefined && !enabled) {
        return { enabled: false, members: [], add: [], remove: [], changed: false };
    }
    const existingMembers = stores.listDomainMembers(domainId).map(member => member.identity);
    const plan = planMachineDomain({
        identities: input.identities,
        existingMembers,
        config: input.config,
    });
    if (existing === undefined) {
        // 以推导出的上限和契约默认白名单创建，完全
        // 像导入的域一样——之后操作员仍可修改两者。
        stores.upsertDomain({
            domainId,
            kind: 'machine',
            enabled: plan.enabled,
            budgetTokens: DEFAULT_DOMAIN_BUDGET_TOKENS.machine,
            cap: defaultDomainCap('machine'),
            shareCategories: MACHINE_DEFAULT_SHARE_CATEGORIES,
        }, input.now);
    }
    else if (existing.enabled !== plan.enabled) {
        // 只翻转开关：手动编辑的上限或白名单必须在同步后保留。
        stores.setDomainEnabled(domainId, plan.enabled, input.now);
    }
    for (const identity of plan.add)
        stores.addDomainMember(domainId, identity, input.now);
    for (const identity of plan.remove)
        stores.removeDomainMember(domainId, identity);
    return plan;
}
