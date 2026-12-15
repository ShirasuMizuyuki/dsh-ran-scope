/**
 * L1① v10 —— 先分类再路由的 machine/org 自动暂存（2026-10-12，用户
 * 指示）。上一段扫描契约存储，机械地把每个符合条件的记忆
 * 提升到 MACHINE 域——该默认值两个方向都错了：组织工作流（"project-a/project-b 必须
 * 串行部署"）因 SQL 规则读不懂内容而被路由到 machine，
 * 分类失败则静默默认 machine。用户的纠正：
 * 由 LLM 决定域，不能决定时记忆留在项目级——
 * 绝不猜测回退域（machine 或 org 都可能被其他项目
 * “看见”，因此猜任何一个都会掩盖失误）。
 *
 * 每个维护节拍的流程：
 *  1. 扫描已复现、在允许列表内、非全局的项目记忆
 *     （合并已启用全局域的 shareCategories——machine 与 org 一起，
 *     使分类器不会漏看任何受众）；
 *  2. 每个候选一次 LLM 调用：{"domain": "machine"|"org"|"project",
 *     "reason": "<one line>"}；
 *  3. 路由：machine → machine 池，org → org 池（仅当该域
 *     已启用且候选类别在其当前允许列表中——否则不暂存）；
 *     project / 无法解析 / 无 LLM → 不暂存。
 *
 * 建议随候选行携带（`suggested_domain` + `suggestion_reason`），
 * 使审查卡能显示分类器所说的内容，人类可推翻它
 * （卡片的“发布到另一域”选项）。发布始终由人完成——
 * 这一段只填充池。
 */
