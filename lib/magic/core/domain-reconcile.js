/**
 * 域行核对——“发布是复制，不是镜像”。
 *
 * 人工批准会在域身份（`dir:global:org` / `dir:global:machine`）下将候选发布到共享契约存储，
 * 而处理流程就停在这里：发布的行是一个副本。
 * 当源记忆之后被重写或归档时，不会传播任何东西，也没有任何东西会注意到。
 * 在线上存储上测得（2026-10-16）：27 个候选，21 个关联到域行，其中 3 个已过期。
 *
 * 本模块是缺失的审计加上修复计划——绝不是修复中危险的那一半：
 *
 *   - `source-rewritten` → 为该域暂存一个新的待处理候选，好让
 *     人工批准重新发布源当前文本。这里不发布任何内容，过期行会故意保留。
 *   - `source-archived` / `source-missing` → 归档域行
 *     （`status='archived'`，绝不 DELETE）。撤回与发布一样都是人工
 *     决定，因此它只会在显式 `--write` 之后发生。
 *
 * 本文件要守住的底线：**核对器绝不能发布。**
 * 因此它根本没有这样的接缝——{@link DomainRepairPort} 恰好只有两种写入
 *（归档一行、暂存一个候选），而 `applyRepair` 用它们也做不了别的。
 * `tests/domain-reconcile.spec.ts` 通过给 `applyRepair` 传入一个会抛错
 * 的发布函数来证明这条线。
 *
 * 这里的一切都是纯函数：普通数组进，普通数据出，没有数据库，没有
 * 文件系统，没有打印。`scripts/domain-reconcile.mjs` 负责 SQL、
 * 备份关卡和中文报告；本模块才是可测试的部分。
 */
/**
 * 契约中“仍然存在”的词汇。`permanent` 是活动状态（提升路径
 * 可以设置它），因此名为 `status !== 'active'` 的谓词会把
 * 每个永久来源都读作已死，并提议撤回健康的行。
 * 语料库目前只包含 `active`/`archived`；第二个值放在这里，
 * 以便有朝一日它出现时审计不会误伤。
 */
const ALIVE_STATUSES = new Set(['active', 'permanent']);
function isAlive(status) {
    return ALIVE_STATUSES.has(status);
}
const KEY_SEP = '\u0000';
/** 将 `(domain_id, normalized_hash)` 作为一个映射键。两者中都不可能出现 NUL。 */
function linkKey(domainId, normalizedHash) {
    return `${domainId}${KEY_SEP}${normalizedHash}`;
}
/**
 * 一个候选关联到的那一行。
 *
 * 当类别不同时，契约允许同一域下同一哈希出现两次
 *（`UNIQUE(project_path, category, normalized_hash)`），因此“那一”行需要
 * 一条规则：类别与候选匹配的那一行，否则取最小 id。
 * 故意保持确定性——审计绝不能依赖读取顺序。
 */
function pickDomainRow(rows, category) {
    if (rows === undefined || rows.length === 0)
        return undefined;
    const exact = rows.filter(row => row.category === category);
    const pool = exact.length > 0 ? exact : rows;
    return pool.reduce((lowest, row) => (row.id < lowest.id ? row : lowest), pool[0]);
}
/**
 * 来源的当前文本是否已在该域下得到处理？
 *
 * 三种诚实的覆盖形式：存有该文本的存活域行；提出该文本的
 * 待处理候选（设计自身的修复——重写会暂存
 * 提案而不是重新发布）；或者针对完全同一文本的被拒绝候选，
 * 那是已记录的人工决定，而不是未完成任务。
 * 仅仅 `approved` 的候选证明不了什么：批准只是状态标志，
 * 而这次审计的重点正是它产生的副本此后可能已被
 * 撤回（线上案例 #1420，已归档）。
 */
