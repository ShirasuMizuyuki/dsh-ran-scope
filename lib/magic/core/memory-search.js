import { DatabaseSync } from 'node:sqlite';
import { cosineSimilarity } from "./embedding-local.js";
import { errText } from "./types.js";
/**
 * `ctx_search` 的记忆通道——忠实移植 local-context-cost 的混合
 * 检索（`features/local-context-cost/search.ts` + `memory/storage-memory-fts.ts`，
 * v0.45.0），以只读方式读取同一个共享存储。
 *
 * 评分模型（MC search.ts:49-51, 320-330, 855-901）：
 *   hybrid  = SEMANTIC_WEIGHT(0.7) × cosine + FTS_WEIGHT(0.3) × reciprocal-rank
 *   single  = score × SINGLE_SOURCE_PENALTY(0.8)
 *   cosine  = clamp01；FTS 顺序 = bm25, updated_at DESC, id ASC；FTS 分数
 *             为 1/(rank+1)（getFtsScores:801-803），不是原始 bm25 值。
 *   sort    = score DESC, id ASC；preview = 220 字符并带 `…`。
 *
 * 通道：FTS5（`memories_fts MATCH`，净化 → 严格 AND，0 行 → 宽松
 * OR——storage-memory-fts.ts:63-123）作用于池（领域可见性规则
 * 与 recall 相同：自己的行完整，外来行需要 shareable + scope +
 * category 白名单——buildWorkspaceMemorySqlFilter:783-840），加上
 * 对 `memory_embeddings` 向量的只读语义通道。
 *
 * 语义评分的候选是 `ftsMatches ∪ storedVectorIds` ∩ 池
 *（MC selectSemanticCandidates:805-834）。缺少存储向量的候选可以在
 * 内存中嵌入，每次搜索有界——适配器从不写入 Magic
 * Context 的存储（MC 自己的读取路径回填会持久化向量）。
 *
 * 有意偏离（已记录，非静默）：没有 `visibleMemoryIds`
 * 抑制（适配器不跟踪当前提示已携带哪些行，search.ts:877-880）；
 * 内存中嵌入设有界以限制延迟。
 */
const FTS_SEMANTIC_CANDIDATE_LIMIT = 50;
const SEMANTIC_WEIGHT = 0.7;
const FTS_WEIGHT = 0.3;
const SINGLE_SOURCE_PENALTY = 0.8;
const RESULT_PREVIEW_LIMIT = 220;
export const DEFAULT_MEMORY_SEARCH_LIMIT = 10;
export const MAX_MEMORY_SEARCH_LIMIT = 25;
/** 单次搜索在内存中嵌入的行数上限（延迟守卫）。 */
export const MAX_IN_MEMORY_EMBEDDINGS = 32;
const ID_SHAPED_QUERY_MAX_TOKENS = 5;
const ID_SHAPED_TOKEN = /^#?\d+$/;
/** MC sanitizeFtsQuery（storage-memory-fts.ts:70-80）——每个空白 token
 *  变为带引号的字面量，因此 FTS5 运算符失去意义。 */
export function sanitizeFtsQuery(query) {
    const tokens = query
        .replaceAll('\0', ' ')
        .split(/\s+/)
        .filter((token) => token.length > 0);
    if (tokens.length === 0)
        return '';
    return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ');
}
/** MC relaxedFtsQuery（storage-memory-fts.ts:63-68）——仅词字符，长度
 *  > 2 或含数字，去重，最多 16 个，以 OR 连接。 */
export function relaxedFtsQuery(query) {
    const tokens = [...new Set(query.match(/[\p{L}\p{N}_]+/gu) ?? [])]
        .filter((token) => token.length > 2 || /\d/.test(token))
        .slice(0, 16);
    return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
}
/** MC parseIdShapedQuery（search.ts:297-321）——仅由 id token 组成的查询
 *（`#920`、`920 921`，最多 5 个）是直接查找，不是文本搜索。 */
