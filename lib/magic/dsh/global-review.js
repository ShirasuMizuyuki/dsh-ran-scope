/**
 * L1① 第二条腿——全局域候选的人工批准（2026-10-12）。
 *
 * 暂存腿（`global-autostage.ts`）可以自行填充 machine 域的
 * 待处理池，`promote` 则手动送入 org 候选；本模块是发布腿的 UI：
 * 每个待处理候选一张 `ctx.userQuestions.ask()` 卡片，在操作者自己的会话中
 * 作答。发布仍然是人的行为——卡片就是人的行为，每个决定都会连同
 * 答案原文记入日志。两个全局域都走同一个循环：
 * 队列不区分域，卡片标明域。
 *
 * 为何由代理中介：随附的 Web 应答器只路由携带活跃根 Agent 的请求，
 * 且 `ask()` 会认证该身份——维护滴答运行在回合之外，会解析为 NO_PROVIDER。
 * 因此触发点是回合内的 `ctx_memory action=review_global`，
 * 这样问答就会像每次模型可见的交互一样进入会话日志。
 *
 * 处处失败关闭：未接线询问器（无头、服务缺失）会在触碰状态前
 * 拒绝；闸门拒绝会被报告而不显示卡片，并让候选保持待处理；
 * 中止、格式错误或无法识别的答案同样让它保持待处理。批准闸门
 * 在卡片之前运行，因此用户绝不会被要求批准任何闸门都不会发布的东西。
*/
import { approvalGate, publishGlobalCandidate } from "../core/global-domains.js";
import { normalizedMemoryHash } from "../core/memory-write.js";
/** 循环放弃并跳过之前每个候选的修订轮数（操作者错字循环保护）。 */
const MAX_REVISION_ROUNDS = 5;
/** 每个模态框的问题数，在单次调用内串联——宿主分页器没有跳转功能，所以更大的卡片意味着盲目翻页和疲劳批准（用户决定 2026-10-13）。 */
const QUESTIONS_PER_CARD = 5;
const OPTION_APPROVE = '批准发布';
const OPTION_SKIP = '跳过';
const OPTION_REJECT = '拒绝';
/** 重新分类选项：卡片明确列出另一个全局域。 */
const OPTION_REROUTE_MACHINE = '发布到全局域';
const OPTION_REROUTE_ORG = '发布到工作域';
/**
 * 显示名称遵循 2026-10-25 的命名决定（docs/domain-naming-
 * work-global-2026-10-25.md）：域轴是受众，而非分发——
 * `machine` 呈现给本机上的每个项目（全局域），`org` 呈现给
 * 手工策划的一组工作项目（工作域）。内部令牌
 * （'org'/'machine'，dir:global:*）是存储键，保持不变。
*/
function domainLabel(domainId) {
    if (domainId === 'dir:global:machine')
        return '全局域';
    if (domainId === 'dir:global:org')
        return '工作域';
    return domainId;
}
/** 从原始 `ask()` 回复中提取每个候选的裁定，以候选 id 为键。 */
function parseAnswers(answer) {
    const byId = new Map();
    if (answer === null || typeof answer !== 'object')
        return byId;
    const answers = answer.answers;
    if (!Array.isArray(answers))
        return byId;
    for (const item of answers) {
        if (item === null || typeof item !== 'object')
            continue;
        const record = item;
        const match = /^global-candidate-(\d+)$/.exec(typeof record.id === 'string' ? record.id : '');
        if (match === null)
            continue;
        const selected = Array.isArray(record.selected)
            ? record.selected.filter((entry) => typeof entry === 'string')
            : [];
        const custom = typeof record.custom === 'string' && record.custom.trim() !== '' ? record.custom.trim() : undefined;
        byId.set(Number(match[1]), { label: selected[0] ?? custom ?? '', ...(custom === undefined ? {} : { custom }) });
    }
    return byId;
}
export async function reviewGlobalCandidates(input) {
    const pendingAll = input.store.listGlobalCandidates({ state: 'pending' });
    const pending = input.onlyCandidateId === undefined
        ? pendingAll
        : pendingAll.filter(candidate => candidate.id === input.onlyCandidateId);
    if (input.ask === undefined) {
        return {
            approved: 0,
            rejected: 0,
            reclassified: 0,
            skipped: 0,
            failed: 0,
            lines: ['人工审批未接线（headless 或宿主缺 userQuestions 服务），待审队列原样保留。'],
            remaining: pending.length,
        };
    }
    if (pending.length === 0) {
        if (input.onlyCandidateId !== undefined) {
            return {
                approved: 0,
                rejected: 0,
                reclassified: 0,
                skipped: 0,
                failed: 1,
                lines: [`候选 #${String(input.onlyCandidateId)} 已不在待审池（可能刚被处理过），本次未弹卡。`],
                remaining: pendingAll.length,
            };
        }
        return { approved: 0, rejected: 0, reclassified: 0, skipped: 0, failed: 0, lines: ['全局域待审队列为空。'], remaining: 0 };
    }
    // 默认在一张卡片里覆盖整个暂存批次（宿主模态框通过问题
    // 翻页；自动暂存每次滴答将池上限设为 50）——旧的 5
    // 会把 13 个候选的提升拆成三个模态框（用户反馈
    // 2026-10-13）。
    const batch = pending.slice(0, Math.max(1, input.batchLimit ?? 50));
    // 使用局部 const，让闸门预检的收窄能穿过
    // 此处与分发循环之间的 await（TS 会跨调用丢失属性收窄）。
    const publisher = input.publisher;
    const lines = [];
    let approved = 0;
    let rejected = 0;
    let reclassified = 0;
    let skipped = 0;
    let failed = 0;
    // 闸门在卡片之前：绝不能让用户被要求批准
    // 任何闸门都不会发布的东西。此处的拒绝只是一条报告行，状态不动。
    // 每个条目携带其写入器：预检已证明发布器存活，
    // 而 const 收窄无法穿过此处的 await 与
    // 分发循环之间。
    const cardable = [];
    for (const candidate of batch) {
        const gate = approvalGate(input.store, candidate, publisher);
        if (!gate.ok) {
            failed += 1;
            lines.push(`#${String(candidate.id)} ✗ ${gate.error}`);
            input.journal?.info('global-review', `candidate #${String(candidate.id)} gate-refused`, {
                phase: 'global-review',
                candidateId: candidate.id,
                domainId: candidate.domainId,
                decision: 'gate-refused',
                reason: gate.error,
            }, input.sessionId);
            continue;
        }
        if (publisher === undefined) {
            failed += 1;
            lines.push(`#${String(candidate.id)} ✗ 共享库当前不可写（无发布器），候选保留待审`);
            continue;
        }
        cardable.push({ candidate, writer: publisher });
    }
    // 整个批次一张卡片：宿主模态框原生地翻过多个
    // 问题，因此 N 个待处理候选不能以 N 个
    // 堆叠模态框的形式出现（用户反馈 2026-10-13）。答案按键为
    // 问题 id 返回；卡片文案按通道不同，而所有元数据都放在
    // `question` 中：宿主渲染 `detail` 时近似左对齐，而 header/question
    // 是缩进的，因此 `detail` 里任何字段行看起来都像一座孤岛
    // （用户反馈 2026-10-12）。因此 `detail` 只携带记忆
    // 正文。即时提升（onlyCandidateId）是操作者自己
    // 刚刚请求的行为——标题已经指明了动作，所以
    // 问题行本身被丢掉（空字符串：宿主校验的是
    // 形状而非内容），而不是鹦鹉学舌地重复操作者刚输入的内容；
    // 批量卡片保留一个中性的问题，携带暂存统计。
    const instant = input.onlyCandidateId !== undefined;
    const buildQuestion = (candidate, bodyText, revised) => {
        const domainName = domainLabel(candidate.domainId);
        const question = instant
            ? ''
            : `发布这条自动暂存的 [${candidate.category ?? '未分类'}] 记忆到${domainName}？` +
                `（${String(candidate.distinctIdentities)} 个项目独立观察 / ${String(candidate.observationCount)} 次）`;
        const llmNote = instant || candidate.suggestedDomain === undefined
            ? ''
            : '\n>\n> LLM 建议域：' + domainLabel(candidate.suggestedDomain === 'machine' ? 'dir:global:machine' : 'dir:global:org') +
                (candidate.suggestionReason === undefined ? '' : `（${candidate.suggestionReason}）`);
        // 重新分类预检：另一个已启用的全局域，且仅当
        // 此候选的类别在其允许列表中——卡片绝不能
        // 提供会被闸门拒绝的改道（与卡片之前设闸的原则
        // 相同）。
        const otherDomain = input.store.listDomains()
            .find(domain => domain.enabled && domain.domainId !== candidate.domainId
            && (domain.kind === 'machine' || domain.kind === 'org'));
        const rerouteAllowed = otherDomain !== undefined && candidate.category !== undefined
            && otherDomain.shareCategories.includes(candidate.category);
        const rerouteOption = otherDomain === undefined ? undefined
            : otherDomain.kind === 'org' ? OPTION_REROUTE_ORG : OPTION_REROUTE_MACHINE;
        const options = [
            {
                label: OPTION_APPROVE,
                description: instant
                    ? `写入${domainName}，该域所有成员项目可见`
                    : '写入共享域，所有成员项目可见（source_type=user）',
            },
            ...(rerouteAllowed && rerouteOption !== undefined
                ? [{
                        label: rerouteOption,
                        description: `改判到${domainLabel(otherDomain.domainId)}并发布（原候选退役，journal 记 reclassified）`,
                    }]
                : []),
            ...instant ? [] : [{ label: OPTION_SKIP, description: '留在待审池，下次再决定' }],
            { label: OPTION_REJECT, description: instant ? '终局拒绝，不再进入待审' : '标记 rejected，不再进入待审' },
        ];
        // 宿主渲染 `detail` 时几乎左对齐（margin 0 2px），而
        // 问题位于 24px——裸正文看起来会错位（用户
        // 反馈，两轮）。detail 经过 MarkdownText，其
        // blockquote 样式带缩进 16px 和一条竖线：把正文包在
        // 引用块里能对齐到问题下方，读起来像是引用的
        // 审阅内容。
        const quoted = bodyText.split('\n').map(line => `> ${line}`).join('\n');
        const revisedTag = revised ? '\n>\n> ✎ 已按你的意见修改，请确认' : '';
        return {
            id: `global-candidate-${String(candidate.id)}`,
            question,
            detail: `${quoted}${revisedTag}${llmNote}`,
            header: `记忆发布审批 · ${domainName}`,
            options,
        };
    };
    // 每 QUESTIONS_PER_CARD 个候选一张卡片，在本次调用内串联：
    // 调用方持续点击 Submit 直到队列排空——无需重复
    // 调用 `review_global`。取消一张卡片只结算它自己的
    // 那一片；队列其余部分保持待处理，链停止（一个
    // 被关闭的模态框不得召唤下一个——那读起来像唠叨）。
    const queue = [...cardable];
    while (queue.length > 0) {
        const slice = queue.splice(0, QUESTIONS_PER_CARD);
        const verdicts = new Map();
        try {
            const answer = await input.ask({
                sessionId: input.sessionId,
                questions: slice.map(entry => buildQuestion(entry.candidate, entry.candidate.content, false)),
            });
            for (const [candidateId, parsed] of parseAnswers(answer))
                verdicts.set(candidateId, parsed);
        }
        catch (error) {
            // 只有已弹出的卡片的切片算作失败；未弹出的其余部分
            // 从未被问过什么——它只是保持待处理。
            failed += slice.length;
            const message = error instanceof Error ? error.message : String(error);
            const rest = queue.length;
            lines.push(`✗ 审批卡未能送达（${String(slice.length)} 条保留待审）${rest > 0 ? `，剩余 ${String(rest)} 条本次不再弹出` : ''}：${message}`);
            break;
        }
        for (const { candidate, writer } of slice) {
            let verdict = verdicts.get(candidate.id);
            if (verdict === undefined) {
                failed += 1;
                lines.push(`#${String(candidate.id)} ✗ 答案缺失或无法解析，候选保留待审`);
                continue;
            }
            // 输入了答案但没有选中任何选项是一条修订意见（用户
            // 决定 2026-10-12）：输入的文字成为新正文，卡片
            // 会重新弹出——只针对这一个候选，作为单问题卡片——
            // 循环直到选中选项或达到 MAX_REVISION_ROUNDS（跳过，
            // 保持待处理）。批准和拒绝保持纯粹：点击选项即结算
            // 当前显示的正文。
            let body = candidate.content;
            let revised = false;
            let settled = true;
            for (let round = 1; verdict.custom !== undefined; round += 1) {
                if (round >= MAX_REVISION_ROUNDS) {
                    skipped += 1;
                    lines.push(`#${String(candidate.id)} → 修改轮次达上限（${String(MAX_REVISION_ROUNDS)}），跳过留池`);
                    settled = false;
                    break;
                }
                body = verdict.custom;
                revised = true;
                input.journal?.info('global-review', `candidate #${String(candidate.id)} revised`, {
                    phase: 'global-review',
                    candidateId: candidate.id,
                    domainId: candidate.domainId,
                    decision: 'revised',
                    round,
                    note: verdict.custom,
                }, input.sessionId);
                let answer;
                try {
                    answer = await input.ask({
                        sessionId: input.sessionId,
                        questions: [buildQuestion(candidate, body, true)],
                    });
                }
                catch (error) {
                    failed += 1;
                    lines.push(`#${String(candidate.id)} ✗ 修订卡未能送达，候选保留待审：${error instanceof Error ? error.message : String(error)}`);
                    settled = false;
                    break;
                }
                const next = parseAnswers(answer).get(candidate.id);
                if (next === undefined) {
                    failed += 1;
                    lines.push(`#${String(candidate.id)} ✗ 修订答案无法解析，候选保留待审`);
                    settled = false;
                    break;
                }
                verdict = next;
            }
            if (!settled)
                continue;
            // 下方分发的重新分类预检（卡片构建器
            // 为选项列表计算同样的事实）。
            const otherDomain = input.store.listDomains()
                .find(domain => domain.enabled && domain.domainId !== candidate.domainId
                && (domain.kind === 'machine' || domain.kind === 'org'));
            const rerouteOption = otherDomain === undefined ? undefined
                : otherDomain.kind === 'org' ? OPTION_REROUTE_ORG : OPTION_REROUTE_MACHINE;
            const journalDecision = (decision, extra) => {
                input.journal?.info('global-review', `candidate #${String(candidate.id)} ${decision}`, {
                    phase: 'global-review',
                    candidateId: candidate.id,
                    domainId: candidate.domainId,
                    decision,
                    answer: verdict.label,
                    ...(revised ? { revisedBody: body } : {}),
                    ...extra,
                }, input.sessionId);
            };
            if ((rerouteOption !== undefined && verdict.label === rerouteOption)
                || ((verdict.label === OPTION_REROUTE_ORG || verdict.label === OPTION_REROUTE_MACHINE)
                    && rerouteOption !== undefined)) {
                // 人类对暂存域名的否决。目标行会在
                // 另一个域中被 upsert（按 domain+hash 幂等）、过闸、发布；
                // 原始候选以拒绝状态退场——日志携带该裁定。
                const targetDomainId = otherDomain?.domainId;
                if (targetDomainId === undefined || publisher === undefined) {
                    failed += 1;
                    lines.push(`#${String(candidate.id)} ✗ 改判目标域不可用，候选保留待审`);
                    continue;
                }
                const rerouted = input.store.upsertGlobalCandidate({
                    domainId: targetDomainId,
                    content: revised ? body : candidate.content,
                    normalizedHash: revised ? normalizedMemoryHash(body) : candidate.normalizedHash,
                    firstIdentity: candidate.firstIdentity,
                    ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
                    ...(candidate.compartmentStart === undefined ? {} : { compartmentStart: candidate.compartmentStart }),
                    ...(candidate.compartmentEnd === undefined ? {} : { compartmentEnd: candidate.compartmentEnd }),
                    category: candidate.category,
                    sourceMemoryId: candidate.sourceMemoryId,
                    suggestedDomain: candidate.suggestedDomain,
                    ...(candidate.suggestionReason === undefined ? {} : { suggestionReason: candidate.suggestionReason }),
                }, input.now());
                if (rerouted.state === 'approved') {
                    // 内容已经存在于目标域中——让原始候选
                    // 作为重复项退场，而不是发布两次。
                    input.store.setGlobalCandidateState(candidate.id, 'rejected', input.now());
                    reclassified += 1;
                    lines.push(`#${String(candidate.id)} ⤴ 目标域已有同内容行（memory 已发布），原候选退役`);
                    journalDecision('reclassified-duplicate', { toDomain: targetDomainId, reroutedCandidateId: rerouted.id });
                    continue;
                }
                const rerouteGate = approvalGate(input.store, rerouted, writer);
                if (!rerouteGate.ok) {
                    failed += 1;
                    lines.push(`#${String(candidate.id)} ✗ 改判被目标域 gate 拒绝：${rerouteGate.error}`);
                    journalDecision('reroute-refused', { toDomain: targetDomainId, reason: rerouteGate.error });
                    continue;
                }
                const published = publishGlobalCandidate(input.store, {
                    candidateId: rerouted.id,
                    writer,
                    now: input.now(),
                });
                if (!published.ok) {
                    failed += 1;
                    lines.push(`#${String(candidate.id)} ✗ 改判发布失败：${published.error}`);
                    journalDecision('reroute-publish-failed', { toDomain: targetDomainId, reason: published.error });
                    continue;
                }
                input.store.setGlobalCandidateState(candidate.id, 'rejected', input.now());
                reclassified += 1;
                lines.push(`#${String(candidate.id)} ⤴ 改判发布到 ${domainLabel(targetDomainId)}`
                    + `（memory #${String(published.memoryId)}），原候选退役`);
                journalDecision('reclassified', {
                    toDomain: targetDomainId,
                    reroutedCandidateId: rerouted.id,
                    memoryId: published.memoryId,
                });
                continue;
            }
            if (verdict.label === OPTION_APPROVE || verdict.label.startsWith('批准')) {
                const published = publishGlobalCandidate(input.store, {
                    candidateId: candidate.id,
                    writer,
                    now: input.now(),
                    ...(revised ? { contentOverride: body } : {}),
                });
                if (!published.ok) {
                    failed += 1;
                    lines.push(`#${String(candidate.id)} ✗ 发布失败：${published.error}`);
                    journalDecision('publish-failed', { reason: published.error });
                    continue;
                }
                approved += 1;
                lines.push(`#${String(candidate.id)} ✓ 已发布为 ${published.identity} [${published.category}]`
                    + `（memory #${String(published.memoryId)}${published.created ? '' : published.revived === true ? '，复活已归档行' : '，已存在'}）`
                    + (revised ? '，按修改稿发布' : ''));
                journalDecision('approved', { memoryId: published.memoryId });
                continue;
            }
            if (verdict.label === OPTION_REJECT || verdict.label.startsWith('拒绝')) {
                input.store.setGlobalCandidateState(candidate.id, 'rejected', input.now());
                rejected += 1;
                lines.push(`#${String(candidate.id)} ✗ 已拒绝`);
                journalDecision('rejected');
                continue;
            }
            skipped += 1;
            lines.push(`#${String(candidate.id)} → 跳过，留在待审池`);
            journalDecision('skipped');
        }
    }
    const remaining = input.store.listGlobalCandidates({ state: 'pending' }).length;
    if (pending.length > batch.length) {
        lines.push(`（本次调用上限 ${String(batch.length)} 条已处理完，剩余 ${String(remaining)} 条待审，再次调用继续）`);
    }
    return { approved, rejected, reclassified, skipped, failed, lines, remaining };
}