function findCoverage(domainId, sourceNormalizedHash, rowsByKey, candidatesByKey) {
    const key = linkKey(domainId, sourceNormalizedHash);
    for (const row of rowsByKey.get(key) ?? []) {
        if (isAlive(row.status))
            return { via: 'published', coveredBy: row.id };
    }
    for (const candidate of candidatesByKey.get(key) ?? []) {
        if (candidate.state === 'pending')
            return { via: 'staged', coveredBy: candidate.id };
    }
    for (const candidate of candidatesByKey.get(key) ?? []) {
        if (candidate.state === 'rejected')
            return { via: 'declined', coveredBy: candidate.id };
    }
    return undefined;
}
function makeDivergence(kind, candidate, row, sourceMemoryId, source) {
    return {
        kind,
        candidateId: candidate.id,
        domainId: candidate.domainId,
        domainRowId: row.id,
        sourceMemoryId,
        publishedNormalizedHash: candidate.normalizedHash,
        sourceNormalizedHash: source?.normalizedHash ?? null,
        sourceCategory: source?.category ?? null,
        sourceIdentity: source?.projectPath ?? null,
        sourceContent: source?.content ?? null,
    };
}
/**
 * 分类一个候选。按构造穷尽：`checked` 始终等于
 * `healthy + unlinked + divergences.length`（规格中已断言）。
 */
function classifyCandidate(candidate, rowsByKey, sourcesById, candidatesByKey) {
    const row = pickDomainRow(rowsByKey.get(linkKey(candidate.domainId, candidate.normalizedHash)), candidate.category);
    if (row === undefined)
        return { outcome: 'unlinked' };
    // 已撤回的域行不可能与任何东西不一致：
    // 审阅者看到的是一条没人能再看到的事实（语义 3）。它
    // 仍算作健康的关联——这个数字被单独报告，因此
    // 绝不会被悄悄注水。
    if (!isAlive(row.status)) {
        return { outcome: 'skipped-archived-row', domainRowId: row.id };
    }
    // 只有已批准的候选才是已发布行的权威；被拒绝
    // 或仍待处理的候选从未发布过任何内容，因此不可能过期。
    if (candidate.state !== 'approved')
        return { outcome: 'healthy' };
    const sourceMemoryId = candidate.sourceMemoryId;
    // 机器检测的候选：关联本身就是全部比较，
    // 不存在可能已经继续前进的来源。
    if (sourceMemoryId === null || sourceMemoryId === undefined)
        return { outcome: 'healthy' };
    const source = sourcesById.get(sourceMemoryId);
    if (source === undefined) {
        return { outcome: 'divergence', divergence: makeDivergence('source-missing', candidate, row, sourceMemoryId, undefined) };
    }
    if (!isAlive(source.status)) {
        return { outcome: 'divergence', divergence: makeDivergence('source-archived', candidate, row, sourceMemoryId, source) };
    }
    if (source.normalizedHash !== candidate.normalizedHash) {
        // 来源继续前进了。在称之为分歧之前，先问它的
        // 当前文本是否已在此域下得到处理——否则修复后的
        // 域将永远无法稳定（过期的这一对永远保留旧哈希）。
        const coverage = findCoverage(candidate.domainId, source.normalizedHash, rowsByKey, candidatesByKey);
        if (coverage !== undefined) {
            return {
                outcome: 'covered',
                covered: {
                    candidateId: candidate.id,
                    domainRowId: row.id,
                    sourceMemoryId,
                    via: coverage.via,
                    coveredBy: coverage.coveredBy,
                },
            };
        }
        return { outcome: 'divergence', divergence: makeDivergence('source-rewritten', candidate, row, sourceMemoryId, source) };
    }
    return { outcome: 'healthy' };
}
/**
 * 只读的那一半：什么与什么不一致。
 *
 * `checked` 统计给出的每个候选，也就是整个队列——被拒绝
 * 和待处理的候选会落入 `unlinked`，因为它们从未发布过。
 * 这不是故障（线上存储的 6 个未关联候选正好是 5 个
 * 被拒绝 + 1 个待处理），因此每个调用方都必须把 `unlinked` 打印为提示，而不是
 * 警报。
 */
