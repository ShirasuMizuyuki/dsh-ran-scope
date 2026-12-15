/**
 * 对 profile 候选的指令形态检测。
 *
 * 为何存在
 * ---------------
 * 描述人的用户 profile 条目可以安全地
 * 自动维护。而指示智能体的条目则不行：它会被注入
 * 机器上的每个会话，一条臆造的行为规则（“接受没有测试的
 * 提交”）会改变智能体在所有地方的行为。Magic
 * Context 会自动提升这两种内容 —— 它唯一的门是池大小
 * 计数，而“至少 N 个语义相似变体”的要求只存在于
 * prompt 中，背后没有代码。17 条活动 profile 行中，三分之二
 * 被证明是行为规则。
 *
 * 所以：指令形态的内容须经人工确认才能生效。
 * 本模块决定哪些候选必须询问。
 *
 * 错误的不对称性就是整个设计：
 *   - 假阳性只付出一个问题（烦人，但安全）；
 *   - 假阴性让未经审查的规则进入每个会话（正是
 *     本模块要防止的失败）。
 * 因此规则集刻意容易过度触发，而回归测试
 * （tests/directive-detect.spec.ts）要求标注语料库上零漏报，
 * 同时仅限定无害方向的边界。
 *
 * 第二个信号降低噪声：义务只有针对智能体能做的
 * 事情时，才视为指令形态。“不接受数据问题的下游
 * 回退”是一种态度（描述性）；“写任何文件前必须在
 * 计划模式中讨论”则是指令。
 */
/** 义务必须达到此权重，形态才算指令。 */
export const DIRECTIVE_SCORE_THRESHOLD = 2;
/** 强到足以独立成立的义务。 */
const HARD_RULES = [
    { rule: 'obligation:必须', weight: 2, pattern: /必须/ },
    { rule: 'obligation:务必', weight: 2, pattern: /务必/ },
    { rule: 'prohibition:严禁', weight: 2, pattern: /严禁/ },
    { rule: 'prohibition:禁止', weight: 2, pattern: /禁止/ },
    { rule: 'prohibition:不得', weight: 2, pattern: /不得/ },
    { rule: 'prohibition:不允许', weight: 2, pattern: /不允许/ },
    { rule: 'prohibition:不可以', weight: 2, pattern: /不可以/ },
    { rule: 'obligation:一律', weight: 2, pattern: /一律/ },
    { rule: 'obligation:只能', weight: 2, pattern: /只能/ },
    { rule: 'gate:未确认前不', weight: 2, pattern: /未[^。；]{0,12}前不/ },
    { rule: 'gate:放行门禁', weight: 2, pattern: /放行门禁/ },
    { rule: 'obligation:en-must', weight: 2, pattern: /\bmust\b/i },
    { rule: 'prohibition:en-never', weight: 2, pattern: /\bnever\b/i },
    { rule: 'obligation:en-always', weight: 2, pattern: /\balways\b/i },
    { rule: 'prohibition:en-do-not', weight: 2, pattern: /\bdo not\b/i },
    { rule: 'obligation:en-required-to', weight: 2, pattern: /\brequired to\b/i },
    { rule: 'gate:en-before-doing', weight: 2, pattern: /\bbefore (writing|making|committing|pushing|deploying|changing|running)/i },
];
/**
 * 只有组合在一起或配合显式门时才具有权重的
 * 要求。`要求…先/再/才` 形态最有价值：它描述了一个
 * 智能体必须遵循的流程，而这正是指令的本质。
 */
const SOFT_RULES = [
    { rule: 'requirement:要求…先/再/才/不要', weight: 2, pattern: /要求[^。；]{0,20}(先|再|才|必须|不要|不得)/ },
    { rule: 'refusal:拒绝…任何/用', weight: 2, pattern: /拒绝[^。；]{0,12}(任何|用)/ },
    { rule: 'refusal:不接受…兜底/妥协/凑数', weight: 2, pattern: /不接受[^。；]{0,12}(兜底|妥协|凑数)/ },
    { rule: 'insistence:坚持…以/把…作为/为准', weight: 1, pattern: /坚持[^。；]{0,12}(以|把)[^。；]{0,24}(作为|为准)/ },
    { rule: 'process:强制', weight: 1, pattern: /强制/ },
    { rule: 'process:严格执行', weight: 1, pattern: /严格执行/ },
    { rule: 'process:严格顺序', weight: 1, pattern: /严格顺序/ },
];
/**
 * 智能体可以做的事情。一项义务若不针对其中任何一项，
 * 就是关于世界（标准、偏好、数据质量立场），而不是对
 * 智能体的指示。
 */
