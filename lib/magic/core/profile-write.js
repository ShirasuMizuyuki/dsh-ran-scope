/**
 * WP5 —— `user` 域的集合半边：历史学家观察 →
 * local-context-cost 的 `user_memory_candidates`。
 *
 * 为何与 `memory-write.ts` 分开写入：候选不是记忆。
 * 它们是暂存池，后续审查遍会提升进 `user_memories`，
 * MC 把它们保存在自己的表、自己的生命周期中。共用
 * 记忆写入器的连接会耦合两个不同的围栏（此者需要
 * 候选表，记忆写入器需要 `memories`），因此它有自己的
 * open/probe/fence 序列——同样三步，自己的表。
 *
 * 刻意性质，各有原因：
 *
 *  - **fail-open。** 写不进去的候选只是错失机会，
 *    绝不会让本回合失败：调用方记日志后继续。
 *    执行此步时隔间已是持久的。
 *  - **较新契约下 fail-CLOSED。** 若 `context.db` 领先于
 *    此适配器理解的版本，候选表的列布局未知，
 *    因此写入器拒绝写入猜测的行。与 `memory-write.ts` 相同的围栏。
 *  - **表是可选的。** 旧契约（以及每个不关心 profile 通道的
 *    合成夹具）缺少它；这不是错误，而是一个尚未存在的通道。
 *  - **跨遍不去重，单遍内去重。** MC 对提升的 profile 事实的要求
 *    是跨会话复现，因此同一观察在后续隔间到达是证据，不是噪声。
 *    在单批内重复只是模型把同一件事说了两遍。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { MEMORY_SCHEMA_MAX_VERSION } from "./memory-bridge.js";
import { errText } from "./types.js";
/** 更长的内容会被截断：失控的观察绝不能变成一行。 */
export const MAX_OBSERVATION_CHARS = 600;
/**
 * 修剪、去掉空项和重复项，并限制长度。纯函数，使规则
 * 无需数据库即可测试；截断按设计静默（长观察仍是有用候选，
 * 只是有界），被丢弃的数量报告给调用方以便记日志。
 */
export function normalizeObservations(observations) {
    const kept = [];
    const seen = new Set();
    let skipped = 0;
    for (const raw of observations) {
        if (typeof raw !== 'string') {
            skipped += 1;
            continue;
        }
        const trimmed = raw.trim();
        if (trimmed === '' || seen.has(trimmed)) {
            skipped += 1;
            continue;
        }
        seen.add(trimmed);
        kept.push(trimmed.length > MAX_OBSERVATION_CHARS ? trimmed.slice(0, MAX_OBSERVATION_CHARS) : trimmed);
    }
    return { kept, skipped };
}
const INSERT_CANDIDATE = `
  INSERT INTO user_memory_candidates(
    content, session_id, source_compartment_start, source_compartment_end, created_at
  ) VALUES(?, ?, ?, ?, ?)
`;
const SELECT_CANDIDATES = `
  SELECT id, content, session_id AS sessionId,
         source_compartment_start AS compartmentStart,
         source_compartment_end AS compartmentEnd,
         created_at AS createdAt
    FROM user_memory_candidates
   ORDER BY created_at ASC, id ASC
   LIMIT ?
`;
/**
 * 提升（WP7）。`status` 被显式写入，而非留给列默认值：
 * 渲染通道读取 `status = 'active'`，以任何其他值到达的 profile 行
 * 会看似已写入却不可见。
 */
