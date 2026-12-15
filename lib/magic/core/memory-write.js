/**
 * 记忆写入路径——local-context-cost 记忆功能的另一半。
 *
 * 本模块写入 local-context-cost 共享的 `context.db`，因此这里的每条
 * 语句和默认值都是对 MC 存储契约的复刻，而不是
 * 自行发明。该契约（已对照 `packages/plugin/src/features/
 * local-context-cost/memory/promotion.ts`、`storage-memory.ts` 以及线上 v94
 * 模式验证）如下：
 *
 *  - 身份：`git:<root-commit-sha>` / `dir:<md5(path.resolve(dir))[:12]>`；
 *  - 哈希：`md5(content.toLowerCase().replace(/\s+/g,' ').trim())`，
 *    去重键是 `UNIQUE(project_path, category, normalized_hash)`；
 *  - 重复事实只会增加 `seen_count` + `last_seen_at`/`updated_at`
 *    （绝不会复活已归档行，因为 UNIQUE 覆盖所有状态）；
 *  - 新行的 `importance = 50`、`scope = 'project'`、`shareable = 0`、
 *    `source_type = 'historian'`、`status = 'active'`、`verification_status =
 *    'unverified'`、`seen_count = 1`、`retrieval_count = 0`，四个
 *    时间戳都等于 `now`，并且只有 TTL 类别才有 `expires_at`；
 *  - 提升是纯追加：既不写 `memory_mutation_log`，也不写
 *    `project_memory_epoch`。新行通过 m[1] 中的
 *    `maxMemoryId` 水位线变得可见，绝不通过重建 m[0]。
 *
 * 有意分歧，已记录供评审：MC 在 compartment 发布事务内进行提升，因此提升失败会回滚发布。
 * 我们的 compartment 在提升运行时已经持久化，所以我们采用失败放行，
 * 记录错误日志，让之后的处理轮次从已存事实重试——回收
 * 不得因记忆缺陷而停滞，任何事实都不丢失。
 *
 * 下面的代理写入路径（`writeMemory` / `updateMemory` / `archiveMemory`
 * / `mergeMemory` / `getMemory` / `listMemories`）复刻同一契约的 §11，
 * 并增加了提升有意省略的非增量机制：
 * `update`/`archive`/`superseded` 的 `memory_mutation_log` 增量，以及
 * §4.5 的内容变更即清空不变量。它绝不增加
 * `project_memory_epoch`（契约 §5.2：会话内变更走 m[1]），
 * 除了失效之外绝不触碰 FTS 或嵌入表。
 * （§8.4 模块权限守卫已随 2026-10-13 语料库切换退役——
 * 自有语料库中不存在任何权限表。）
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { MEMORY_SCHEMA_MAX_VERSION, normalizeMemoryContent } from "./memory-bridge.js";
import { V2_MEMORY_CATEGORIES, isPromotableCategory, resolveExpiresAt, resolveHistorianExpiresAt } from "./memory-categories.js";
import { errText } from "./types.js";
/** MC 的 `normalize-hash.ts`：对经过空白/大小写规范化的内容取 md5。 */
export function normalizedMemoryHash(content) {
    return createHash('md5').update(normalizeMemoryContent(content), 'utf8').digest('hex');
}
/**
 * 记忆化验证 SKIP 的内容身份（`skip` = “仅凭文本无法判断”）。
 * 特意对完全一致的内容使用 sha256，而不是去重
 * md5：只要文本有任何变化（一次 `stale`
 * 重写、一次人工编辑、一次重新提升），跳过就必须失效；而去重键会规范化
 * 空白/大小写，这会让表面性编辑看起来像同一行。
 * 摘要截断为 32 个十六进制字符——这是相等性令牌，不是
 * 安全边界。
 */
export function memoryContentHash(content) {
    return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 32);
}
/** v2 分类法是代理写入路径唯一接受的类别集合（§3.1）。 */
export function isWritableMemoryCategory(category) {
    return typeof category === 'string' && V2_MEMORY_CATEGORIES.includes(category);
}
const INSERT_MEMORY = `
  INSERT INTO memories(
    project_path, category, content, normalized_hash, importance, scope, shareable,
    source_session_id, source_type, seen_count, retrieval_count,
    first_seen_at, created_at, updated_at, last_seen_at,
    status, expires_at, verification_status
  ) VALUES(?, ?, ?, ?, 50, 'project', 0, ?, 'historian', 1, 0, ?, ?, ?, ?, 'active', ?, 'unverified')
`;
/**
 * {@link HISTORIAN_DAILY_CAP} 的滚动窗口：24 小时实际时间，而不是
 * 自然日——没有时区，没有重置时刻，不会弄错任何东西。
 */
const HISTORIAN_DAILY_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * 每滚动 24 小时新增 historian 行的软上限（用户决定
 * 2026-10-16）。测得的流入约为每天 ~120 行，峰值为 166，因此这是
 * 防止提取失控的护栏，而不是对正常运行限流：
 * 超出部分在本次处理中跳过，提升
 * 日志行中带 `reason: 'daily-cap'`（事实仍留在 compartment 中，下一轮会
 * 幂等地重新提升）。已存在哈希的再次遇到不计数——它们
 * 不插入任何内容。
 */
const HISTORIAN_DAILY_CAP = 150;
/**
 * WP9/WP10——DOMAIN 记忆：由一个合成域身份拥有，并且每个
 * 对等项目都可读取。
 *
 * 使它可见的那两列会被显式写入：
 * `scope = 'universe'` 和 `shareable = 1`。这里的其他每条插入路径
 * 都把这两列交给模式（`'project'` / `0`），这对项目事实是正确的，
 * 却会让域行对它正为之存在的项目不可见——
 * 已发布，却无人看见。
 *
 * `expires_at` 故意为 NULL。契约的 TTL 类别是两个
 * 旧类别；组织知识不会腐烂，而静默过期的域行
 * 会连带失去其可见性。
 *
 * `source_type = 'user'` 记录它是人类发布的（审批关卡），
 * 而不是 historian：MC 保留这一区分，这是之后判断
 * 哪些行由机器推导出来的唯一方式。
 */
const INSERT_DOMAIN_MEMORY = `
  INSERT INTO memories(
    project_path, category, content, normalized_hash, importance, scope, shareable,
    source_session_id, source_type, seen_count, retrieval_count,
    first_seen_at, created_at, updated_at, last_seen_at,
    status, expires_at, verification_status
  ) VALUES(?, ?, ?, ?, ?, 'universe', 1, ?, 'user', 1, 0, ?, ?, ?, ?, 'active', NULL, 'unverified')
`;
/**
 * MC 的 `getMemorySelectColumns`（§11.1），逐字保留列清单和别名。
 * 下面每个读取器/写入器都通过它投影，因此一行总是以
 * 存储层会返回的相同形态返回。
 */