export function parseIdShapedQuery(query) {
    const trimmed = query.trim();
    if (trimmed.length === 0)
        return null;
    const tokens = trimmed.split(/[\s,]+/).filter((token) => token.length > 0);
    if (tokens.length === 0 || tokens.length > ID_SHAPED_QUERY_MAX_TOKENS)
        return null;
    const ids = [];
    for (const token of tokens) {
        if (!ID_SHAPED_TOKEN.test(token))
            return null;
        const parsed = Number.parseInt(token.replace(/^#/, ''), 10);
        if (!Number.isFinite(parsed) || parsed <= 0)
            return null;
        ids.push(parsed);
    }
    return ids;
}
/** MC previewText（search.ts:328-333）。 */
export function previewText(text) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= RESULT_PREVIEW_LIMIT)
        return normalized;
    return `${normalized.slice(0, RESULT_PREVIEW_LIMIT - 1).trimEnd()}…`;
}
/** MC normalizeCosineScore（search.ts:320-326）。 */
function normalizeCosineScore(score) {
    if (!Number.isFinite(score))
        return 0;
    return Math.min(1, Math.max(0, score));
}
/** 工作区可见性谓词（MC buildWorkspaceMemorySqlFilter:783-840）：
 *  自己的身份可见一切，外来行必须 shareable + scope
 *  project/ecosystem/universe + 在活动领域的 category 白名单中。
 *  `table` 限定列引用（向量连接将 memories 别名为 m）。 */
