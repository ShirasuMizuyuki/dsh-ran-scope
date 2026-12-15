/**
 * 向量通道：测量接管造成的退化，并规划
 * （绝不执行）回填。
 *
 * 为何交付物是测量而非修复
 * ---------------------------------------------
 * local-context-cost 以前拥有 `memory_embeddings` 并负责重新填充它。那项工作现在没有
 * 所有者，适配器中也没有任何东西写入嵌入，因此该通道悄然
 * 退化：召回仍然*能用*，只是返回的邻居更少。
 * 截至 2026-10-10，损伤已经可测量，却直到现在才被测量：
 *
 *   活动 1224 · 已嵌入 904 (73.9%) · 缺失 404
 *   最新已嵌入记忆 id 1103，最新记忆 id 1326 —— 在 id 1103
 *   之后写入的内容都没有嵌入，且该前沿之下有 194 行丢失了嵌入
 *
 * 两个嵌入空间共存（截至 2026-10-10，一个模型约 744 行，
 * 另一个约 96 行 —— 请重新测量，不要信任这些数字）。写入错误的
 * 空间，或写入第三个空间，正是本模块存在所要防止的特定故障：
 * `memory_embeddings` 以 `(memory_id, model_id)` 为键，因此空间错误的行
 * 不是错误 —— 它只是对使用另一空间的读取器
 * 永远不可见。
 *
 * 所以本模块只读：它报告覆盖率，并交回回填会采用的 id 列表。
 * 写入本身位于 `vector-backfill.ts`（WP11），
 * 正好消费这份计划。开关（`memory.vectorBackfill`）
 * 在 2026-10-12 之前默认为关闭，此后默认开启（写入路径
 * 从不嵌入，所以默认关闭的通道会让中文语义召回随着每条新行
 * 一起退化）；催生原始措辞的 phase-D 盲区
 * 已封闭，对等门不可选。
 */
