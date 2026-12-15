/**
 * 全局域候选：什么可以成为 org/machine 知识，以及为什么。
 *
 * 方案最初的来源是复现扫描 —— “同一个归一化哈希
 * 出现在两个不同项目中”。2026-10-10 对实时存储
 * 测量显示该来源为空，而且不是缺陷造成的：
 *
 *   活动行 1292 · 不同项目 33 · 被 2+ 项目共享的哈希 0
 *   跨项目内容完全相同 0 · 连前 60 个字符相同也为 0
 *
 * 史官事实与项目绑定（文件路径、决策、事件细节），
 * 所以这种语料规模下不会发生精确归一化复现，也没有
 * 理由开始发生。若把该通道建立在这个门上，将产生一个
 * 永远为空的池，却看起来已经实现 —— “喂入一个明知
 * 不准确的来源”的失败，正是本项目明确拒绝的。
 *
 * 因此扫描仍留在这里作为测量（它回答“复现是否已经
 * 出现？”且重跑成本很低），而真正的来源是人工提升：
 * 有人将某条项目记忆认定为组织级知识。这
 * 也是唯一符合设计规则的来源：全局记忆
 * 须经人工确认，绝不自提升。
 *
 * 两条路径都只写入适配器自有的 `global_candidates` 表。以域身份
 * 发布到共享存储是另一个步骤，有自己的
 * 门：`publishGlobalCandidate`（WP9）执行写入，尚未
 * 发生的批准永远到不了它。
 */
import { DatabaseSync } from 'node:sqlite';
/** 拥有组织范围记忆的提供方身份。 */
export const ORG_DOMAIN_ID = 'dir:global:org';
/**
 * 绝不能跨越项目边界的凭据形态。
 *
 * 设计规则是“全局记忆只存储密钥的指针，绝不
 * 存储凭据正文” —— 项目本地备注可以合法包含
 * 凭据，但将其提升到共享域会泄漏给每个成员
 * 项目。
 *
 * 刻意保守：长串十六进制/base64 不会被标记，因为此
 * 语料库充满提交 ID 与摘要（到处都是 40 位十六进制 sha1），命中它们的规则
 * 会拦截几乎所有候选。只有上下文赋值、URL userinfo、私钥头
 * 和已知凭据前缀
 * 才算。
 */