export function domainVisibilityPredicate(space, table = 'memories') {
    const q = `${table}.`;
    const own = [...new Set(space.ownIdentities)].filter((id) => id.length > 0);
    const foreign = [...new Set(space.foreignIdentities)].filter((id) => id.length > 0 && !own.includes(id));
    const share = [...new Set(space.shareCategories)];
    const predicates = [];
    const params = [];
    if (own.length > 0) {
        predicates.push(`${q}project_path IN (${own.map(() => '?').join(', ')})`);
        params.push(...own);
    }
    if (foreign.length > 0 && share.length > 0) {
        predicates.push(`(${q}project_path IN (${foreign.map(() => '?').join(', ')})`
            + ` AND ${q}category IN (${share.map(() => '?').join(', ')})`
            + ` AND ${q}shareable = 1`
            + ` AND ${q}scope IN ('project','ecosystem','universe'))`);
        params.push(...foreign, ...share);
    }
    if (predicates.length === 0)
        return { clause: ' AND 0 = 1', params: [] };
    return { clause: ` AND (${predicates.join(' OR ')})`, params };
}
export function openMemorySearch(options) {
    const { logger } = options;
    let db;
    try {
        db = new DatabaseSync(options.dbPath, { readOnly: true });
    }
    catch (error) {
        const reason = `search store unavailable: ${errText(error)}`;
        return {
            search: () => Promise.resolve({ ok: false, reason }),
            dominantEmbeddingModel: () => undefined,
            paritySample: () => undefined,
            close: () => { },
        };
    }
    const tableExists = (name) => {
        try {
            return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
        }
        catch {
            return false;
        }
    };
    const hasMemories = tableExists('memories');
    // 两个辅助通道都是可选的：没有 FTS 索引或
    // embeddings 表的存储会用剩余通道运行（MC 将失败的 FTS
    // 查询视为空通道，search.ts:793-798）。
    const hasFts = tableExists('memories_fts');
    const hasVectors = tableExists('memory_embeddings');
    const search = async (request) => {
        const run = async () => {
            const trimmed = request.query.trim();
            if (trimmed.length === 0) {
                return { ok: false, reason: 'query is required' };
            }
            const limit = Math.max(1, Math.min(MAX_MEMORY_SEARCH_LIMIT, Math.floor(request.limit ?? DEFAULT_MEMORY_SEARCH_LIMIT)));
            // A3：适配器的统一通道仅覆盖 `memory` 来源；
            // 排除它的 sources 列表会产生零命中（MC UnifiedSearchOptions）。
            if (request.sources !== undefined && !request.sources.includes('memory')) {
                const empty = [];
                return {
                    ok: true,
                    hits: empty,
                    text: formatSearchResults(trimmed, empty),
                    ftsMatches: 0,
                    semanticMatches: 0,
                    suppressedVisible: 0,
                };
            }
            const { clause, params } = domainVisibilityPredicate(request.space);
            // embeddings 连接将 memories 别名为 `m`——重新限定谓词。
            const vectorVisibility = domainVisibilityPredicate(request.space, 'm');
            // ── 直接 id 查找（MC parseIdShapedQuery 短路）────────────
            const idShape = parseIdShapedQuery(trimmed);
            if (idShape !== null) {
                const placeholders = idShape.map(() => '?').join(', ');
                const rows = db.prepare(`SELECT id, category, content, created_at AS createdAt FROM memories WHERE id IN (${placeholders})${clause}`
                    + ' AND status IN (\'active\',\'permanent\')'
                    + ' AND (expires_at IS NULL OR expires_at > ?) ORDER BY id ASC').all(...idShape, ...params, request.now);
                const hits = rows.map((row) => ({
                    id: row.id,
                    category: row.category ?? '',
                    score: 1,
                    matchType: 'fts',
                    preview: previewText(row.content),
                }));
                return {
                    ok: true,
                    hits,
                    text: formatSearchResults(trimmed, hits),
                    ftsMatches: hits.length,
                    semanticMatches: 0,
                    suppressedVisible: 0,
                };
            }
            if (!hasMemories) {
                return { ok: false, reason: 'memories table missing' };
            }
            // ── 通道 1：FTS5（严格 AND，然后宽松 OR 回退）───────────────
            const ftsSql = (matchPlaceholder) => `SELECT memories.id AS id, memories.category AS category, memories.content AS content, memories.created_at AS createdAt`
                + ` FROM memories_fts INNER JOIN memories ON memories.id = memories_fts.rowid`
                + ` WHERE memories_fts MATCH ${matchPlaceholder}`
                + ` AND memories.status IN ('active','permanent')`
                + ` AND (memories.expires_at IS NULL OR memories.expires_at > ?)`
                + clause
                + ` ORDER BY bm25(memories_fts), memories.updated_at DESC, memories.id ASC`
                + ` LIMIT ?`;
            const runFts = (matchValue) => db.prepare(ftsSql('?')).all(matchValue, request.now, ...params, FTS_SEMANTIC_CANDIDATE_LIMIT);
            let ftsRows = [];
            if (hasFts) {
                try {
                    const sanitized = sanitizeFtsQuery(trimmed);
                    if (sanitized.length > 0)
                        ftsRows = runFts(sanitized);
                    if (ftsRows.length === 0) {
                        const relaxed = relaxedFtsQuery(trimmed);
                        if (relaxed.length > 0)
                            ftsRows = runFts(relaxed);
                    }
                }
                catch (error) {
                    // MC getFtsMatches:793-798——失败的 FTS 查询是空通道。
                    logger?.warn?.(`magic-context FTS lane failed: ${errText(error)}`);
                    ftsRows = [];
                }
            }
            // ── 通道 2：基于存储向量的语义（+ 有界内存回填）───
            const metaById = new Map(ftsRows.map((row) => [row.id, row]));
            const stored = new Map();
            const storedIds = [];
            if (hasVectors && request.queryEmbedding !== null && request.queryModelId !== null) {
                const rows = db.prepare(`SELECT m.id AS id, m.category AS category, m.content AS content, m.created_at AS createdAt, e.embedding AS embedding`
                    + ` FROM memory_embeddings e INNER JOIN memories m ON m.id = e.memory_id`
                    + ` WHERE e.model_id = ? AND m.status IN ('active','permanent')`
                    + ` AND (m.expires_at IS NULL OR m.expires_at > ?)${vectorVisibility.clause}`).all(request.queryModelId, request.now, ...vectorVisibility.params);
                const dims = request.queryEmbedding.length;
                for (const row of rows) {
                    if (row.embedding.length / 4 !== dims)
                        continue;
                    stored.set(row.id, new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4));
                    storedIds.push(row.id);
                    if (!metaById.has(row.id)) {
                        metaById.set(row.id, { id: row.id, category: row.category, content: row.content, createdAt: row.createdAt });
                    }
                }
            }
            const semanticScores = new Map();
            if (request.queryEmbedding !== null) {
                const candidateIds = new Set([
                    ...ftsRows.map((row) => row.id),
                    ...storedIds,
                ]);
                // 对无存储向量的候选进行有界内存回填。
                const missing = [...candidateIds]
                    .filter((id) => !stored.has(id) && metaById.has(id))
                    .slice(0, MAX_IN_MEMORY_EMBEDDINGS);
                if (missing.length > 0 && request.embedTexts !== undefined) {
                    try {
                        const vectors = await request.embedTexts(missing.map((id) => metaById.get(id).content));
                        if (vectors !== null) {
                            for (let i = 0; i < missing.length; i++) {
                                const vector = vectors[i];
                                if (vector !== undefined)
                                    stored.set(missing[i], vector);
                            }
                        }
                    }
                    catch {
                        // 失败开放：已存储的向量已覆盖其余部分
                    }
                }
                for (const id of candidateIds) {
                    const vector = stored.get(id);
                    if (vector === undefined)
                        continue;
                    semanticScores.set(id, normalizeCosineScore(cosineSimilarity(request.queryEmbedding, vector)));
                }
            }
            // ── 合并（MC mergeMemoryResults:836-904）────────────────────────────
            const ftsScores = new Map(ftsRows.map((row, rank) => [row.id, 1 / (rank + 1)]));
            const hits = [];
            let suppressedVisible = 0;
            const candidateIds = new Set([...semanticScores.keys(), ...ftsScores.keys()]);
            for (const id of candidateIds) {
                const meta = metaById.get(id);
                if (meta === undefined)
                    continue;
                // A3：created_at 窗口（两端含）。
                if (request.from !== undefined && meta.createdAt < request.from)
                    continue;
                if (request.to !== undefined && meta.createdAt > request.to)
                    continue;
                // A2：注入块已渲染的行从
                // 文本结果中抑制（MC suppressedVisibleMemoryIds；没有它最坏
                // 情况是冗余命中，绝不是正确性问题）。
                if (request.visibleMemoryIds?.has(id) === true) {
                    suppressedVisible += 1;
                    continue;
                }
                const semanticScore = semanticScores.get(id);
                const ftsScore = ftsScores.get(id);
                let score = 0;
                let matchType = 'fts';
                if (semanticScore !== undefined && ftsScore !== undefined) {
                    score = SEMANTIC_WEIGHT * semanticScore + FTS_WEIGHT * ftsScore;
                    matchType = 'hybrid';
                }
                else if (semanticScore !== undefined) {
                    score = semanticScore * SINGLE_SOURCE_PENALTY;
                    matchType = 'semantic';
                }
                else if (ftsScore !== undefined) {
                    score = ftsScore * SINGLE_SOURCE_PENALTY;
                    matchType = 'fts';
                }
                if (score <= 0)
                    continue;
                hits.push({
                    id,
                    category: meta.category ?? '',
                    score,
                    matchType,
                    preview: previewText(meta.content),
                });
            }
            hits.sort((left, right) => {
                if (right.score !== left.score)
                    return right.score - left.score;
                return left.id - right.id;
            });
            const page = hits.slice(0, limit);
            return {
                ok: true,
                hits: page,
                text: formatSearchResults(trimmed, page),
                ftsMatches: ftsRows.length,
                semanticMatches: semanticScores.size,
                suppressedVisible,
            };
        };
        // B3（MC single_store_reads）：一个延迟读事务，使 FTS
        // 通道、向量读取和池探测观察到同一快照。
        try {
            if (hasMemories || hasFts || hasVectors)
                db.exec('BEGIN');
            try {
                return await run();
            }
            finally {
                try {
                    db.exec('COMMIT');
                }
                catch {
                    /* 已中止的读事务——只读，无需回滚 */
                }
            }
        }
        catch (error) {
            return {
                ok: false,
                reason: `memory search failed: ${errText(error)}`,
            };
        }
    };
    return {
        search,
        dominantEmbeddingModel: () => {
            if (!hasVectors)
                return undefined;
            try {
                const row = db.prepare(`SELECT model_id, MIN(length(embedding)) / 4 AS dims, COUNT(*) AS n`
                    + ` FROM memory_embeddings GROUP BY model_id ORDER BY n DESC, model_id ASC LIMIT 1`).get();
                if (row === undefined || row.model_id.length === 0)
                    return undefined;
                return { modelId: row.model_id, dims: row.dims ?? 0 };
            }
            catch {
                return undefined;
            }
        },
        paritySample: (modelId) => {
            if (!hasVectors)
                return undefined;
            try {
                const row = db.prepare(`SELECT m.content AS content, e.embedding AS embedding`
                    + ` FROM memory_embeddings e INNER JOIN memories m ON m.id = e.memory_id`
                    + ` WHERE e.model_id = ? ORDER BY e.rowid DESC LIMIT 1`).get(modelId);
                if (row === undefined)
                    return undefined;
                return {
                    content: row.content,
                    embedding: new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4),
                };
            }
            catch {
                return undefined;
            }
        },
        close: () => {
            try {
                db.close();
            }
            catch { /* 已关闭 */ }
        },
    };
}
/** MC formatSearchResults（search.ts:2390-2413）限定于记忆通道；
 *  每个命中行的格式见 MC formatUnifiedSearchResult:2304-2311。 */
export function formatSearchResults(query, hits) {
    if (hits.length === 0) {
        return `No results found for "${query}" in project memories.`;
    }
    const body = hits.map((hit, index) => `[${index + 1}] [memory] score=${hit.score.toFixed(2)} id=${hit.id} category=${hit.category} match=${hit.matchType}\n${hit.preview}`);
    return `Found ${hits.length} result${hits.length === 1 ? '' : 's'} for "${query}":\n\n${body.join('\n\n')}`;
}