import { DatabaseSync } from 'node:sqlite';
function tableExists(db, name) {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}
function columnNames(db, table) {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
}
/** 从共享存储读取该通道的状态。无法读取时为 `undefined`。 */
export function measureVectorLane(corpusDbPath) {
    let db;
    try {
        db = new DatabaseSync(corpusDbPath, { readOnly: true });
    }
    catch {
        return undefined;
    }
    try {
        if (!tableExists(db, 'memories') || !tableExists(db, 'memory_embeddings'))
            return undefined;
        const memoryColumns = columnNames(db, 'memories');
        const activeFilter = memoryColumns.has('status') ? "WHERE status = 'active'" : '';
        const active = Number(db.prepare(`SELECT COUNT(*) AS c FROM memories ${activeFilter}`).get().c);
        const newestMemoryId = Number(db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM memories ${activeFilter}`).get().m);
        // 空间占比在活动语料库上测量：它们回答的
        // 问题是“活动记忆实际位于哪个空间”，而读取器只看
        // 活动行。
        const activeJoin = memoryColumns.has('status') ? "WHERE m.status = 'active'" : '';
        const spaces = db.prepare(`SELECT e.model_id AS modelId, COUNT(*) AS rows, COUNT(DISTINCT e.memory_id) AS memories
         FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id ${activeJoin}
        GROUP BY e.model_id ORDER BY rows DESC, modelId`).all();
        const totalRows = spaces.reduce((sum, space) => sum + Number(space.rows), 0);
        const embeddedIds = db.prepare(`SELECT DISTINCT e.memory_id AS id FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id ${memoryColumns.has('status') ? "WHERE m.status = 'active'" : ''}`).all();
        const embedded = embeddedIds.length;
        const dominantModelId = spaces[0]?.modelId;
        const dominantIds = dominantModelId === undefined
            ? new Set()
            : new Set(db.prepare(`SELECT DISTINCT e.memory_id AS id FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id
            WHERE e.model_id = ? ${memoryColumns.has('status') ? "AND m.status = 'active'" : ''}`).all(dominantModelId).map(row => Number(row.id)));
        const allEmbeddedIds = new Set(embeddedIds.map(row => Number(row.id)));
        const activeIds = db.prepare(`SELECT id FROM memories ${activeFilter}`).all()
            .map(row => Number(row.id));
        // 前沿是拥有嵌入的最新活动记忆。取
        // 原始 MAX(memory_id) 反而会让归档行残留的嵌入
        // 看起来像进展，并掩盖其后的积压。
        const newestEmbeddedMemoryId = embeddedIds.reduce((max, row) => Math.max(max, Number(row.id)), 0);
        let unembeddedAboveFrontier = 0;
        let gapsBelowFrontier = 0;
        let dominantCoverageCount = 0;
        for (const id of activeIds) {
            if (!allEmbeddedIds.has(id)) {
                if (id > newestEmbeddedMemoryId)
                    unembeddedAboveFrontier += 1;
                else
                    gapsBelowFrontier += 1;
            }
            if (dominantIds.has(id))
                dominantCoverageCount += 1;
        }
        const multiSpaceMemories = Number(db.prepare('SELECT COUNT(*) AS c FROM (SELECT memory_id FROM memory_embeddings GROUP BY memory_id HAVING COUNT(DISTINCT model_id) > 1)').get().c);
        return {
            active,
            embedded,
            missing: active - embedded,
            coverage: active === 0 ? 0 : embedded / active,
            spaces: spaces.map(space => ({
                modelId: space.modelId,
                rows: Number(space.rows),
                memories: Number(space.memories),
                share: totalRows === 0 ? 0 : Number(space.rows) / totalRows,
            })),
            ...dominantModelId === undefined ? {} : { dominantModelId },
            frontier: { newestEmbeddedMemoryId, newestMemoryId, unembeddedAboveFrontier },
            gapsBelowFrontier,
            multiSpaceMemories,
            dominantCoverage: active === 0 ? 0 : dominantCoverageCount / active,
        };
    }
    catch {
        return undefined;
    }
    finally {
        db.close();
    }
}
/**
 * 可搜索集合（`active` + `permanent`，未过期）上的覆盖率。
 * 本地通道保持 `measureVectorLane` 的仅活动契约；这是
 * 状态查询和重建状态机使用的远程目标空间视图。
 */
export function measureTargetCoverage(corpusDbPath, modelId, options = {}) {
    if (modelId.trim() === '')
        return undefined;
    let db;
    try {
        db = new DatabaseSync(corpusDbPath, { readOnly: true });
    }
    catch {
        return undefined;
    }
    try {
        if (!tableExists(db, 'memories'))
            return undefined;
        const columns = columnNames(db, 'memories');
        const statuses = options.includePermanent === true ? "('active','permanent')" : "('active')";
        const statusFilter = columns.has('status') ? `AND m.status IN ${statuses}` : '';
        const expiryFilter = columns.has('expires_at')
            ? `AND (m.expires_at IS NULL OR m.expires_at > ${Math.floor(options.now ?? Date.now())})`
            : '';
        const totalRow = db.prepare(`SELECT COUNT(*) AS n FROM memories m WHERE 1=1 ${statusFilter} ${expiryFilter}`).get();
        const coveredRow = tableExists(db, 'memory_embeddings')
            ? db.prepare(`SELECT COUNT(DISTINCT m.id) AS n FROM memories m
           JOIN memory_embeddings e ON e.memory_id = m.id AND e.model_id = ?
           WHERE 1=1 ${statusFilter} ${expiryFilter}`).get(modelId)
            : undefined;
        const total = Number(totalRow?.n ?? 0);
        const covered = Number(coveredRow?.n ?? 0);
        return { total, covered, missing: Math.max(0, total - covered) };
    }
    catch {
        return undefined;
    }
    finally {
        db.close();
    }
}
/**
 * 回填会选取哪些记忆，以及它可以写入哪个空间。
 *
 * 候选是活动记忆，且在主导模型下没有嵌入行。
 * 这涵盖“从未嵌入”和“仅在另一个空间嵌入”
 * 两种情况 —— 第二种正是空间迁移在不创建第三
 * 空间的情况下完成的方式。
 *
 * 仅当存储完全没有空间时才使用 `bootstrapModelId`：它是
 * 空语料库的首个写入者路径。它绝不覆盖已有的
 * 主导空间。
 *
 * 不写入任何内容。契约写入仍在前面。
 */
export function planBackfill(corpusDbPath, options = {}) {
    const report = measureVectorLane(corpusDbPath);
    if (report === undefined)
        return undefined;
    const limit = options.limit ?? 64;
    const db = new DatabaseSync(corpusDbPath, { readOnly: true });
    try {
        const bootstrap = options.bootstrapModelId?.trim() ?? '';
        const explicit = options.targetModelId?.trim() ?? '';
        // 显式目标（远程或本地身份）具有权威性。没有
        // 时保留旧的本地行为：主导空间，或在存储完全没有空间时
        // 使用首个写入者引导。
        const dominant = explicit !== ''
            ? explicit
            : report.dominantModelId ?? (bootstrap === '' ? undefined : bootstrap);
        if (dominant === undefined) {
            return { modelId: '', candidates: [], total: 0, reason: 'no embedding space exists yet — the first writer decides the space' };
        }
        const memoryColumns = columnNames(db, 'memories');
        const activeFilter = memoryColumns.has('status')
            ? `AND m.status IN ${options.includePermanent === true ? "('active','permanent')" : "('active')"}`
            : '';
        const expiryFilter = memoryColumns.has('expires_at')
            ? `AND (m.expires_at IS NULL OR m.expires_at > ${Math.floor(options.now ?? Date.now())})`
            : '';
        // 最新优先（2026-10-10）。会话最可能搜索的行
        // 是最近写入的行，所以该通道先弥合前沿缺口，
        // 再逐步处理更早的流失空洞。该顺序是一项策略：
        // tests/vector-lane.spec.ts 固定了它，翻回即回滚。
        const missing = db.prepare(`SELECT m.id AS id FROM memories m
        WHERE NOT EXISTS (SELECT 1 FROM memory_embeddings e WHERE e.memory_id = m.id AND e.model_id = ?)
        ${activeFilter}
        ${expiryFilter}
        ORDER BY m.id DESC`).all(dominant);
        const ids = missing.map(row => Number(row.id));
        return {
            modelId: dominant,
            candidates: ids.slice(0, limit),
            total: ids.length,
            ...ids.length === 0
                ? {
                    reason: report.active === 0
                        ? 'no active memories to embed'
                        : 'every active memory already has a row in the dominant space',
                }
                : {},
        };
    }
    catch {
        return undefined;
    }
    finally {
        db.close();
    }
}
/** 健康报告的一行：退化的形态，而不只是百分比。 */
export function describeVectorLane(report) {
    const spaces = report.spaces
        .map(space => `${space.modelId.replace('embedding-provider:', '')} ${String(space.rows)} 行 (${(space.share * 100).toFixed(0)}%)`)
        .join(' / ');
    return `active ${String(report.active)} · 已嵌入 ${String(report.embedded)} (${(report.coverage * 100).toFixed(1)}%) · `
        + `缺 ${String(report.missing)}（前沿之上 ${String(report.frontier.unembeddedAboveFrontier)} / 前沿之下 ${String(report.gapsBelowFrontier)}）· `
        + `空间：${spaces === '' ? '无' : spaces}`;
}