const CREDENTIAL_RULES = [
    // 前导边界是 `[^A-Za-z0-9]` 而不是 `\b`，因为
    // 最重要的形态是 SCREAMING_SNAKE 环境变量名（`DB_PASSWORD=…`），而 `_` 是
    // 单词字符 —— `\bpassword` 在那里永远不会匹配。
    { rule: 'assign:password', pattern: /(?:^|[^A-Za-z0-9])(pass(word|wd|phrase)?|pwd)\s*[:=]\s*\S/i },
    { rule: 'assign:secret', pattern: /(?:^|[^A-Za-z0-9])(client[_-]?secret|secret[_-]?key|secret)\s*[:=]\s*\S/i },
    { rule: 'assign:api-key', pattern: /(?:^|[^A-Za-z0-9])(api[_-]?key|apikey|access[_-]?key|auth[_-]?token)\s*[:=]\s*\S/i },
    { rule: 'assign:token', pattern: /(?:^|[^A-Za-z0-9])(token|credential|private[_-]?key)\s*[:=]\s*\S/i },
    { rule: 'header:bearer', pattern: /authorization\s*[:=]\s*bearer\s+\S/i },
    { rule: 'url-userinfo', pattern: /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i },
    { rule: 'pem:private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { rule: 'prefix:openai', pattern: /\bsk-[A-Za-z0-9_-]{16,}/ },
    { rule: 'prefix:github', pattern: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/ },
    { rule: 'prefix:aws', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
    { rule: 'prefix:slack', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
    { rule: 'prefix:google', pattern: /\bAIza[0-9A-Za-z_-]{30,}/ },
];
/** 一段文本触发了哪些凭据规则（为空 = 可以安全共享）。 */
export function scanForCredentials(content) {
    return CREDENTIAL_RULES.filter(rule => rule.pattern.test(content)).map(rule => rule.rule);
}
/**
 * 复现扫描。今天它是一项测量：见模块注释。
 * 返回计数以及发现内容的样本，让报告能陈述
 * 数字，而不是暗示该通道有效。
 */
export function detectGlobalCandidates(store, options) {
    const domainId = options.domainId ?? ORG_DOMAIN_ID;
    const limit = options.limit ?? 25;
    const db = new DatabaseSync(options.corpusDbPath, { readOnly: true });
    try {
        const groups = db.prepare(`SELECT normalized_hash AS hash, COUNT(DISTINCT project_path) AS projects, MAX(id) AS newest
         FROM memories
        WHERE status = 'active' AND normalized_hash IS NOT NULL AND normalized_hash <> ''
          AND project_path NOT LIKE 'dir:global:%' AND project_path NOT LIKE 'git:global:%'
        GROUP BY normalized_hash
       HAVING COUNT(DISTINCT project_path) >= 2
        ORDER BY projects DESC, newest DESC
        LIMIT ?`).all(limit);
        const samples = [];
        let upserted = 0;
        let blocked = 0;
        for (const group of groups) {
            const members = db.prepare(`SELECT id, project_path, content, category FROM memories
          WHERE status = 'active' AND normalized_hash = ? ORDER BY id`).all(group.hash);
            const representative = members[members.length - 1];
            if (representative === undefined)
                continue;
            if (scanForCredentials(representative.content).length > 0) {
                blocked += 1;
                continue;
            }
            const candidate = store.upsertGlobalCandidate({
                domainId,
                content: representative.content,
                normalizedHash: group.hash,
                firstIdentity: representative.project_path,
                category: representative.category,
                sourceMemoryId: representative.id,
            }, options.now);
            for (const member of members) {
                // `memory:<id>` 标记来自已存储记忆的观察
                // 而不是来自实时会话。
                store.recordCandidateObservation({ candidateId: candidate.id, identity: member.project_path, sessionId: `memory:${String(member.id)}` }, options.now);
            }
            upserted += 1;
            samples.push({
                hash: group.hash,
                projects: group.projects,
                newestMemoryId: group.newest,
                content: representative.content.slice(0, 120),
            });
        }
        return { hashes: groups.length, upserted, blocked, samples };
    }
    finally {
        db.close();
    }
}
/** 从契约读取一条记忆（只读）以作提升决策。 */
export function readCorpusMemory(corpusDbPath, memoryId) {
    const db = new DatabaseSync(corpusDbPath, { readOnly: true });
    try {
        const row = db.prepare('SELECT id, project_path AS projectPath, category, content, normalized_hash AS normalizedHash, status '
            + 'FROM memories WHERE id = ?').get(memoryId);
        return row;
    }
    finally {
        db.close();
    }
}
/**
 * 将一条项目记忆提升到某个域的候选池 —— 由人工
 * 发起的来源。只写入适配器自有的表；发布是
 * 另一个步骤。
 *
 * 资格在此处而非发布时检查，这样审查者绝不会
 * 看到无法发布的候选：该记忆必须存在、处于
 * 活动状态、属于真实项目（尚未成为域身份），且不携带
 * 凭据正文。
 */
export function promoteMemoryToCandidate(store, options) {
    const domainId = options.domainId ?? ORG_DOMAIN_ID;
    if (store.getDomain(domainId) === undefined) {
        return { ok: false, error: `unknown domain '${domainId}' — define it before promoting into it` };
    }
    const memory = readCorpusMemory(options.corpusDbPath, options.memoryId);
    if (memory === undefined)
        return { ok: false, error: `no memory #${String(options.memoryId)} in the shared store` };
    if (memory.status !== 'active') {
        return { ok: false, error: `memory #${String(memory.id)} is ${memory.status}, not active` };
    }
    if (memory.projectPath.startsWith('dir:global:') || memory.projectPath.startsWith('git:global:')) {
        return { ok: false, error: `memory #${String(memory.id)} already lives in a global domain` };
    }
    const credentials = scanForCredentials(memory.content);
    if (credentials.length > 0) {
        return {
            ok: false,
            error: `memory #${String(memory.id)} trips ${credentials.join(', ')} — global memories carry POINTERS to secrets, `
                + 'never credential bodies. Rewrite it as a reference and promote that.',
        };
    }
    const candidate = store.upsertGlobalCandidate({
        domainId,
        content: memory.content,
        normalizedHash: memory.normalizedHash,
        firstIdentity: memory.projectPath,
        category: memory.category,
        sourceMemoryId: memory.id,
        ...(options.suggestedDomain === undefined ? {} : { suggestedDomain: options.suggestedDomain }),
        ...(options.suggestionReason === undefined ? {} : { suggestionReason: options.suggestionReason }),
    }, options.now);
    store.recordCandidateObservation({ candidateId: candidate.id, identity: memory.projectPath, sessionId: `memory:${String(memory.id)}` }, options.now);
    // 再读一次：upsert 刻意写入归零的计数器，并让
    // 观察行决定权重，因此插入的快照在返回时
    // 已经过时。
    const refreshed = store.getGlobalCandidate(candidate.id) ?? candidate;
    return { ok: true, candidate: refreshed, memory };
}
/**
 * 候选是否可以被批准。
 *
 * 复现门的存在是为了阻止机器检测到的一次性内容成为
 * 全组织的事实。人工提升是不同的信号：有人
 * 已经判断它属于组织级，而批准它是第二次人工行为 —— 所以
 * 适用的门是发布前检查（凭据、类别），而不是
 * 计数。
 */
export function approvalGate(store, candidate, capProbe) {
    if (candidate.state !== 'pending') {
        return { ok: false, error: `candidate #${String(candidate.id)} is ${candidate.state}, not pending` };
    }
    const credentials = scanForCredentials(candidate.content);
    if (credentials.length > 0) {
        return { ok: false, error: `candidate #${String(candidate.id)} trips ${credentials.join(', ')}` };
    }
    const domain = store.getDomain(candidate.domainId);
    if (domain === undefined)
        return { ok: false, error: `unknown domain '${candidate.domainId}'` };
    // 已发布的行需要类别（契约中其为 NOT NULL，且
    // 读取器按白名单过滤）—— 在此拒绝，而不是让
    // INSERT 因审查者无法处理的约束错误而失败。
    if (candidate.category === undefined || candidate.category === '') {
        return {
            ok: false,
            error: `candidate #${String(candidate.id)} carries no category; a published memory needs one `
                + `(one of: ${domain.shareCategories.join(', ') || 'the domain allowlist'})`,
        };
    }
    if (!domain.shareCategories.includes(candidate.category)) {
        // 用白名单之外的类别发布虽会成功，随后却
        // 永远不可见 —— 这是静默失败，所以预先拒绝。
        return {
            ok: false,
            error: `category ${candidate.category} is outside ${candidate.domainId}'s allowlist `
                + `(${domain.shareCategories.join(', ') || 'nothing'}) — publishing it would be invisible`,
        };
    }
    // 准入上限（2026-10-16）：`domains.cap` 由该域的
    // token 预算派生，而在此检查存在之前，它由 /ctx-global
    // list 展示，却没有任何执行逻辑 —— 域可以越过上限增长，
    // 却没有任何信号。按活动行计数，因此归档行会释放其名额。
    if (capProbe !== undefined) {
        const live = capProbe.countDomainMemories(candidate.domainId);
        if (live >= domain.cap) {
            return {
                ok: false,
                error: `${candidate.domainId} is at its cap (${String(live)}/${String(domain.cap)} live row(s)) — `
                    + 'withdraw a row or raise the domain budget before publishing another',
            };
        }
    }
    if (candidate.sourceMemoryId !== undefined)
        return { ok: true };
    if (candidate.distinctIdentities < 2) {
        return {
            ok: false,
            error: `candidate #${String(candidate.id)} was observed by only ${String(candidate.distinctIdentities)} project(s); `
                + 'a machine-detected promotion needs independent recurrence in at least two',
        };
    }
    return { ok: true };
}
/**
 * 将已批准的候选以其域身份发布到共享存储。
 * 这一步让组织知识真正生效：域
 * 身份本身就是一个对等项目，因此现有对等通道承载该行，无需
 * 第二个池、第二个水位或第二个摘要。
 *
 * 顺序至关重要且刻意如此：
 *
 *   1. 批准门（凭据、类别白名单、复现）—— 此处的
 *      拒绝不得产生任何代价；
 *   2. 写入；
 *   3. 状态转换，最后执行。
 *
 * 因此写入失败的候选会保持 `pending` 并可重试，
 * 而不是被标记为已批准，背后却是空的存储。
 */
export function publishGlobalCandidate(store, options) {
    const candidate = store.getGlobalCandidate(options.candidateId);
    if (candidate === undefined) {
        return { ok: false, error: `no candidate #${String(options.candidateId)}` };
    }
    // 该门是每项发布前置条件的唯一实现，因此
    // 命令接口、测试和此函数永远不会在
    // 什么可发布这一点上产生分歧。
    const gate = approvalGate(store, candidate, options.writer);
    if (!gate.ok)
        return { ok: false, error: gate.error };
    const domain = store.getDomain(candidate.domainId);
    if (domain === undefined)
        return { ok: false, error: `unknown domain '${candidate.domainId}'` };
    // 该门保证这些；重新读取为写入方收窄可选字段，
    // 而不需要非空断言。
    const category = candidate.category;
    if (category === undefined || category === '') {
        return { ok: false, error: `candidate #${String(candidate.id)} carries no category` };
    }
    const written = options.writer.publishDomainMemory({
        identity: candidate.domainId,
        category,
        content: options.contentOverride ?? candidate.content,
        ...options.importance === undefined ? {} : { importance: options.importance },
    });
    if (!written.ok)
        return { ok: false, error: `publish refused: ${written.detail}` };
    store.setGlobalCandidateState(candidate.id, 'approved', options.now);
    return {
        ok: true,
        memoryId: written.id,
        created: written.created,
        ...written.revived === true ? { revived: true } : {},
        identity: candidate.domainId,
        category,
    };
}