const MEMORY_SELECT_COLUMNS = `
  memories.id AS id,
  memories.project_path AS projectPath,
  memories.category AS category,
  memories.content AS content,
  memories.normalized_hash AS normalizedHash,
  COALESCE(memories.importance, 50) AS importance,
  COALESCE(memories.scope, 'project') AS scope,
  COALESCE(memories.shareable, 0) AS shareable,
  memories.source_session_id AS sourceSessionId,
  memories.source_type AS sourceType,
  memories.seen_count AS seenCount,
  memories.retrieval_count AS retrievalCount,
  memories.first_seen_at AS firstSeenAt,
  memories.created_at AS createdAt,
  memories.updated_at AS updatedAt,
  memories.last_seen_at AS lastSeenAt,
  memories.last_retrieved_at AS lastRetrievedAt,
  memories.status AS status,
  memories.expires_at AS expiresAt,
  memories.verification_status AS verificationStatus,
  memories.verified_at AS verifiedAt,
  memories.superseded_by_memory_id AS supersededByMemoryId,
  memories.merged_from AS mergedFrom,
  memories.metadata_json AS metadataJson
`;
/** 21 个值的代理 INSERT（§11.1）：13 个绑定参数，其余为字面量。 */
const INSERT_AGENT_MEMORY = `
  INSERT INTO memories
    (project_path, category, content, normalized_hash, importance,
     source_session_id, source_type, seen_count, retrieval_count,
     first_seen_at, created_at, updated_at, last_seen_at, last_retrieved_at,
     status, expires_at, verification_status, verified_at,
     superseded_by_memory_id, merged_from, metadata_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, NULL,
          'active', ?, 'unverified', NULL, NULL, NULL, ?)
`;
/**
 * 内容重复时增加 `seen_count`。`COALESCE` 与 Rust
 * 门面的 NULL 容忍形式一致（契约 §9.2）；上面的提升语句
 * 保持 MC 的字面 `seen_count + 1` 不变。
 */
const BUMP_SEEN_COUNT = `
  UPDATE memories SET seen_count = COALESCE(seen_count, 0) + 1, last_seen_at = ?, updated_at = ? WHERE id = ?
`;
/**
 * 显式检索遥测（契约 §9.1）。
 *
 * 与 MC 的 `updateMemoryRetrievalCount` 语句有意分歧，
 * 后者还会写入 `updated_at = ?`。这里的 `updated_at` 是承重字段：
 * `memory-bridge.ts` 用 `id:updated_at` 组成 m[0] 池摘要，
 * 并按 `updated_at DESC` 顺序渲染池，因此每次读取都增加它会
 * 重建缓存前缀并重排注入块——这正是
 * m[0]/m[1] 拆分要防止的缓存破坏。MC 自己的注释
 * 称这个计数器为“遥测，不是正确性”，因此计数器和
 * `last_retrieved_at` 会移动，而 `updated_at` 刻意不动。
 */
const BUMP_RETRIEVAL_COUNT = `
  UPDATE memories SET retrieval_count = COALESCE(retrieval_count, 0) + 1, last_retrieved_at = ? WHERE id = ?
`;
/** 按 id 寻址写入的所有权探测（§8.1 OWNED）。 */
const SELECT_OWNER = 'SELECT project_path AS projectPath FROM memories WHERE id = ?';
/**
 * `update`（§11.3 工具层内容/类别，以及 Rust 门面的连接清理）
 * 加上 `importance`，以便工具层可以重新排序记忆。
 * `shareable = 0` 重置是 MC 的失败关闭不变量（§4.3）：分类
 * 判断是针对旧内容打分的。
 */
const UPDATE_MEMORY_CONTENT = `
  UPDATE memories
     SET content = ?, category = ?, normalized_hash = ?, updated_at = ?,
         importance = COALESCE(?, importance),
         shareable = 0, classified_at = NULL,
         mural_cue = NULL, mural_cue_hash = NULL, mural_cue_at = NULL,
         mural_cue_rejection_count = 0
   WHERE id = ?
`;
const ARCHIVE_MEMORY = `
  UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?
`;
const ARCHIVE_MEMORY_WITH_REASON = `
  UPDATE memories SET status = 'archived', metadata_json = ?, updated_at = ? WHERE id = ?
`;
/** 被另一个记忆替换的合并/归档来源（§11.4）。 */
const SUPERSEDE_MEMORY = `
  UPDATE memories
     SET status = 'archived', superseded_by_memory_id = ?,
         metadata_json = COALESCE(?, metadata_json), updated_at = ?
   WHERE id = ?
`;
/** 分类评分（仅元数据——见接口说明）：importance
 * 分数加上 `classified_at` 时间戳，按所有权和状态限定。 */
const CLASSIFY_MEMORY = `
  UPDATE memories SET importance = ?, classified_at = ?
   WHERE project_path = ? AND id = ? AND status IN ('active','permanent')
`;
/** 合并目标（规范）聚合（§11.4）。 */
const MERGE_MEMORY_TARGET = `
  UPDATE memories
     SET content = ?, normalized_hash = ?, seen_count = ?, retrieval_count = ?,
         merged_from = ?, status = ?, updated_at = ?, shareable = 0, classified_at = NULL
   WHERE id = ?
`;
/** 变更日志原语（§6.2）：`update` / `archive` / `superseded`。 */
const APPEND_MUTATION = `
  INSERT INTO memory_mutation_log
    (project_path, mutation_type, target_memory_id, superseded_by_id, category, new_content, queued_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`;
/**
 * §4.3 的恢复那一半（WP4——此适配器成为共享的所有者）。
 *
 * MC 会在每次内容变更时清除 `shareable`，因为其分类判断
 * 是针对旧文本打分的。当 MC 的分类任务
 * 拥有该标志并会重新给行打分时，这是一致的。一旦此适配器拥有共享，
 * 就没有任何东西会重新打分：被重写的组织记忆会从其他所有
 * 项目的视图中消失，被重写的共享事实也会悄然停止跨项目传播——
 * 这是一次没人要求的撤回。
 *
 * `scope` 不需要恢复：两条重置语句都不触碰它。
 * `AND shareable = 0` 守卫只是让写入在已有东西把值放回去时保持空操作；
 * 恢复的决定是在变更运行前做出的
 *（见 {@link sharingToRestore}），绝不是由守卫决定。
 */
const RESTORE_SHARING = 'UPDATE memories SET shareable = ? WHERE id = ? AND shareable = 0';
/**
 * 内容变更是否必须恢复一行的共享状态，以及恢复到什么值。
 *
 * 故意单向：曾经共享的行（`shareable = 1`）保留
 * 共享；未共享的行绝不会被提升。反向才是
 * 会泄露的方向——编辑绝不能扩大可见性。
 *
 * `shareable` 通过 §11.1 投影读取，该投影会把旧式
 * NULL COALESCE 为 0，因此 NULL 行按私有处理，而不是未知。
 */