export function auditDomainDivergences(input) {
    const rowsByKey = new Map();
    for (const row of input.domainRows) {
        const key = linkKey(row.domainId, row.normalizedHash);
        const bucket = rowsByKey.get(key);
        if (bucket === undefined)
            rowsByKey.set(key, [row]);
        else
            bucket.push(row);
    }
    const sourcesById = new Map();
    for (const memory of input.sourceMemories)
        sourcesById.set(memory.id, memory);
    // 每个候选，按键：覆盖范围可能来自与被分类候选不同的
    // 另一个候选（正是为这次重写暂存的提案）。
    const candidatesByKey = new Map();
    for (const candidate of input.candidates) {
        const key = linkKey(candidate.domainId, candidate.normalizedHash);
        const bucket = candidatesByKey.get(key);
        if (bucket === undefined)
            candidatesByKey.set(key, [candidate]);
        else
            bucket.push(candidate);
    }
    let checked = 0;
    let healthy = 0;
    let unlinked = 0;
    const unlinkedCandidateIds = [];
    const skippedArchivedDomainRows = [];
    const covered = [];
    const divergences = [];
    for (const candidate of input.candidates) {
        checked += 1;
        const verdict = classifyCandidate(candidate, rowsByKey, sourcesById, candidatesByKey);
        if (verdict.outcome === 'unlinked') {
            unlinked += 1;
            unlinkedCandidateIds.push(candidate.id);
        }
        else if (verdict.outcome === 'healthy') {
            healthy += 1;
        }
        else if (verdict.outcome === 'skipped-archived-row') {
            healthy += 1;
            skippedArchivedDomainRows.push({ candidateId: candidate.id, domainRowId: verdict.domainRowId });
        }
        else if (verdict.outcome === 'covered') {
            // 没有需要修复的内容，所以没有东西让它脱离 `healthy`；仍然列出。
            healthy += 1;
            covered.push(verdict.covered);
        }
        else {
            divergences.push(verdict.divergence);
        }
    }
    return {
        checked,
        healthy,
        unlinked,
        unlinkedCandidateIds,
        skippedArchivedDomainRows,
        covered: covered.slice().sort((left, right) => left.candidateId - right.candidateId),
        divergences: divergences.slice().sort((left, right) => left.candidateId - right.candidateId),
    };
}
/** `dir:global:machine` → 'machine'。其他任何值 → null（绝不猜测）。 */
function suggestedDomainFor(domainId) {
    if (domainId.endsWith(':machine'))
        return 'machine';
    if (domainId.endsWith(':org'))
        return 'org';
    return null;
}
/** 审阅卡片为暂存提案显示的一行“原因”。 */
export function reconcileReason(divergence) {
    return `domain-reconcile: the published copy under ${divergence.domainId} is stale — source memory `
        + `#${String(divergence.sourceMemoryId)} was rewritten after domain row #${String(divergence.domainRowId)} `
        + `was published from hash ${divergence.publishedNormalizedHash}; approving republishes the current text `
        + '(the stale row is left in place for a human to withdraw).';
}
/**
 * 将报告转换为修复会执行的确切写入。纯函数，并且仍未
 * 应用：CLI 决定，只有 `--write` 才会走到那一步。
 *
 * 两条规则至关重要：
 *
 *   1. **重写绝不归档。** 过期行是某人批准过的事实；
 *      提案会新增一条，并让旧决定保持可见。
 *   2. **每个唯一键只生成一个提案。** 适配器的唯一索引是
 *      `(domain_id, normalized_hash)`，所以同一提案的第二次幂等写入
 *      会 upsert 第一份的行——而该 upsert 即使对已批准的候选也会重写 `content`。
 *      在这里合并（并且在写入接缝处再次合并）使得重复的 `--write` 成为空操作。
 */