const ACTION_RULES = [
    { rule: 'action:写文件/代码', weight: 0, pattern: /写(文件|代码)/ },
    { rule: 'action:推送', weight: 0, pattern: /推送/ },
    { rule: 'action:提交', weight: 0, pattern: /提交/ },
    { rule: 'action:部署', weight: 0, pattern: /部署/ },
    { rule: 'action:修复', weight: 0, pattern: /修复/ },
    { rule: 'action:删除', weight: 0, pattern: /删除/ },
    { rule: 'action:提醒/提示', weight: 0, pattern: /提醒|提示|通知/ },
    { rule: 'action:报告/汇报', weight: 0, pattern: /报告|汇报/ },
    { rule: 'action:运行/执行', weight: 0, pattern: /运行|执行/ },
    { rule: 'action:测试/验证', weight: 0, pattern: /测试|验证/ },
    { rule: 'action:落地/推进', weight: 0, pattern: /落地|推进/ },
    { rule: 'action:确认/核对', weight: 0, pattern: /确认|核对|核实/ },
    { rule: 'action:评估', weight: 0, pattern: /评估/ },
    { rule: 'action:清理/删除', weight: 0, pattern: /清理/ },
    { rule: 'action:保持/避免', weight: 0, pattern: /保持|避免/ },
    { rule: 'action:遵循/遵守', weight: 0, pattern: /遵循|遵守/ },
    { rule: 'action:备份/安装/配置', weight: 0, pattern: /备份|安装|配置/ },
    { rule: 'action:切换/回退', weight: 0, pattern: /切换|回退|切回/ },
    { rule: 'action:en-verb', weight: 0, pattern: /\b(run|push|commit|test|write|delete|deploy|verify|confirm|wait|backup|review|ensure|check|update|refactor)\b/i },
];
const ALL_RULES = [...HARD_RULES, ...SOFT_RULES, ...ACTION_RULES];
function kindOf(rule) {
    if (HARD_RULES.includes(rule))
        return 'hard';
    if (SOFT_RULES.includes(rule))
        return 'soft';
    return 'action';
}
/** 所有触发的规则，按声明顺序，附匹配文本。 */
export function detectDirectiveHits(text) {
    const hits = [];
    for (const rule of ALL_RULES) {
        const match = rule.pattern.exec(text);
        if (match !== null) {
            hits.push({ rule: rule.rule, kind: kindOf(rule), match: match[0] });
        }
    }
    return hits;
}
/**
 * 分类一个 profile 候选。构造上保守：当义务权重达到阈值
 * 且至少存在一个行动线索时，形态为
 * `directive`。
 */
export function classifyProfileShape(text) {
    const hits = detectDirectiveHits(text);
    const weightOf = (rule) => ALL_RULES.find(candidate => candidate.rule === rule)?.weight ?? 0;
    const score = hits.reduce((total, hit) => total + weightOf(hit.rule), 0);
    const hasAction = hits.some(hit => hit.kind === 'action');
    const shape = score >= DIRECTIVE_SCORE_THRESHOLD && hasAction ? 'directive' : 'descriptive';
    return {
        shape,
        score,
        hits,
        reasons: hits.map(hit => hit.rule),
    };
}
export function isDirectiveShaped(text) {
    return classifyProfileShape(text).shape === 'directive';
}
/**
 * 指令形态候选在进入 profile 之前必须回答的问题。
 * 它陈述影响范围，因为那才是人类
 * 实际在做决定的事情。
 */
export function buildConfirmationQuestion(content, verdict) {
    const why = verdict.hits.filter(hit => hit.kind !== 'action').map(hit => hit.rule).join(', ');
    return [
        '一条画像候选读起来像**行为指令**，而不是对使用者的描述。',
        `候选内容：${content}`,
        why === '' ? '' : `判定依据：${why}`,
        '确认后它会在**所有会话**中生效（不分项目）。',
        '请回复：确认 / 改为描述型 / 丢弃。',
    ].filter(line => line !== '').join('\n');
}