export function sharingToRestore(row) {
    if (row === null || row === undefined)
        return undefined;
    return row.shareable === 1 ? 1 : undefined;
}
/** `list`（§11.6）：一个项目的可注入行，按 MC 的渲染顺序。 */
const listMemoriesSql = (unverifiedOnly, recurrenceFirst = false) => `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories
   WHERE project_path = ? AND status IN ('active','permanent') AND (expires_at IS NULL OR expires_at > ?)`
    + (unverifiedOnly ? ` AND verification_status = 'unverified'` : '')
    + (recurrenceFirst
        ? // 清扫内部顺序，仅供维护——上面的 §11.6 渲染顺序
            // 保持不变。跨会话重新推导出的事实（seen_count ≥ 2）是
            // 除结论本身之外最强的保留证据，所以清扫
            // 先裁定它。
            ' ORDER BY COALESCE(seen_count, 0) >= 2 DESC, category ASC, updated_at DESC, id ASC'
        : ' ORDER BY category ASC, updated_at DESC, id ASC');
const LIST_MEMORIES = listMemoriesSql(false);
/** 维护清扫的候选：ORDER BY 窗口保持不变，
 * 但未验证过滤器在 limit 之前应用，因此验证
 * 进度总能贯穿整个项目——重复出现的事实会跳到
 * 队列前面（见 listMemoriesSql）。 */
const LIST_MEMORIES_UNVERIFIED = listMemoriesSql(true, true);
// （2026-10-13 的语料库切换移除了模块管理的权限守卫：
//  自有语料库不携带权限表，也不存在 Rust 模块——
//  写入器的 §8.4 yield/abort 转换也随之移除。）
/**
 * 将 `archive_reason` 合并进 `metadata_json`，完全像 MC 的
 * `mergeMemoryMetadata`（§11.5）：畸形对象会被新的对象替换。
 */
function mergeArchiveMetadata(raw, reason) {
    let base = {};
    if (raw !== null) {
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                base = parsed;
            }
        }
        catch {
            // 畸形对象会被丢弃，而不是继续传播。
        }
    }
    return JSON.stringify({ ...base, archive_reason: reason });
}
/**
 * 将记忆化的验证跳过合并进 `metadata_json`（`{verify_skip:{hash,at}}`），
 * 完全像 {@link mergeArchiveMetadata}：畸形对象会被新的对象
 * 替换，而不是继续传播。跳过只是记账，所以绝不能
 * 破坏它所标注的行。
 */
function mergeVerifySkipMetadata(raw, contentHash, at) {
    let base = {};
    if (raw !== null) {
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                base = parsed;
            }
        }
        catch {
            // 畸形对象会被丢弃，而不是继续传播。
        }
    }
    return JSON.stringify({ ...base, verify_skip: { hash: contentHash, at } });
}
/** `metadata_json` 中记忆化的跳过哈希（若格式正确）。 */
function parseVerifySkipHash(raw) {
    if (raw === null)
        return undefined;
    try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
            return undefined;
        const skip = parsed.verify_skip;
        if (typeof skip !== 'object' || skip === null || Array.isArray(skip))
            return undefined;
        const hash = skip.hash;
        return typeof hash === 'string' && hash.length > 0 ? hash : undefined;
    }
    catch {
        return undefined;
    }
}
/** 解析 `merged_from` 的 id JSON 数组，容忍 NULL/畸形值。 */ function parseMergedFrom(raw) {
    if (raw === null)
        return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed))
            return [];
        return parsed.filter((value) => typeof value === 'number' && Number.isInteger(value));
    }
    catch {
        return [];
    }
}
/**
 * `StatementSync` 返回原始 SQL 行（`Record<string, SQLOutputValue>`）；
 * `MEMORY_SELECT_COLUMNS` 固定了形状，而 TypeScript 无法透过
 * 该记录类型看到它，因此每次读取都经由这两个类型断言。
 */
function asMemoryRecord(row) {
    return row;
}
function asMemoryRecords(rows) {
    return rows;
}
/**
 * 以读写方式打开记忆语料库。文件缺失/模式更新时禁用
 * 写入并给出警告，而不是抛出异常：适配器绝不能因为记忆不可用而中断
 * 回合。
 */