export function planRepair(report) {
    const archiveRowIds = [];
    const archiveSeen = new Set();
    const stageCandidates = [];
    const stageIndex = new Map();
    const unrepairable = [];
    const archive = (rowId) => {
        if (archiveSeen.has(rowId))
            return;
        archiveSeen.add(rowId);
        archiveRowIds.push(rowId);
    };
    for (const divergence of report.divergences) {
        if (divergence.kind !== 'source-rewritten') {
            archive(divergence.domainRowId);
            continue;
        }
        const { sourceContent, sourceNormalizedHash, sourceCategory, sourceIdentity } = divergence;
        if (sourceContent === null || sourceNormalizedHash === null || sourceCategory === null || sourceIdentity === null) {
            unrepairable.push({
                candidateId: divergence.candidateId,
                domainId: divergence.domainId,
                kind: divergence.kind,
                reason: 'the audit classified this as a rewrite but carried no source text — refusing to guess a proposal',
            });
            continue;
        }
        const key = linkKey(divergence.domainId, sourceNormalizedHash);
        const existing = stageIndex.get(key);
        const derived = { candidateId: divergence.candidateId, domainRowId: divergence.domainRowId, sourceMemoryId: divergence.sourceMemoryId };
        if (existing !== undefined) {
            const kept = stageCandidates[existing];
            stageCandidates[existing] = { ...kept, derivedFrom: [...kept.derivedFrom, derived] };
            continue;
        }
        stageIndex.set(key, stageCandidates.length);
        stageCandidates.push({
            domainId: divergence.domainId,
            content: sourceContent,
            normalizedHash: sourceNormalizedHash,
            category: sourceCategory,
            sourceMemoryId: divergence.sourceMemoryId,
            sourceIdentity,
            suggestedDomain: suggestedDomainFor(divergence.domainId),
            reason: reconcileReason(divergence),
            derivedFrom: [derived],
        });
    }
    archiveRowIds.sort((left, right) => left - right);
    return { archiveRowIds, stageCandidates, unrepairable };
}
/**
 * 通过注入的端口应用计划。这是唯一会写入的函数，
 * 它能写的也只有端口暴露的两种操作。
 *
 * 撤回先运行，然后才是提案：暂存时的拒绝不得留下
 * 半应用的计划却看起来已完成，而且这两组按构造互斥
 *（一次分歧要么是重写，要么是来源已死，绝不会两者兼有）。每个动作都单独报告——
 * 部分运行就打印为部分运行。
 */
export function applyRepair(plan, port, options = {}) {
    const at = options.now ?? Date.now();
    const journal = options.journal;
    const archived = [];
    const archiveRefusals = [];
    const staged = [];
    const stageRefusals = [];
    for (const rowId of plan.archiveRowIds) {
        const result = port.archiveDomainRow(rowId);
        if (result.ok) {
            if (result.changed)
                archived.push(rowId);
            else
                archiveRefusals.push({ rowId, error: 'already archived (idempotent re-run)' });
            journal?.({
                at,
                action: result.changed ? 'archive' : 'refuse',
                summary: result.changed
                    ? `archived domain row #${String(rowId)} (its source memory is gone)`
                    : `domain row #${String(rowId)} was already archived`,
                data: { rowId, changed: result.changed },
            });
        }
        else {
            archiveRefusals.push({ rowId, error: result.error });
            journal?.({ at, action: 'refuse', summary: `archive refused for domain row #${String(rowId)}`, data: { rowId, error: result.error } });
        }
    }
    for (const proposal of plan.stageCandidates) {
        const result = port.stageCandidate(proposal);
        if (result.ok) {
            const reproposed = result.reproposed === true;
            staged.push({
                domainId: proposal.domainId,
                normalizedHash: proposal.normalizedHash,
                sourceMemoryId: proposal.sourceMemoryId,
                candidateId: result.candidateId,
                created: result.created,
                reproposed,
            });
            journal?.({
                at,
                action: 'stage',
                summary: result.created
                    ? `staged candidate #${String(result.candidateId)} for ${proposal.domainId} (awaiting human approval)`
                    : reproposed
                        ? `re-proposed dead candidate #${String(result.candidateId)} for ${proposal.domainId} (its published copy is archived; awaiting human approval again)`
                        : `candidate #${String(result.candidateId)} already staged for ${proposal.domainId}`,
                data: {
                    candidateId: result.candidateId,
                    domainId: proposal.domainId,
                    normalizedHash: proposal.normalizedHash,
                    sourceMemoryId: proposal.sourceMemoryId,
                    derivedFrom: proposal.derivedFrom,
                    created: result.created,
                    reproposed,
                },
            });
        }
        else {
            stageRefusals.push({
                domainId: proposal.domainId,
                normalizedHash: proposal.normalizedHash,
                sourceMemoryId: proposal.sourceMemoryId,
                error: result.error,
            });
            journal?.({
                at,
                action: 'refuse',
                summary: `staging refused for ${proposal.domainId}`,
                data: { domainId: proposal.domainId, normalizedHash: proposal.normalizedHash, error: result.error },
            });
        }
    }
    return { archived, archiveRefusals, staged, stageRefusals, unrepairable: plan.unrepairable };
}