import { DatabaseSync } from 'node:sqlite';
const DEFAULT_LIMIT = 3;
const DEFAULT_MAX_PENDING = 10;
const CLASSIFY_MAX_TOKENS = 2048;
const CLASSIFY_INSTRUCTION = [
    'You are classifying a recurring project memory for possible global promotion. Judge which audience it belongs to:',
    '- "machine" (the GLOBAL domain, visible to every project on this machine): local tooling, machine-wide conventions, environment facts.',
    '- "org" (the WORK domain, visible only to a curated set of work projects): company/team infrastructure, cross-repo workflows, shared internal systems.',
    '- "project": project-specific only; must NOT be promoted.',
    'Reply with ONLY a JSON object: {"domain":"machine"|"org"|"project","reason":"<one line>"}',
].join('\n');
/** 从原始模型回复中提取分类；无法解析/缺失时为 undefined。 */
function parseClassification(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start)
        return undefined;
    let parsed;
    try {
        parsed = JSON.parse(text.slice(start, end + 1));
    }
    catch {
        return undefined;
    }
    const record = parsed;
    const domain = record.domain;
    if (domain !== 'machine' && domain !== 'org' && domain !== 'project')
        return undefined;
    const reason = typeof record.reason === 'string' && record.reason.trim() !== '' ? record.reason.trim() : undefined;
    return { domain, ...(reason === undefined ? {} : { reason }) };
}
async function classify(llm, route, row, sessionId) {
    const prompt = CLASSIFY_INSTRUCTION
        + '\n\nMemory content:\n' + row.content.slice(0, 600).replace(/\s+/g, ' ')
        + '\nCategory: ' + row.category;
    let text = '';
    try {
        const chunks = llm.stream({
            provider: route.provider,
            model: route.model,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            maxTokens: CLASSIFY_MAX_TOKENS,
            sessionId,
            purpose: 'compaction',
        });
        for await (const raw of chunks) {
            const chunk = raw;
            if (chunk.type === 'text-delta' && typeof chunk.index === 'number' && typeof chunk.text === 'string') {
                text += chunk.text;
            }
        }
    }
    catch {
        return undefined;
    }
    return parseClassification(text);
}
export async function autoStageGlobalCandidates(input) {
    const enabled = input.store.listDomains()
        .filter(domain => domain.enabled && (domain.kind === 'machine' || domain.kind === 'org'));
    if (enabled.length === 0)
        return { staged: [], skipped: [], reason: 'domain-missing' };
    if (input.llm === undefined || input.route === undefined) {
        // 用户的 fail-closed 指示：没有分类器则什么都不移动——
        // 记忆留在项目级，而不是被静默猜测
        // 进某个域。
        return { staged: [], skipped: [], reason: 'llm-unavailable' };
    }
    const limit = input.limit ?? DEFAULT_LIMIT;
    const maxPending = input.maxPending ?? DEFAULT_MAX_PENDING;
    // 队列守卫是域级的：每个池在自身已满时独立暂停
    // （已满的 org 池绝不能饿死 machine 池）。当每个
    // 已启用目标池都满时，整个遍在一开始就暂停。
    const queueGuard = (domainId) => input.store.listGlobalCandidates({ state: 'pending', domainId }).length >= maxPending;
    if (enabled.every(domain => queueGuard(domain.domainId))) {
        return { staged: [], skipped: [], reason: 'queue-full' };
    }
    let scan;
    try {
        const db = new DatabaseSync(input.corpusDbPath, { readOnly: true });
        try {
            const categories = JSON.stringify(enabled.flatMap(domain => [...domain.shareCategories]));
            scan = db.prepare(`SELECT id, content, category FROM memories
         WHERE status = 'active' AND scope = 'project' AND seen_count >= 2
           AND category IN (SELECT value FROM json_each(?))
           AND project_path NOT LIKE 'dir:global:%' AND project_path NOT LIKE 'git:global:%'
         ORDER BY updated_at DESC LIMIT 50`).all(categories);
        }
        finally {
            db.close();
        }
    }
    catch {
        return { staged: [], skipped: [], reason: 'domain-missing' };
    }
    const staged = [];
    const skipped = [];
    const seenRefusals = new Set();
    const sessionId = 'mc-maintenance';
    // 精确检测“本遍创建”：任何池中已有的内容
    // 在循环前已知；upsert 按 (domain, hash) 幂等，因此
    // 重扫返回同一行，不得计为新增。
    const known = new Set(input.store.listGlobalCandidates().map(candidate => candidate.id));
    for (const row of scan) {
        if (staged.length >= limit)
            break;
        const verdict = await classify(input.llm, input.route, row, sessionId);
        if (verdict === undefined || verdict.domain === 'project') {
            const reason = verdict === undefined ? 'unclassified' : 'project-scope';
            if (!seenRefusals.has(`${String(row.id)}:${reason}`)) {
                skipped.push({ memoryId: row.id, reason });
                seenRefusals.add(`${String(row.id)}:${reason}`);
            }
            continue;
        }
        const target = enabled.find(domain => domain.kind === verdict.domain);
        if (target === undefined) {
            if (!seenRefusals.has(`${String(row.id)}:target-disabled`)) {
                skipped.push({ memoryId: row.id, reason: 'target-disabled' });
                seenRefusals.add(`${String(row.id)}:target-disabled`);
            }
            continue;
        }
        if (queueGuard(target.domainId)) {
            if (!seenRefusals.has(`${String(row.id)}:queue-full`)) {
                skipped.push({ memoryId: row.id, reason: 'queue-full' });
                seenRefusals.add(`${String(row.id)}:queue-full`);
            }
            continue;
        }
        if (!target.shareCategories.includes(row.category)) {
            if (!seenRefusals.has(`${String(row.id)}:outside-allowlist`)) {
                skipped.push({ memoryId: row.id, reason: 'outside-allowlist' });
                seenRefusals.add(`${String(row.id)}:outside-allowlist`);
            }
            continue;
        }
        const result = promoteMemoryToCandidate(input.store, { corpusDbPath: input.corpusDbPath, memoryId: row.id, domainId: target.domainId, now: input.now }, verdict.domain, verdict.reason);
        if (result.ok) {
            if (!known.has(result.candidate.id)) {
                known.add(result.candidate.id);
                staged.push({ candidateId: result.candidate.id, memoryId: row.id, domainId: target.domainId });
            }
            continue;
        }
        const key = `${String(row.id)}:${result.error}`;
        if (!seenRefusals.has(key)) {
            skipped.push({ memoryId: row.id, reason: result.error });
            seenRefusals.add(key);
        }
    }
    return { staged, skipped };
}
function promoteMemoryToCandidate(store, options, suggestedDomain, suggestionReason) {
    const memory = readCorpusMemory(options.corpusDbPath, options.memoryId);
    if (memory === undefined)
        return { ok: false, error: 'no memory in shared store' };
    if (memory.status !== 'active')
        return { ok: false, error: `memory is ${memory.status}` };
    const candidate = store.upsertGlobalCandidate({
        domainId: options.domainId,
        content: memory.content,
        normalizedHash: memory.normalizedHash,
        firstIdentity: memory.projectPath,
        category: memory.category,
        sourceMemoryId: memory.id,
        suggestedDomain,
        ...(suggestionReason === undefined ? {} : { suggestionReason }),
    }, options.now);
    store.recordCandidateObservation({ candidateId: candidate.id, identity: memory.projectPath, sessionId: `memory:${String(memory.id)}` }, options.now);
    const refreshed = store.getGlobalCandidate(candidate.id) ?? candidate;
    return { ok: true, candidate: refreshed };
}
function readCorpusMemory(corpusDbPath, memoryId) {
    try {
        const db = new DatabaseSync(corpusDbPath, { readOnly: true });
        try {
            const row = db.prepare('SELECT id, content, category, normalized_hash, project_path, status FROM memories WHERE id = ?').get(memoryId);
            if (row === undefined)
                return undefined;
            return {
                id: Number(row.id),
                content: String(row.content),
                category: String(row.category),
                normalizedHash: String(row.normalized_hash),
                projectPath: String(row.project_path),
                status: String(row.status),
            };
        }
        finally {
            db.close();
        }
    }
    catch {
        return undefined;
    }
}