const INSERT_PROFILE = `
  INSERT INTO user_memories(
    content, status, promoted_at, source_candidate_ids, created_at, updated_at,
    source_candidate_provenance
  ) VALUES(?, 'active', ?, ?, ?, ?, ?)
`;
const SELECT_PROFILES = `
  SELECT id, content, promoted_at AS promotedAt,
         source_candidate_ids AS sourceCandidateIds
    FROM user_memories
   WHERE status = 'active'
   ORDER BY promoted_at ASC, id ASC
`;
export function openProfileWriter(options) {
    const now = options.now ?? Date.now;
    const unavailable = (detail) => {
        options.logger.warn(`magic-context profile writer disabled: ${detail} (${options.dbPath})`);
        return {
            dbPath: options.dbPath,
            status: { ok: false, detail },
            recordCandidates: () => ({ inserted: 0, skipped: 0 }),
            listCandidates: () => [],
            countCandidates: () => 0,
            expireCandidates: () => 0,
            deleteCandidates: () => 0,
            listActiveProfiles: () => [],
            retireProfile: () => false,
            promoteProfile: () => undefined,
            close: () => undefined,
        };
    };
    if (!existsSync(options.dbPath))
        return unavailable('database not found');
    let db;
    try {
        db = new DatabaseSync(options.dbPath);
        // 与记忆写入器相同顺序（契约 §10.1）：busy 超时必须
        // 在 WAL 之前，因为获取模式本身可能需要锁。
        db.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs ?? 5_000)}`);
        db.exec('PRAGMA journal_mode = WAL');
    }
    catch (error) {
        return unavailable(`cannot open (${errText(error)})`);
    }
    try {
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
            .map(row => row.name));
        if (!tables.has('user_memory_candidates')) {
            db.close();
            return unavailable('user_memory_candidates table missing');
        }
        const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE version < 10000').get();
        const version = row?.version ?? null;
        if (version !== null && version > MEMORY_SCHEMA_MAX_VERSION) {
            db.close();
            return unavailable(`corpus version ${String(version)} is newer than this adapter understands (${String(MEMORY_SCHEMA_MAX_VERSION)})`);
        }
    }
    catch (error) {
        db.close();
        return unavailable(`contract probe failed (${errText(error)})`);
    }
    const insert = db.prepare(INSERT_CANDIDATE);
    const selectCandidates = db.prepare(SELECT_CANDIDATES);
    const countCandidates = db.prepare('SELECT COUNT(*) AS c FROM user_memory_candidates');
    const deleteCandidate = db.prepare('DELETE FROM user_memory_candidates WHERE id = ?');
    const expireCandidates = db.prepare('DELETE FROM user_memory_candidates WHERE created_at < ?');
    const insertProfile = db.prepare(INSERT_PROFILE);
    const selectProfiles = db.prepare(SELECT_PROFILES);
    const retireProfileStatement = db.prepare("UPDATE user_memories SET status = 'dismissed', updated_at = ? WHERE id = ? AND status = 'active'");
    /** 在 BEGIN IMMEDIATE 内运行 `fn`，任何抛出都会回滚。 */
    const inTransaction = (fn) => {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec('COMMIT');
            return result;
        }
        catch (error) {
            try {
                db.exec('ROLLBACK');
            }
            catch {
                /* 事务可能已经消失 */
            }
            throw error;
        }
    };
    return {
        dbPath: options.dbPath,
        status: { ok: true },
        recordCandidates: (input) => {
            const { kept, skipped } = normalizeObservations(input.observations);
            if (kept.length === 0)
                return { inserted: 0, skipped };
            const timestamp = now();
            const start = input.compartmentStart ?? null;
            const end = input.compartmentEnd ?? null;
            try {
                inTransaction(() => {
                    for (const content of kept) {
                        insert.run(content, input.sessionId, start, end, timestamp);
                    }
                });
                return { inserted: kept.length, skipped };
            }
            catch (error) {
                options.logger.warn(`magic-context profile candidate write failed: ${errText(error)}`);
                return { inserted: 0, skipped };
            }
        },
        listCandidates: (limit) => {
            if (!Number.isFinite(limit) || limit <= 0)
                return [];
            try {
                return selectCandidates.all(limit);
            }
            catch (error) {
                options.logger.warn(`magic-context profile candidate read failed: ${errText(error)}`);
                return [];
            }
        },
        countCandidates: () => {
            try {
                return countCandidates.get()?.c ?? 0;
            }
            catch {
                return 0;
            }
        },
        expireCandidates: (cutoffMs) => {
            try {
                return Number(expireCandidates.run(cutoffMs).changes);
            }
            catch (error) {
                options.logger.warn(`magic-context profile candidate expiry failed: ${errText(error)}`);
                return 0;
            }
        },
        deleteCandidates: (ids) => {
            if (ids.length === 0)
                return 0;
            try {
                return inTransaction(() => {
                    let removed = 0;
                    for (const id of ids)
                        removed += Number(deleteCandidate.run(id).changes);
                    return removed;
                });
            }
            catch (error) {
                options.logger.warn(`magic-context profile candidate consumption failed: ${errText(error)}`);
                return 0;
            }
        },
        listActiveProfiles: () => {
            try {
                return selectProfiles.all().map((row) => {
                    let ids = [];
                    try {
                        const parsed = JSON.parse(row.sourceCandidateIds ?? '[]');
                        if (Array.isArray(parsed))
                            ids = parsed.filter((id) => typeof id === 'number');
                    }
                    catch {
                        // 畸形的来源列表不值得让一次读取失败。
                    }
                    return { id: row.id, content: row.content, promotedAt: row.promotedAt, sourceCandidateIds: ids };
                });
            }
            catch (error) {
                options.logger.warn(`magic-context profile read failed: ${errText(error)}`);
                return [];
            }
        },
        retireProfile: (id, nowMs) => {
            try {
                return Number(retireProfileStatement.run(nowMs, id).changes) === 1;
            }
            catch (error) {
                options.logger.warn(`magic-context profile retirement failed: ${errText(error)}`);
                return false;
            }
        },
        promoteProfile: (input) => {
            const content = input.content.trim();
            if (content === '')
                return undefined;
            const timestamp = now();
            try {
                return inTransaction(() => {
                    const result = insertProfile.run(content, input.promotedAt, JSON.stringify([...input.candidateIds]), timestamp, timestamp, input.provenance ?? null);
                    return Number(result.lastInsertRowid);
                });
            }
            catch (error) {
                options.logger.warn(`magic-context profile promotion failed: ${errText(error)}`);
                return undefined;
            }
        },
        close: () => {
            db.close();
        },
    };
}