export function openMemoryWriter(options) {
    const now = options.now ?? Date.now;
    const unavailable = (detail) => {
        options.logger.warn(`magic-context memory writer disabled: ${detail} (${options.dbPath})`);
        const refused = { ok: false, reason: 'unavailable', detail };
        const noTelemetry = {
            ok: false,
            recorded: [],
            skipped: [],
            reason: 'unavailable',
        };
        return {
            dbPath: options.dbPath,
            status: { ok: false, detail },
            promoteFacts: input => ({
                identity: input.identity,
                inserted: [],
                seenAgain: [],
                skipped: [],
                maxMemoryId: 0,
            }),
            stats: () => ({ rows: 0, mutationLog: 0, epoch: 0, verified: 0, unverified: 0 }),
            writeMemory: () => refused,
            publishDomainMemory: () => refused,
            countDomainMemories: () => 0,
            readContents: () => [],
            storeEmbedding: () => refused,
            updateMemory: () => refused,
            archiveMemory: () => refused,
            mergeMemory: () => refused,
            getMemory: () => undefined,
            listMemories: () => [],
            listExpired: () => [],
            markVerified: () => 0,
            classifyMemories: () => 0,
            recordVerifySkip: () => undefined,
            verifySkipHashes: () => new Map(),
            recordRetrieval: () => noTelemetry,
            close: () => undefined,
        };
    };
    if (!existsSync(options.dbPath))
        return unavailable('database not found');
    let db;
    try {
        db = new DatabaseSync(options.dbPath);
        // 连接顺序至关重要（契约 §10.1）：忙等待超时必须
        // 先于 WAL 设置（获取该模式本身可能需要锁），并且
        // foreign_keys 必须在第一次读/写前为 ON，否则
        // `memory_embeddings` 级联将不起作用。WAL 是数据库级别的
        // 持久设置，因此重新应用它是无害的空操作。
        db.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs ?? 5_000)}`);
        db.exec('PRAGMA foreign_keys = ON');
        db.exec('PRAGMA journal_mode = WAL');
    }
    catch (error) {
        return unavailable(`cannot open (${errText(error)})`);
    }
    try {
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
            .map(row => row.name));
        if (!tables.has('memories')) {
            db.close();
            return unavailable('memories table missing');
        }
        // 契约围栏：MC 的存储版本，读取方式与桥接层完全一致
        //（主通道 `version < 10000`）。更新的数据库会把此写入器降级
        // 为只读——适配器不得写入它不理解的存储层
        // 可能以不同方式解释的行。表不存在意味着这是旧版
        // 或裁剪过的数据库，保持当前（未设围栏的）行为。
        const corpusVersion = (() => {
            if (!tables.has('schema_migrations'))
                return undefined;
            try {
                const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE version < 10000')
                    .get();
                return row?.version ?? undefined;
            }
            catch {
                return undefined;
            }
        })();
        const corpusFenced = corpusVersion !== undefined && corpusVersion > MEMORY_SCHEMA_MAX_VERSION;
        if (corpusFenced) {
            options.logger.warn(`magic-context memory: corpus v${String(corpusVersion)} is newer than the adapter understands `
                + `(v${String(MEMORY_SCHEMA_MAX_VERSION)}); the writer is READ-ONLY and every write is refused`);
        }
        const byHash = db.prepare('SELECT id, status FROM memories WHERE project_path = ? AND category = ? AND normalized_hash = ?');
        const bumpSeen = db.prepare('UPDATE memories SET seen_count = seen_count + 1, last_seen_at = ?, updated_at = ? WHERE id = ?');
        // 复活同一文本（相同范围键）的已撤回副本。发布是
        // 人工决定，而 UNIQUE(project_path, category, normalized_hash) 留下
        // 没有其他方式履行它：2026-10-16 实测，批准候选 #1
        // 而第 #1420 行仍处于归档状态，候选被标记为已批准，却
        // 没有让任何内容上线。
        const reviveArchived = db.prepare("UPDATE memories SET status = 'active', seen_count = seen_count + 1, last_seen_at = ?, updated_at = ? WHERE id = ?");
        // T90（2026-10-16）：MAX() 保持窗口单调——刷新可以延长
        // 一行的生命，但绝不能缩短，因此两条通道绝不可能让事实竞争到
        // 比其中一条已经授予的更早过期。
        const refreshHistorianExpiry = db.prepare('UPDATE memories SET expires_at = MAX(COALESCE(expires_at, 0), ?) WHERE id = ?');
        // L150：只有新行计入滚动窗口（再次遇到
        // 不插入任何内容，因此绝不能消耗预算）。
        const countPromotedSince = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE project_path = ? AND source_type = 'historian' AND created_at > ?");
        const insert = db.prepare(INSERT_MEMORY);
        const insertDomain = db.prepare(INSERT_DOMAIN_MEMORY);
        const maxId = db.prepare('SELECT MAX(id) AS id FROM memories WHERE project_path = ?');
        // 遥测面板的“总数”是活动池，而不是所有历史行：
        // 下面的已验证/未验证已经使用相同的状态范围。在此处
        // 计入归档行会产生“总数 1 / 已验证 0 / 未验证 0”。
        const statsRows = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE project_path = ? AND status IN ('active','permanent')");
        const statsMutations = db.prepare('SELECT COUNT(*) AS c FROM memory_mutation_log WHERE project_path = ?');
        const statsEpoch = db.prepare('SELECT project_memory_epoch AS e FROM project_state WHERE project_path = ?');
        // 遥测面板的验证覆盖率：dreamer 切片自己的 KPI。
        // 准入上限输入：一个域身份的活动行。`permanent`
        // 也计入——永久行与活动行一样占用域。
        const countDomainRows = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE project_path = ? AND status IN ('active','permanent')");
        const statsVerification = db.prepare(`SELECT
         COALESCE(SUM(CASE WHEN verified_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS verified,
         COALESCE(SUM(CASE WHEN verified_at IS NULL THEN 1 ELSE 0 END), 0) AS unverified
       FROM memories WHERE project_path = ? AND status IN ('active','permanent')`);
        // 代理写入路径（契约 §11）。只准备一次；整个投影
        // 都是必需的，因此 v94 之前的数据库会在探测时禁用写入器，
        // 而不是在写入中途失败。
        const selectByHash = db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE project_path = ? AND category = ? AND normalized_hash = ?`);
        const selectById = db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id = ?`);
        const insertAgentMemory = db.prepare(INSERT_AGENT_MEMORY);
        const bumpSeenCount = db.prepare(BUMP_SEEN_COUNT);
        const bumpRetrieval = db.prepare(BUMP_RETRIEVAL_COUNT);
        const selectOwner = db.prepare(SELECT_OWNER);
        const updateMemoryContent = db.prepare(UPDATE_MEMORY_CONTENT);
        const archiveMemory = db.prepare(ARCHIVE_MEMORY);
        const archiveMemoryWithReason = db.prepare(ARCHIVE_MEMORY_WITH_REASON);
        const supersedeMemory = db.prepare(SUPERSEDE_MEMORY);
        const mergeMemoryTarget = db.prepare(MERGE_MEMORY_TARGET);
        const restoreSharing = db.prepare(RESTORE_SHARING);
        const appendMutation = db.prepare(APPEND_MUTATION);
        const listMemoriesAll = db.prepare(LIST_MEMORIES);
        const listMemoriesLimited = db.prepare(`${LIST_MEMORIES} LIMIT ?`);
        const listUnverifiedAll = db.prepare(LIST_MEMORIES_UNVERIFIED);
        const listUnverifiedLimited = db.prepare(`${LIST_MEMORIES_UNVERIFIED} LIMIT ?`);
        // 内容变化会使分类/验证产物失效（§4.5）。两个
        // 表在裁剪过的数据库中都不存在，因此有表守卫。
        const deleteEmbeddings = tables.has('memory_embeddings')
            ? db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?')
            : undefined;
        // WP11：向量回填是该表唯一的写入者。两个
        // 语句一起准备，因此“我能读这张表”和“我能
        // 写它”永远不会不一致。
        const selectEmbedding = tables.has('memory_embeddings')
            ? db.prepare('SELECT 1 AS one FROM memory_embeddings WHERE memory_id = ? AND model_id = ?')
            : undefined;
        const insertEmbeddingStatement = tables.has('memory_embeddings')
            ? db.prepare('INSERT INTO memory_embeddings(memory_id, embedding, model_id) VALUES(?, ?, ?)')
            : undefined;
        const deleteVerifications = tables.has('memory_verifications')
            ? db.prepare('DELETE FROM memory_verifications WHERE memory_id = ?')
            : undefined;
        const maxFor = (identity) => {
            const row = maxId.get(identity);
            return row?.id ?? 0;
        };
        /** 被拒绝的写入：记录日志，绝不抛出（调用方负责该回合）。 */
        const refusal = (operation, reason, detail) => {
            options.logger.info(`magic-context memory: ${operation} refused (${reason}): ${detail}`);
            return { ok: false, reason, detail };
        };
        const databaseFailure = (operation, error) => {
            const detail = errText(error);
            options.logger.warn(`magic-context memory: ${operation} failed: ${detail}`);
            return { ok: false, reason: 'database-error', detail };
        };
        /**
         * 契约围栏：比适配器理解更新的数据库保持
         * 只读。读取（`getMemory`/`listMemories`/`stats`）继续工作；每次
         * 变更——包括提升——都会以可诊断的原因被拒绝。
         */
        const fenceRefusal = (operation) => refusal(operation, 'corpus-version-unsupported', `corpus schema v${String(corpusVersion)} is newer than the adapter understands `
            + `(v${String(MEMORY_SCHEMA_MAX_VERSION)}); the memory write path is READ-ONLY. `
            + 'Update the adapter before writing.');
        /**
         * `BEGIN IMMEDIATE`（契约 §10.2）：先读后写必须提前取得写
         * 锁，而 SQLite 在升级锁时不遵守 `busy_timeout`。
         */
        const runImmediate = (body) => {
            db.exec('BEGIN IMMEDIATE');
            try {
                const value = body();
                db.exec('COMMIT');
                return value;
            }
            catch (error) {
                try {
                    db.exec('ROLLBACK');
                }
                catch {
                    /* 事务可能已经不存在了 */
                }
                throw error;
            }
        };
        const writerStatus = corpusFenced
            ? {
                ok: true,
                readOnly: true,
                detail: `corpus schema v${String(corpusVersion)} is newer than the adapter understands `
                    + `(v${String(MEMORY_SCHEMA_MAX_VERSION)}); the memory write path is READ-ONLY.`,
                ...(corpusVersion === undefined ? {} : { corpusVersion }),
            }
            : { ok: true, ...(corpusVersion === undefined ? {} : { corpusVersion }) };
        return {
            dbPath: options.dbPath,
            status: writerStatus,
            stats: identity => {
                try {
                    const coverage = statsVerification.get(identity);
                    return {
                        rows: statsRows.get(identity).c,
                        mutationLog: statsMutations.get(identity).c,
                        epoch: (statsEpoch.get(identity)?.e) ?? 0,
                        verified: Number(coverage.verified),
                        unverified: Number(coverage.unverified),
                    };
                }
                catch {
                    return { rows: 0, mutationLog: 0, epoch: 0, verified: 0, unverified: 0 };
                }
            },
            promoteFacts: (input) => {
                const outcomeBase = {
                    identity: input.identity,
                    inserted: [],
                    seenAgain: [],
                    skipped: [],
                };
                if (corpusFenced) {
                    options.logger.warn(`magic-context memory: promotion refused, schema v${String(corpusVersion)} is newer than `
                        + `the adapter understands (v${String(MEMORY_SCHEMA_MAX_VERSION)})`);
                    return { ...outcomeBase, maxMemoryId: maxFor(input.identity) };
                }
                // 先验证，因此无效事实既不会中止批处理，也
                // 不会留下半写入的行。
                const accepted = [];
                for (const fact of input.facts) {
                    const category = typeof fact.category === 'string' ? fact.category : '';
                    const content = typeof fact.content === 'string' ? fact.content : '';
                    if (!isPromotableCategory(category)) {
                        outcomeBase.skipped.push({ category, content, reason: 'category-not-promotable' });
                        continue;
                    }
                    if (content.trim().length === 0) {
                        outcomeBase.skipped.push({ category, content, reason: 'empty-content' });
                        continue;
                    }
                    accepted.push({ category, content, hash: normalizedMemoryHash(content) });
                }
                if (accepted.length === 0)
                    return { ...outcomeBase, maxMemoryId: maxFor(input.identity) };
                const timestamp = now();
                // L150——见 HISTORIAN_DAILY_CAP。每次调用计数一次，然后消耗：
                // 事务内没有任何东西可以增加计数。
                const promotedLast24h = Number(countPromotedSince.get(input.identity, timestamp - HISTORIAN_DAILY_CAP_WINDOW_MS).c);
                let budget = Math.max(0, HISTORIAN_DAILY_CAP - promotedLast24h);
                db.exec('BEGIN IMMEDIATE');
                try {
                    for (const fact of accepted) {
                        const existing = byHash.get(input.identity, fact.category, fact.hash);
                        if (existing !== undefined) {
                            bumpSeen.run(timestamp, timestamp, existing.id);
                            // T90：再次观察到意味着存活。如果没有这次刷新，
                            // historian 不断重新推导的事实仍会在其第一个
                            // 窗口到期，而这恰恰是我们绝不能丢失的行。
                            refreshHistorianExpiry.run(resolveHistorianExpiresAt(fact.category, timestamp), existing.id);
                            outcomeBase.seenAgain.push({ id: existing.id, category: fact.category });
                            continue;
                        }
                        if (budget <= 0) {
                            // 软性的、每次处理独立且可见：事实留在 compartment
                            // 中，下一次处理会重新提出它（去重让它无需成本）。
                            outcomeBase.skipped.push({ category: fact.category, content: fact.content, reason: 'daily-cap' });
                            continue;
                        }
                        budget -= 1;
                        const expiresAt = resolveHistorianExpiresAt(fact.category, timestamp);
                        const result = insert.run(input.identity, fact.category, fact.content, fact.hash, input.sessionId ?? null, timestamp, timestamp, timestamp, timestamp, expiresAt ?? null);
                        outcomeBase.inserted.push({
                            id: Number(result.lastInsertRowid),
                            category: fact.category,
                            content: fact.content,
                        });
                    }
                    db.exec('COMMIT');
                }
                catch (error) {
                    try {
                        db.exec('ROLLBACK');
                    }
                    catch {
                        /* 事务可能已经不存在了 */
                    }
                    throw error;
                }
                return { ...outcomeBase, maxMemoryId: maxFor(input.identity) };
            },
            writeMemory: (input) => {
                if (typeof input.identity !== 'string' || input.identity.length === 0) {
                    return refusal('write', 'invalid-argument', 'a resolved project identity is required');
                }
                if (!isWritableMemoryCategory(input.category)) {
                    return refusal('write', 'invalid-category', `Unknown memory category '${String(input.category)}'. The agent write path accepts only: ${V2_MEMORY_CATEGORIES.join(', ')}.`);
                }
                if (typeof input.content !== 'string' || input.content.trim().length === 0) {
                    return refusal('write', 'empty-content', "Error: 'content' is required when action is 'write'.");
                }
                const sourceType = input.sourceType ?? 'agent';
                if (sourceType === 'user') {
                    return refusal('write', 'source-type-reserved', 'sourceType "user" is reserved for future dashboard manual entry and cannot be written by agent paths');
                }
                if (corpusFenced)
                    return fenceRefusal('write');
                const category = input.category;
                const hash = normalizedMemoryHash(input.content);
                const timestamp = now();
                try {
                    return runImmediate(() => {
                        const existing = asMemoryRecord(selectByHash.get(input.identity, category, hash));
                        if (existing !== undefined) {
                            bumpSeenCount.run(timestamp, timestamp, existing.id);
                            const after = asMemoryRecord(selectById.get(existing.id));
                            return { ok: true, id: existing.id, created: false, seenCount: after?.seenCount ?? 1 };
                        }
                        const expiresAt = input.expiresAt ?? resolveExpiresAt(category, timestamp) ?? null;
                        // 限制到 MC 的 1..100 区间（storage-memory.ts:1132-1135），使
                        // 越界的工具参数不会向任一侧倾斜排名。
                        const importance = Math.min(100, Math.max(1, input.importance ?? 50));
                        const result = insertAgentMemory.run(input.identity, category, input.content, hash, importance, input.sessionId ?? null, sourceType, timestamp, timestamp, timestamp, timestamp, expiresAt, input.metadataJson ?? null);
                        return { ok: true, id: Number(result.lastInsertRowid), created: true, seenCount: 1 };
                    });
                }
                catch (error) {
                    return databaseFailure('write', error);
                }
            },
            publishDomainMemory: (input) => {
                const content = input.content.trim();
                if (content.length === 0) {
                    return refusal('publish-domain', 'invalid-argument', 'Error: a domain memory needs content.');
                }
                if (!isWritableMemoryCategory(input.category)) {
                    return refusal('publish-domain', 'invalid-argument', `Error: '${input.category}' is not a writable memory category.`);
                }
                if (input.identity.trim().length === 0) {
                    return refusal('publish-domain', 'invalid-argument', 'Error: a domain memory needs an identity.');
                }
                if (corpusFenced)
                    return fenceRefusal('publish-domain');
                const hash = normalizedMemoryHash(content);
                try {
                    const outcome = runImmediate(() => {
                        // 契约的 UNIQUE(project_path, category, normalized_hash)
                        // 使重新发布幂等：该行已经可见，因此
                        // 唯一诚实的变化是重复计数。当它不
                        // 可见（此后被撤回）时，相同键意味着这次发布
                        // 是那段完全相同的文本回来了——恢复墓碑，而不是
                        // 为没人能读到的一行报告成功。
                        const existing = byHash.get(input.identity, input.category, hash);
                        if (existing !== undefined) {
                            const timestamp = now();
                            if (existing.status !== 'active' && existing.status !== 'permanent') {
                                reviveArchived.run(timestamp, timestamp, existing.id);
                                return { ok: true, id: existing.id, created: false, revived: true };
                            }
                            bumpSeen.run(timestamp, timestamp, existing.id);
                            return { ok: true, id: existing.id, created: false };
                        }
                        const timestamp = now();
                        const result = insertDomain.run(input.identity, input.category, content, hash, Math.max(1, Math.min(100, Math.round(input.importance ?? 50))), `domain:${input.identity}`, timestamp, timestamp, timestamp, timestamp);
                        return { ok: true, id: Number(result.lastInsertRowid), created: true };
                    });
                    return outcome;
                }
                catch (error) {
                    return databaseFailure('publish-domain', error);
                }
            },
            countDomainMemories: (identity) => {
                try {
                    return Number(countDomainRows.get(identity).c);
                }
                catch {
                    // 绝不设成发布者无法评估的门槛：无法读取的计数
                    // 会按空域报告，下面写入若无法继续会自行
                    // 失败。
                    return 0;
                }
            },
            readContents: (ids) => {
                const out = [];
                for (const id of ids) {
                    try {
                        const row = selectById.get(id);
                        if (row !== undefined)
                            out.push({ id: Number(row.id), content: String(row.content) });
                    }
                    catch {
                        // 无法读取的行根本不算回填候选。
                    }
                }
                return out;
            },
            storeEmbedding: (input) => {
                if (input.modelId.trim() === '') {
                    return refusal('store-embedding', 'invalid-argument', 'Error: an embedding needs a model id.');
                }
                if (input.vector.length === 0) {
                    return refusal('store-embedding', 'invalid-argument', 'Error: an embedding needs at least one dimension.');
                }
                if (corpusFenced)
                    return fenceRefusal('store-embedding');
                if (selectEmbedding === undefined || insertEmbeddingStatement === undefined) {
                    return refusal('store-embedding', 'unsupported', 'Error: this contract has no memory_embeddings table, so the vector lane cannot be filled.');
                }
                try {
                    return runImmediate(() => {
                        // 契约将这张表的键定为 `(memory_id, model_id)`；先检查
                        // 使结果确定，并给出诚实的
                        // `created`，而该键让并发的第二个写入者无害。
                        if (selectEmbedding.get(input.memoryId, input.modelId) !== undefined) {
                            return { ok: true, id: input.memoryId, created: false };
                        }
                        insertEmbeddingStatement.run(input.memoryId, Buffer.from(input.vector.buffer, input.vector.byteOffset, input.vector.byteLength), input.modelId);
                        return { ok: true, id: input.memoryId, created: true };
                    });
                }
                catch (error) {
                    return databaseFailure('store-embedding', error);
                }
            },
            updateMemory: (input) => {
                if (!Number.isInteger(input.id) || input.id <= 0) {
                    return refusal('update', 'invalid-argument', "Error: 'ids' must contain exactly one integer memory ID when action is 'update'.");
                }
                if (typeof input.content !== 'string' || input.content.trim().length === 0) {
                    return refusal('update', 'empty-content', "Error: 'content' is required when action is 'update'.");
                }
                if (input.category !== undefined && !isWritableMemoryCategory(input.category)) {
                    return refusal('update', 'invalid-category', `Unknown memory category '${String(input.category)}'.`);
                }
                if (corpusFenced)
                    return fenceRefusal('update');
                const hash = normalizedMemoryHash(input.content);
                try {
                    return runImmediate(() => {
                        const row = asMemoryRecord(selectById.get(input.id));
                        if (row === undefined) {
                            return refusal('update', 'not-found', `Error: Memory with ID ${input.id} was not found.`);
                        }
                        if (row.projectPath !== input.identity) {
                            // 不泄露存在性：他人的行会读作不存在（§8.3）。
                            return refusal('update', 'not-owned', `Error: Memory with ID ${input.id} was not found.`);
                        }
                        if (row.status === 'archived' || row.supersededByMemoryId !== null) {
                            return refusal('update', 'archived-or-superseded', `Error: Memory with ID ${input.id} is archived or superseded; restore it before updating.`);
                        }
                        const category = input.category ?? row.category;
                        // 事务内去重，排除该行自身（§11.3）。
                        const duplicate = asMemoryRecord(selectByHash.get(input.identity, category, hash));
                        if (duplicate !== undefined && duplicate.id !== row.id) {
                            return refusal('update', 'duplicate', `Error: Memory content already exists as ID ${duplicate.id}; merge or archive duplicates instead.`);
                        }
                        const timestamp = now();
                        updateMemoryContent.run(input.content, category, hash, timestamp, input.importance ?? null, row.id);
                        // §4.3 清空了 `shareable`；把这次编辑未决定
                        // 更改的内容放回去，判断基于事务内读取到的行。
                        const restore = sharingToRestore(row);
                        if (restore !== undefined)
                            restoreSharing.run(restore, row.id);
                        deleteEmbeddings?.run(row.id);
                        deleteVerifications?.run(row.id);
                        appendMutation.run(input.identity, 'update', row.id, null, category, input.content, timestamp);
                        return { ok: true, id: row.id };
                    });
                }
                catch (error) {
                    return databaseFailure('update', error);
                }
            },
            archiveMemory: (input) => {
                if (!Number.isInteger(input.id) || input.id <= 0) {
                    return refusal('archive', 'invalid-argument', "Error: 'ids' must contain at least one integer memory ID when action is 'archive'.");
                }
                if (input.supersededBy !== undefined && (!Number.isInteger(input.supersededBy) || input.supersededBy <= 0)) {
                    return refusal('archive', 'invalid-argument', "Error: 'supersededBy' must be an integer memory ID.");
                }
                if (corpusFenced)
                    return fenceRefusal('archive');
                const reason = typeof input.reason === 'string' && input.reason.trim().length > 0
                    ? input.reason.trim()
                    : undefined;
                try {
                    return runImmediate(() => {
                        const row = asMemoryRecord(selectById.get(input.id));
                        if (row === undefined) {
                            return refusal('archive', 'not-found', `Error: Memory with ID ${input.id} was not found.`);
                        }
                        if (row.projectPath !== input.identity) {
                            return refusal('archive', 'not-owned', `Error: Memory with ID ${input.id} was not found.`);
                        }
                        if (row.status === 'archived' || row.supersededByMemoryId !== null) {
                            return refusal('archive', 'archived-or-superseded', `Error: Memory with ID ${input.id} is archived or superseded; restore it before archiving.`);
                        }
                        const timestamp = now();
                        const metadata = reason === undefined ? null : mergeArchiveMetadata(row.metadataJson, reason);
                        if (input.supersededBy !== undefined) {
                            supersedeMemory.run(input.supersededBy, metadata, timestamp, row.id);
                        }
                        else if (metadata !== null) {
                            archiveMemoryWithReason.run(metadata, timestamp, row.id);
                        }
                        else {
                            archiveMemory.run(timestamp, row.id);
                        }
                        appendMutation.run(input.identity, input.supersededBy === undefined ? 'archive' : 'superseded', row.id, input.supersededBy ?? null, null, null, timestamp);
                        return { ok: true, id: row.id };
                    });
                }
                catch (error) {
                    return databaseFailure('archive', error);
                }
            },
            mergeMemory: (input) => {
                if (!Number.isInteger(input.targetId) || input.targetId <= 0) {
                    return refusal('merge', 'invalid-argument', "Error: 'ids' must include at least two integer memory IDs when action is 'merge'.");
                }
                if (input.sourceIds.length === 0
                    || input.sourceIds.some(id => !Number.isInteger(id) || id <= 0)) {
                    return refusal('merge', 'invalid-argument', "Error: 'ids' must include at least two integer memory IDs when action is 'merge'.");
                }
                const sourceIds = [...new Set(input.sourceIds)].filter(id => id !== input.targetId);
                if (sourceIds.length === 0) {
                    return refusal('merge', 'invalid-argument', "Error: 'ids' must include at least two distinct memory IDs when action is 'merge'.");
                }
                if (typeof input.content !== 'string' || input.content.trim().length === 0) {
                    return refusal('merge', 'empty-content', "Error: 'content' is required when action is 'merge'.");
                }
                if (input.category !== undefined && !isWritableMemoryCategory(input.category)) {
                    return refusal('merge', 'invalid-category', `Unknown memory category '${String(input.category)}'.`);
                }
                if (corpusFenced)
                    return fenceRefusal('merge');
                const hash = normalizedMemoryHash(input.content);
                try {
                    return runImmediate(() => {
                        const target = asMemoryRecord(selectById.get(input.targetId));
                        if (target === undefined) {
                            return refusal('merge', 'not-found', `Error: Memory with ID ${input.targetId} was not found.`);
                        }
                        const sources = [];
                        for (const id of sourceIds) {
                            const row = asMemoryRecord(selectById.get(id));
                            if (row === undefined) {
                                return refusal('merge', 'not-found', `Error: Memory with ID ${id} was not found.`);
                            }
                            sources.push(row);
                        }
                        // 每个受影响的行都必须 OWNED 且主可变（§8.1、§8.2）。
                        const foreign = [target, ...sources].find(row => row.projectPath !== input.identity);
                        if (foreign !== undefined) {
                            return refusal('merge', 'not-owned', `Error: Memory with ID ${foreign.id} was not found.`);
                        }
                        const stale = [target, ...sources].find(row => row.status === 'archived' || row.supersededByMemoryId !== null);
                        if (stale !== undefined) {
                            return refusal('merge', 'archived-or-superseded', `Error: Memory with ID ${stale.id} is archived or superseded; restore it before merging.`);
                        }
                        // 跨类别合并在结构上被拒绝（§3.3）。
                        const categories = [...new Set([target, ...sources].map(row => row.category))];
                        if (categories.length > 1) {
                            return refusal('merge', 'category-mismatch', `Error: Cannot merge memories from different categories (${categories.join(', ')}). If they are genuine duplicates, one is miscategorized — archive the redundant one instead of merging across categories.`);
                        }
                        const category = input.category ?? target.category;
                        if (category !== target.category) {
                            return refusal('merge', 'category-mismatch', `Error: Cannot merge memories from different categories (${target.category}, ${category}). If they are genuine duplicates, one is miscategorized — archive the redundant one instead of merging across categories.`);
                        }
                        const duplicate = asMemoryRecord(selectByHash.get(input.identity, category, hash));
                        if (duplicate !== undefined && ![target, ...sources].some(row => row.id === duplicate.id)) {
                            return refusal('merge', 'duplicate', `Error: Memory content already exists as ID ${duplicate.id}; merge or archive duplicates instead.`);
                        }
                        const timestamp = now();
                        // 聚合规则（§11.4）：非负计数器求和，
                        // permanent 标志做 OR，并且 id 集合与每个来源的
                        // 自身 `merged_from` 链取并集。
                        const counters = [target, ...sources];
                        const seenCount = counters.reduce((sum, row) => sum + Math.max(row.seenCount ?? 0, 0), 0);
                        const retrievalCount = counters.reduce((sum, row) => sum + Math.max(row.retrievalCount ?? 0, 0), 0);
                        const status = counters.some(row => row.status === 'permanent') ? 'permanent' : 'active';
                        const mergedFrom = [...new Set([
                                ...counters.map(row => row.id),
                                ...sources.flatMap(row => parseMergedFrom(row.mergedFrom)),
                            ])].sort((left, right) => left - right);
                        mergeMemoryTarget.run(input.content, hash, seenCount, retrievalCount, JSON.stringify(mergedFrom), status, timestamp, target.id);
                        // 与 `update` 相同的 §4.3 恢复：合并目标保留
                        // 它原有的共享状态，私有目标绝不会因合并而被提升。
                        const restoreTarget = sharingToRestore(target);
                        if (restoreTarget !== undefined)
                            restoreSharing.run(restoreTarget, target.id);
                        for (const source of sources) {
                            supersedeMemory.run(target.id, null, timestamp, source.id);
                            appendMutation.run(input.identity, 'superseded', source.id, target.id, null, null, timestamp);
                        }
                        if (input.content !== target.content || category !== target.category) {
                            appendMutation.run(input.identity, 'update', target.id, null, category, input.content, timestamp);
                        }
                        return { ok: true, id: target.id, superseded: sources.map(row => row.id), mergedFrom };
                    });
                }
                catch (error) {
                    return databaseFailure('merge', error);
                }
            },
            getMemory: (identity, id) => {
                if (!Number.isInteger(id) || id <= 0)
                    return undefined;
                try {
                    const row = asMemoryRecord(selectById.get(id));
                    if (row === undefined || row.projectPath !== identity)
                        return undefined;
                    return row;
                }
                catch {
                    return undefined;
                }
            },
            listMemories: (identity, listOptions) => {
                try {
                    const cutoff = listOptions?.now ?? now();
                    const limit = listOptions?.limit;
                    const all = listOptions?.unverifiedOnly === true ? listUnverifiedAll : listMemoriesAll;
                    const limited = listOptions?.unverifiedOnly === true ? listUnverifiedLimited : listMemoriesLimited;
                    if (limit !== undefined) {
                        if (!Number.isInteger(limit) || limit <= 0)
                            return [];
                        return asMemoryRecords(limited.all(identity, cutoff, limit));
                    }
                    return asMemoryRecords(all.all(identity, cutoff));
                }
                catch {
                    return [];
                }
            },
            /**
             * 显式检索遥测（§9.1）。绝不抛出异常，绝不让
             * 调用方失败：遥测不是正确性，因此被围栏或模块管理的
             * 数据库会报告 `{ok:false, reason}` 而不是抛出，且
             * 调用方不拥有的行会被跳过而不是计数。
             */
            recordRetrieval: (input) => {
                // `skipped` 始终由“请求减去已记录”推导，因此它保留
                // 调用方的顺序，且不可能与 `recorded` 不一致。
                const requested = [...new Set(input.ids)];
                const countable = requested.filter(id => Number.isInteger(id) && id > 0);
                const recorded = [];
                if (typeof input.identity !== 'string' || input.identity.length === 0) {
                    return { ok: false, recorded, skipped: requested, reason: 'invalid-argument' };
                }
                if (countable.length === 0)
                    return { ok: true, recorded, skipped: requested };
                if (corpusFenced) {
                    options.logger.warn(`magic-context memory: retrieval telemetry refused, schema v${String(corpusVersion)} is newer `
                        + `than the adapter understands (v${String(MEMORY_SCHEMA_MAX_VERSION)})`);
                    return { ok: false, recorded, skipped: requested, reason: 'corpus-version-unsupported' };
                }
                const skipped = () => requested.filter(id => !recorded.includes(id));
                try {
                    const outcome = runImmediate(() => {
                        const timestamp = now();
                        for (const id of countable) {
                            const owner = selectOwner.get(id);
                            if (owner === undefined || owner.projectPath !== input.identity)
                                continue;
                            bumpRetrieval.run(timestamp, id);
                            recorded.push(id);
                        }
                        return { ok: true };
                    });
                    if (!outcome.ok)
                        return { ok: false, recorded, skipped: skipped(), reason: outcome.reason };
                    return { ok: true, recorded, skipped: skipped() };
                }
                catch (error) {
                    const detail = errText(error);
                    options.logger.warn(`magic-context memory: retrieval telemetry failed: ${detail}`);
                    return { ok: false, recorded, skipped: skipped(), reason: 'database-error' };
                }
            },
            listExpired: (identity, nowAt, limit = 200) => {
                try {
                    if (corpusFenced)
                        return [];
                    const rows = db.prepare(`SELECT id FROM memories`
                        + ` WHERE project_path = ? AND status IN ('active','permanent')`
                        + ` AND expires_at IS NOT NULL AND expires_at <= ?`
                        + ` ORDER BY id ASC LIMIT ?`).all(identity, nowAt, Math.max(1, Math.min(500, limit)));
                    return rows.map(row => row.id);
                }
                catch (error) {
                    options.logger.warn(`magic-context memory: listExpired failed: ${errText(error)}`);
                    return [];
                }
            },
            markVerified: (identity, ids, verifiedAt) => {
                if (ids.length === 0)
                    return 0;
                try {
                    if (corpusFenced)
                        return 0;
                    const stamp = runImmediate(() => {
                        // MC 将 verification_status 和 verified_at 成对写入
                        //（storage-memory.ts:464）——只写 verified_at 会让这些行
                        // 仍被 MC 读作未验证（审计 R1）。
                        const statement = db.prepare(`UPDATE memories SET verification_status = 'verified', verified_at = ?`
                            + ` WHERE project_path = ? AND id = ? AND status IN ('active','permanent')`);
                        let changed = 0;
                        for (const id of ids) {
                            // node:sqlite 将 `changes` 报告为 `number | bigint`。
                            changed += Number(statement.run(verifiedAt, identity, id).changes);
                        }
                        return { ok: true, changed };
                    });
                    return stamp.ok ? stamp.changed : 0;
                }
                catch (error) {
                    options.logger.warn(`magic-context memory: markVerified failed: ${errText(error)}`);
                    return 0;
                }
            },
            classifyMemories: (identity, entries, classifiedAt) => {
                if (entries.length === 0)
                    return 0;
                try {
                    if (corpusFenced)
                        return 0;
                    const scored = runImmediate(() => {
                        const statement = db.prepare(CLASSIFY_MEMORY);
                        let changed = 0;
                        for (const entry of entries) {
                            if (!Number.isInteger(entry.id) || entry.id <= 0)
                                continue;
                            // 与 writeMemory 相同的 1..100 限幅（storage-memory.ts:1132-1135），
                            // 因此越界的判定不会向任一侧倾斜 m[0] 排名。
                            const importance = Math.min(100, Math.max(1, Math.round(entry.importance)));
                            changed += Number(statement.run(importance, classifiedAt, identity, entry.id).changes);
                        }
                        return { ok: true, changed };
                    });
                    return scored.ok ? scored.changed : 0;
                }
                catch (error) {
                    options.logger.warn(`magic-context memory: classifyMemories failed: ${errText(error)}`);
                    return 0;
                }
            },
            recordVerifySkip: ({ identity, id, contentHash, at }) => {
                try {
                    if (corpusFenced)
                        return;
                    if (!Number.isInteger(id) || id <= 0 || contentHash.length === 0)
                        return;
                    runImmediate(() => {
                        const row = db.prepare('SELECT metadata_json FROM memories WHERE project_path = ? AND id = ?').get(identity, id);
                        // 他人的/消失的行：没有可标注内容，也没有值得记录的错误。
                        if (row === undefined)
                            return { ok: true };
                        db.prepare('UPDATE memories SET metadata_json = ? WHERE project_path = ? AND id = ?')
                            .run(mergeVerifySkipMetadata(row.metadata_json ?? null, contentHash, at), identity, id);
                        return { ok: true };
                    });
                }
                catch (error) {
                    options.logger.warn(`magic-context memory: recordVerifySkip failed: ${errText(error)}`);
                }
            },
            verifySkipHashes: (identity, ids) => {
                const remembered = new Map();
                if (ids.length === 0)
                    return remembered;
                try {
                    const placeholders = ids.map(() => '?').join(',');
                    const rows = db.prepare(`SELECT id, metadata_json FROM memories WHERE project_path = ? AND id IN (${placeholders})`).all(identity, ...ids);
                    for (const row of rows) {
                        const hash = parseVerifySkipHash(row.metadata_json ?? null);
                        if (hash !== undefined)
                            remembered.set(Number(row.id), hash);
                    }
                }
                catch (error) {
                    // 失败放行：不可读的标注绝不能阻止清扫。
                    options.logger.warn(`magic-context memory: verifySkipHashes failed: ${errText(error)}`);
                }
                return remembered;
            },
            close: () => db.close(),
        };
    }
    catch (error) {
        try {
            db.close();
        }
        catch {
            /* 尽力而为 */
        }
        return unavailable(`probe failed (${errText(error)})`);
    }
}
