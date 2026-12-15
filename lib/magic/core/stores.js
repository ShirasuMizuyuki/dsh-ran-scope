/**
 * 适配器自有的 SQLite 存储，基于 `node:sqlite`（无原生插件：
 * DSH 桌面宿主是 Electron RunAsNode 进程，按 ABI 编译的
 * 模块无法便携；node:sqlite 在 Node >= 22.19 中内置）。
 *
 * Schema 纪律与 local-context-cost 的存储层一致：一道版本栅栏，
 * 当数据库比本构建所知版本更新时安全关闭失败，以及
 * 仅向前迁移链。（Phase 1+ 将这些行搬入
 * 共享 context.db 的计划已于 2026-10-13 被取代：语料库成为
 * 插件自有的 memories.db，而此存储仍留在适配器的运行时侧。）
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { parseShareCategories, serializeShareCategories } from "./domains.js";
export const SCHEMA_VERSION = 11;
export function defaultDataDir() {
    return join(homedir(), '.local', 'share', 'cortexkit', 'magic-context-dsh-poc');
}
const MIGRATIONS = [
    {
        version: 1,
        up: (db) => {
            db.exec(`
        CREATE TABLE meta(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE tags(
          session_id TEXT NOT NULL,
          target_kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          tag_number INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(session_id, target_kind, target_id)
        );
        CREATE TABLE tag_counters(
          session_id TEXT PRIMARY KEY,
          next_tag INTEGER NOT NULL
        );
        CREATE TABLE usage_records(
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          turn INTEGER NOT NULL,
          step INTEGER NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY(session_id, seq)
        );
      `);
        },
    },
    {
        // v2：面向智能体的丢弃队列（ctx_reduce 标记，由执行带
        // 落地）—— local-context-cost 的 pending_ops 词汇在 DSH 适配器中的实现。
        version: 2,
        up: (db) => {
            db.exec(`
        CREATE TABLE pending_drops(
          session_id TEXT NOT NULL,
          tag_number INTEGER NOT NULL,
          queued_at INTEGER NOT NULL,
          landed_event_seq INTEGER,
          PRIMARY KEY(session_id, tag_number)
        );
      `);
        },
    },
    {
        // v3：史官的压缩段以及 m[0]/m[1] 基线的身份标识。
        // 压缩段是对被覆盖表层区间的持久摘要；它在下一个执行带
        // 作为 `[compacted §C<n>§]` 占位符落地，其
        // 文本通过组合后的基线节点注入。
        version: 3,
        up: (db) => {
            db.exec(`
        CREATE TABLE compartments(
          session_id TEXT NOT NULL,
          compartment_id INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          covered_start_seq INTEGER NOT NULL,
          covered_end_seq INTEGER NOT NULL,
          covered_seqs TEXT NOT NULL,
          covered_tokens INTEGER NOT NULL,
          importance INTEGER NOT NULL,
          tier_p1 TEXT NOT NULL,
          tier_p2 TEXT NOT NULL,
          tier_p3 TEXT NOT NULL,
          tier_p4 TEXT NOT NULL,
          facts TEXT NOT NULL,
          events TEXT NOT NULL,
          baseline_epoch INTEGER NOT NULL,
          landed_event_seq INTEGER,
          PRIMARY KEY(session_id, compartment_id)
        );
        CREATE TABLE compartment_counters(
          session_id TEXT PRIMARY KEY,
          next_compartment INTEGER NOT NULL
        );
        CREATE TABLE baseline_state(
          session_id TEXT PRIMARY KEY,
          epoch INTEGER NOT NULL,
          node_seq INTEGER,
          provider TEXT,
          model TEXT,
          frozen_at INTEGER NOT NULL,
          memories_digest TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
        },
    },
    {
        // v4：活动日志 —— 验证期的审计轨迹。
        // Desktop 应用不会持久化 harness logger，因此决策与
        // 结果拥有自己的只追加表（见 core/journal.ts）。
        version: 4,
        up: (db) => {
            db.exec(`
        CREATE TABLE journal(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          level TEXT NOT NULL,
          kind TEXT NOT NULL,
          session_id TEXT,
          summary TEXT NOT NULL,
          data TEXT
        );
        CREATE INDEX journal_at ON journal(at);
        CREATE INDEX journal_kind ON journal(kind);
        CREATE INDEX journal_session ON journal(session_id, at);
      `);
        },
    },
    {
        // v5：增量记忆水位（local-context-cost 的 `maxMemoryId`），使
        // 新写入的记忆出现在 m[1] 的 `<new-memories>` 中，而不是
        // 改变召回摘要并强制重建 m[0]。
        version: 5,
        up: (db) => {
            db.exec('ALTER TABLE baseline_state ADD COLUMN max_memory_id INTEGER');
        },
    },
    {
        // v6：m[1] 的*变更*增量通道。`max_memory_mutation_id` 是 Magic
        // Context 的 `cached_m0_max_memory_mutation_id`（指向共享
        // `memory_mutation_log` 的水位）；`project_epoch_fingerprint` 是
        // 构建基线时依据的 `project_state.project_memory_epoch` 身份。
        // 两者都是追加列：已有 v5 数据库会原地升级
        // 且在此版本之前写入的行在该处直接为 NULL
        // （轮次会折叠它们一次，见 management-pass.ts）。
        version: 6,
        up: (db) => {
            db.exec(`
        ALTER TABLE baseline_state ADD COLUMN max_memory_mutation_id INTEGER;
        ALTER TABLE baseline_state ADD COLUMN project_epoch_fingerprint TEXT;
      `);
        },
    },
    {
        // v7：融合新增项（借自 mon3stera/local-context-cost
        // @0.1.0，审查于 2026-10-09；融合方案见 docs/）。
        //  - compartments.landed_reason：终态的非发布结果。
        //    `not-shrinkable`：发布守卫证明摘要的收益不足以抵消
        //    其自身基线渲染的成本。`superseded-entrants`：起草后有实质
        //    节点进入了位置范围。带原因的记录
        //    永不发布也永不重试（listUnlandedCompartments
        //    会排除它），终结了旧式被拒草稿永远重试的形态。
        //  - compartments.superseded：使漂移的草稿退役并释放其
        //    已覆盖 seq 的占用，让下一次史官运行重新摘要整个
        //    区间（原有内容加上新进入的节点），而不是泄漏它。
        //    注（2026-10-16）：调用这两项的发布守卫已
        //    停用（整个窗口内命中 0 次）；该列和两个存储 API
        //    为 schema-v7 兼容性、历史行和测试而保留。
        //  - memory_stats：S(t) 评分的侧车表。共享记忆存储中
        //    各行的命中/注入在此追踪，适配器本地 —— 共享
        //    存储从不为了评分而被写入（写入者契约
        //    纪律：只有桥的契约动作会触碰它）。
        version: 7,
        up: (db) => {
            db.exec(`
        ALTER TABLE compartments ADD COLUMN landed_reason TEXT;
        ALTER TABLE compartments ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE memory_stats(
          project_identity TEXT NOT NULL,
          memory_id INTEGER NOT NULL,
          hits INTEGER NOT NULL DEFAULT 0,
          last_hit_at INTEGER,
          injections INTEGER NOT NULL DEFAULT 0,
          last_injected_at INTEGER,
          local_archived INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(project_identity, memory_id)
        );
        CREATE INDEX memory_stats_archived ON memory_stats(project_identity, local_archived);
      `);
        },
    },
    {
        // v8：全局域基底（docs/dsh-plugin-execution-plan-2026-10-09.md，
        // WP1）。local-context-cost、其仪表板及其它宿主正在被移除，
        // 因此适配器成为以下事项的唯一所有者：存在哪些全局域、哪些
        // 项目身份激活它们、用于 org/machine 的跨项目候选池，
        // 以及指令形态的 profile 候选必须经过的
        // 确认队列。所有这些都位于此处（适配器自己的
        // 存储）—— 自有语料库（memories.db）刻意不包含它们中的任何一项。
        //
        //  - domains：每个全局域一行。`cap` 由调用方根据 token
        //    目标派生，因此准入上限与预算不会
        //    彼此漂移。
        //  - domain_members：激活规则（自 2026-10-13 语料库切换以来
        //    唯一的共享成员资格）。
        //  - global_candidates / global_candidate_observations：跨项目
        //    复现门 —— 提升到全局域的事实必须已经
        //    被至少两个不同的项目身份独立观察到。
        //  - profile_confirmations：指令形态内容的人工门。
        //    未确认条目绝不会进入注入池。
        //  - baseline_state.profile_watermark / profile_m0_digest：profile 的
        //    新增水位与 m[0] 内容摘要，因此新的
        //    profile 行随 m[1] 增量传递，而被改写或退役的行
        //    会强制重建（刻意不同于 local-context-cost，后者继续
        //    提供陈旧的 m[0] profile 块）。
        version: 8,
        up: (db) => {
            db.exec(`
        CREATE TABLE domains(
          domain_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('user','org','machine')),
          enabled INTEGER NOT NULL DEFAULT 0,
          budget_tokens INTEGER NOT NULL,
          cap INTEGER NOT NULL,
          share_categories TEXT NOT NULL DEFAULT '["CONSTRAINTS"]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE domain_members(
          domain_id TEXT NOT NULL REFERENCES domains(domain_id) ON DELETE CASCADE,
          identity TEXT NOT NULL,
          added_at INTEGER NOT NULL,
          PRIMARY KEY(domain_id, identity)
        );
        CREATE INDEX domain_members_identity ON domain_members(identity);
        CREATE TABLE global_candidates(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          domain_id TEXT NOT NULL,
          content TEXT NOT NULL,
          normalized_hash TEXT NOT NULL,
          first_identity TEXT NOT NULL,
          session_id TEXT,
          compartment_start INTEGER,
          compartment_end INTEGER,
          distinct_identities INTEGER NOT NULL DEFAULT 1,
          observation_count INTEGER NOT NULL DEFAULT 1,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected','expired')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX global_candidates_domain_hash ON global_candidates(domain_id, normalized_hash);
        CREATE INDEX global_candidates_state ON global_candidates(domain_id, state);
        CREATE TABLE global_candidate_observations(
          candidate_id INTEGER NOT NULL REFERENCES global_candidates(id) ON DELETE CASCADE,
          identity TEXT NOT NULL,
          session_id TEXT NOT NULL,
          compartment_start INTEGER,
          compartment_end INTEGER,
          observations INTEGER NOT NULL DEFAULT 1,
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          PRIMARY KEY(candidate_id, identity, session_id)
        );
        CREATE INDEX global_observations_identity ON global_candidate_observations(identity);
        CREATE TABLE profile_confirmations(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          contract_candidate_id INTEGER NOT NULL,
          question TEXT NOT NULL,
          content TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected')),
          created_at INTEGER NOT NULL,
          decided_at INTEGER
        );
        CREATE INDEX profile_confirmations_state ON profile_confirmations(state);
        ALTER TABLE baseline_state ADD COLUMN profile_watermark INTEGER;
        ALTER TABLE baseline_state ADD COLUMN profile_m0_digest TEXT;
      `);
        },
    },
    {
        // v9：全局候选将以什么身份发布。
        //
        // v8 存储了候选的内容与哈希，但没有存储其类别，因为
        // 唯一预期的来源是史官的复现扫描。预先指名
        // 类别有两个重要原因：类别决定了
        // 该行发布后是否可见（按域白名单），而
        // `source_memory_id` 保留来源，使审查者能看出候选来自哪条
        // 项目记忆。两者都可为空：复现扫描创建的候选
        // 没有单一来源记忆，而人工提升
        // 总是有一个。
        version: 9,
        up: (db) => {
            db.exec(`
        ALTER TABLE global_candidates ADD COLUMN category TEXT;
        ALTER TABLE global_candidates ADD COLUMN source_memory_id INTEGER;
      `);
        },
    },
    {
        // v10：对自动暂存候选进行域分类的 LLM 分类，将其路由到
        // machine 或 org —— 若分类失败，则将记忆
        // 留在 PROJECT 层级（不暂存任何内容）。`suggested_domain` 和
        // `suggestion_reason` 随候选行存储，使审查卡能显示
        // 分类器的判断，操作员可以推翻它（卡片上的
        // “发布到另一个域”选项）。两者都可为空：人工提升或
        // v10 之前的自动暂存没有建议。
        version: 10,
        up: (db) => {
            db.exec(`
        ALTER TABLE global_candidates ADD COLUMN suggested_domain TEXT;
        ALTER TABLE global_candidates ADD COLUMN suggestion_reason TEXT;
      `);
        },
    },
    {
        // v11：手动 `/ctx-flush` 标记。它刻意放在队列
        // 行上，而不是 tag 上：只有已经待处理的丢弃才能被强制，且
        // 该标记必须在进程重启后存活直到下一次 preStep。
        version: 11,
        up: (db) => {
            db.exec(`
        ALTER TABLE pending_drops ADD COLUMN flush_requested INTEGER NOT NULL DEFAULT 0;
      `);
        },
    },
];
export class StoreAheadOfAdapterError extends Error {
    // 显式声明而非使用构造函数参数属性：
    // scripts/ 中的脚本以普通 Node 加载此模块（类型剥离），而
    // 参数属性不是可擦除语法。保持该类可擦除
    // 让迁移工具能复用真正的存储，而不必重新实现其
    // SQL —— 适配器 schema 的唯一事实来源。
    dbVersion;
    adapterVersion;
    constructor(dbVersion, adapterVersion) {
        super(`magic-context dsh adapter: store schema v${dbVersion} is newer than this build supports (v${adapterVersion}); `
            + 'update the adapter (or roll it back together with its database) before continuing');
        this.name = 'StoreAheadOfAdapterError';
        this.dbVersion = dbVersion;
        this.adapterVersion = adapterVersion;
    }
}
function targetKey(target) {
    return target.kind === 'user-message'
        ? { kind: 'user-message', id: target.messageId }
        : { kind: 'tool-result', id: target.callId };
}
export function openStores(dataDir) {
    const dbPath = join(dataDir, 'dsh-magic-context.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    let closed = false;
    let persisted = 0;
    const hasMetaTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    if (hasMetaTable !== undefined) {
        const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
        persisted = row === undefined ? 0 : Number(row.value);
        if (!Number.isInteger(persisted) || persisted < 0) {
            db.close();
            throw new Error(`magic-context dsh adapter: invalid persisted schema version ${String(row?.value)}`);
        }
    }
    if (persisted > SCHEMA_VERSION) {
        db.close();
        throw new StoreAheadOfAdapterError(persisted, SCHEMA_VERSION);
    }
    for (const migration of MIGRATIONS) {
        if (migration.version <= persisted)
            continue;
        db.exec('BEGIN');
        try {
            migration.up(db);
            db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                .run('schema_version', String(migration.version));
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            db.close();
            throw error;
        }
    }
    const allocateTag = (sessionId, target, now) => {
        const { kind, id } = targetKey(target);
        const existing = db
            .prepare('SELECT tag_number FROM tags WHERE session_id = ? AND target_kind = ? AND target_id = ?')
            .get(sessionId, kind, id);
        if (existing !== undefined)
            return existing.tag_number;
        const insert = db.prepare('INSERT INTO tags(session_id, target_kind, target_id, tag_number, created_at) VALUES(?, ?, ?, ?, ?)');
        const bump = db.prepare('INSERT INTO tag_counters(session_id, next_tag) VALUES(?, 2) ON CONFLICT(session_id) DO UPDATE SET next_tag = next_tag + 1 RETURNING next_tag - 1');
        db.exec('BEGIN');
        try {
            const allocated = bump.get(sessionId);
            const tagNumber = allocated === undefined ? 1 : allocated['next_tag - 1'];
            insert.run(sessionId, kind, id, tagNumber, now);
            db.exec('COMMIT');
            return tagNumber;
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const getTag = (sessionId, target) => {
        const { kind, id } = targetKey(target);
        const row = db
            .prepare('SELECT tag_number FROM tags WHERE session_id = ? AND target_kind = ? AND target_id = ?')
            .get(sessionId, kind, id);
        return row?.tag_number;
    };
    const usageColumns = 'session_id, seq, turn, step, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, recorded_at';
    const recordUsage = (record) => {
        db.exec('BEGIN');
        try {
            db.prepare(`INSERT OR IGNORE INTO usage_records(${usageColumns}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.sessionId, record.seq, record.turn, record.step, record.provider, record.model, record.inputTokens ?? null, record.outputTokens ?? null, record.cacheReadTokens ?? null, record.cacheWriteTokens ?? null, record.recordedAt);
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listUsage = (sessionId) => db.prepare(`SELECT * FROM usage_records WHERE session_id = ? ORDER BY seq`).all(sessionId).map(row => ({
        sessionId: row.session_id,
        seq: row.seq,
        turn: row.turn,
        step: row.step,
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens ?? undefined,
        outputTokens: row.output_tokens ?? undefined,
        cacheReadTokens: row.cache_read_tokens ?? undefined,
        cacheWriteTokens: row.cache_write_tokens ?? undefined,
        recordedAt: row.recorded_at,
    }));
    const listTags = (sessionId) => db.prepare('SELECT * FROM tags WHERE session_id = ? ORDER BY tag_number').all(sessionId).map(row => ({
        sessionId: row.session_id,
        tagNumber: row.tag_number,
        target: row.target_kind === 'user-message'
            ? { kind: 'user-message', messageId: row.target_id }
            : { kind: 'tool-result', callId: row.target_id },
        createdAt: row.created_at,
    }));
    const latestUsage = (sessionId) => {
        const row = db.prepare('SELECT * FROM usage_records WHERE session_id = ? ORDER BY seq DESC LIMIT 1').get(sessionId);
        if (row === undefined)
            return undefined;
        return {
            sessionId: row.session_id,
            seq: row.seq,
            turn: row.turn,
            step: row.step,
            provider: row.provider,
            model: row.model,
            inputTokens: row.input_tokens ?? undefined,
            outputTokens: row.output_tokens ?? undefined,
            cacheReadTokens: row.cache_read_tokens ?? undefined,
            cacheWriteTokens: row.cache_write_tokens ?? undefined,
            recordedAt: row.recorded_at,
        };
    };
    /**
     * 该会话最新的历史变更（压缩段已存储 / 基线已重新冻结）。
     * 两个时间戳都是关于同一个注入表层的元数据，所以早于
     * 其中任一个的读数所描述的字节，提供方不会再
     * 看到。
     *
     * 刻意不扩展到丢弃落地：`pending_drops` 不携带
     * 落地时间戳，而且仅丢弃的变更在每条会刷新基线的路径中
     * 都已紧随同一轮次的基线刷新。压缩
     * 情况 —— 会丢失内容的那种 —— 已被覆盖。
     */
    const latestHistoryChangeAt = (sessionId) => {
        try {
            const row = db.prepare('SELECT MAX(t) AS t FROM ('
                + 'SELECT MAX(created_at) AS t FROM compartments WHERE session_id = ?'
                + ' UNION ALL SELECT MAX(updated_at) AS t FROM baseline_state WHERE session_id = ?)').get(sessionId, sessionId);
            const value = row?.t;
            return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
        }
        catch {
            // 新鲜度探测绝不能使发起它的回合失败。
            return undefined;
        }
    };
    const queueDrop = (sessionId, tagNumber, now) => {
        db.prepare('INSERT INTO pending_drops(session_id, tag_number, queued_at) VALUES(?, ?, ?) '
            + 'ON CONFLICT(session_id, tag_number) DO UPDATE SET queued_at = excluded.queued_at, flush_requested = 0 '
            + 'WHERE landed_event_seq IS NOT NULL').run(sessionId, tagNumber, now);
    };
    const listPendingDrops = (sessionId) => db.prepare('SELECT tag_number FROM pending_drops WHERE session_id = ? AND landed_event_seq IS NULL ORDER BY queued_at, tag_number').all(sessionId).map(row => row.tag_number);
    const requestFlush = (sessionId) => {
        const result = db.prepare('UPDATE pending_drops SET flush_requested = 1 '
            + 'WHERE session_id = ? AND landed_event_seq IS NULL AND flush_requested = 0').run(sessionId);
        return result.changes ?? 0;
    };
    const listFlushRequestedDrops = (sessionId) => db.prepare('SELECT tag_number FROM pending_drops WHERE session_id = ? AND landed_event_seq IS NULL AND flush_requested = 1 '
        + 'ORDER BY queued_at, tag_number').all(sessionId).map(row => row.tag_number);
    const clearFlushRequests = (sessionId, tags) => {
        if (tags.length === 0)
            return;
        const clear = db.prepare('UPDATE pending_drops SET flush_requested = 0 WHERE session_id = ? AND tag_number = ?');
        db.exec('BEGIN');
        try {
            for (const tag of tags)
                clear.run(sessionId, tag);
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const markDropLanded = (sessionId, tagNumber, landedEventSeq) => {
        db.prepare('UPDATE pending_drops SET landed_event_seq = ?, flush_requested = 0 WHERE session_id = ? AND tag_number = ?').run(landedEventSeq, sessionId, tagNumber);
    };
    const dropState = (sessionId, tagNumber) => {
        const row = db.prepare('SELECT landed_event_seq FROM pending_drops WHERE session_id = ? AND tag_number = ?').get(sessionId, tagNumber);
        if (row === undefined)
            return 'none';
        return row.landed_event_seq === null ? 'pending' : 'landed';
    };
    const tagSessions = (tagNumber) => db.prepare('SELECT DISTINCT session_id FROM tags WHERE tag_number = ? ORDER BY session_id').all(tagNumber).map(row => row.session_id);
    const toCompartment = (row) => ({
        sessionId: row.session_id,
        compartmentId: row.compartment_id,
        createdAt: row.created_at,
        coveredStartSeq: row.covered_start_seq,
        coveredEndSeq: row.covered_end_seq,
        coveredSeqs: JSON.parse(row.covered_seqs),
        coveredTokens: row.covered_tokens,
        importance: row.importance,
        tiers: { p1: row.tier_p1, p2: row.tier_p2, p3: row.tier_p3, p4: row.tier_p4 },
        facts: JSON.parse(row.facts),
        events: JSON.parse(row.events),
        baselineEpoch: row.baseline_epoch,
        ...row.landed_event_seq === null ? {} : { landedEventSeq: row.landed_event_seq },
        ...row.landed_reason === null ? {} : { landedReason: row.landed_reason },
    });
    const allocateCompartment = (sessionId, draft, covered, baselineEpoch, now) => {
        db.exec('BEGIN');
        try {
            const bumped = db.prepare('INSERT INTO compartment_counters(session_id, next_compartment) VALUES(?, 2) '
                + 'ON CONFLICT(session_id) DO UPDATE SET next_compartment = next_compartment + 1 '
                + 'RETURNING next_compartment - 1').get(sessionId);
            const compartmentId = bumped === undefined ? 1 : bumped['next_compartment - 1'];
            db.prepare('INSERT INTO compartments(session_id, compartment_id, created_at, covered_start_seq, covered_end_seq, '
                + 'covered_seqs, covered_tokens, importance, tier_p1, tier_p2, tier_p3, tier_p4, facts, events, baseline_epoch) '
                + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(sessionId, compartmentId, now, covered.startSeq, covered.endSeq, JSON.stringify([...covered.seqs]), covered.tokens, draft.importance, draft.tiers.p1, draft.tiers.p2, draft.tiers.p3, draft.tiers.p4, JSON.stringify([...draft.facts]), JSON.stringify([...draft.events]), baselineEpoch);
            db.exec('COMMIT');
            return {
                sessionId,
                compartmentId,
                createdAt: now,
                coveredStartSeq: covered.startSeq,
                coveredEndSeq: covered.endSeq,
                coveredSeqs: [...covered.seqs],
                coveredTokens: covered.tokens,
                importance: draft.importance,
                tiers: draft.tiers,
                facts: [...draft.facts],
                events: [...draft.events],
                baselineEpoch,
            };
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listCompartments = (sessionId) => db.prepare('SELECT * FROM compartments WHERE session_id = ? ORDER BY compartment_id')
        .all(sessionId).map(toCompartment);
    const listUnlandedCompartments = (sessionId) => db.prepare('SELECT * FROM compartments WHERE session_id = ? AND landed_event_seq IS NULL '
        + 'AND superseded = 0 AND landed_reason IS NULL ORDER BY compartment_id')
        .all(sessionId).map(toCompartment);
    const markCompartmentLanded = (sessionId, compartmentId, landedEventSeq) => {
        db.prepare('UPDATE compartments SET landed_event_seq = ? WHERE session_id = ? AND compartment_id = ?').run(landedEventSeq, sessionId, compartmentId);
    };
    const markCompartmentRejected = (sessionId, compartmentId, reason) => {
        db.prepare('UPDATE compartments SET landed_reason = ? WHERE session_id = ? AND compartment_id = ? '
            + 'AND landed_event_seq IS NULL').run(reason, sessionId, compartmentId);
    };
    const supersedeCompartment = (sessionId, compartmentId, reason) => {
        db.prepare('UPDATE compartments SET superseded = 1, landed_reason = ? WHERE session_id = ? AND compartment_id = ?').run(reason, sessionId, compartmentId);
    };
    const replaceCompartmentDraft = (sessionId, compartmentId, draft) => {
        db.prepare('UPDATE compartments SET importance = ?, tier_p1 = ?, tier_p2 = ?, tier_p3 = ?, tier_p4 = ?, facts = ?, events = ? '
            + 'WHERE session_id = ? AND compartment_id = ?').run(draft.importance, draft.tiers.p1, draft.tiers.p2, draft.tiers.p3, draft.tiers.p4, JSON.stringify([...draft.facts]), JSON.stringify([...draft.events]), sessionId, compartmentId);
    };
    const coveredSeqs = (sessionId) => {
        // 被取代的草稿会释放其占用：它们的区间（原有内容加上
        // 后来漂入的节点）会回到史官的可选池中。
        const rows = db.prepare('SELECT covered_seqs FROM compartments WHERE session_id = ? AND superseded = 0')
            .all(sessionId);
        const seqs = new Set();
        for (const row of rows) {
            for (const seq of JSON.parse(row.covered_seqs))
                seqs.add(seq);
        }
        return seqs;
    };
    const baselineState = (sessionId) => {
        const row = db.prepare('SELECT * FROM baseline_state WHERE session_id = ?').get(sessionId);
        if (row === undefined)
            return undefined;
        return {
            sessionId: row.session_id,
            epoch: row.epoch,
            ...row.node_seq === null ? {} : { nodeSeq: row.node_seq },
            ...row.provider === null ? {} : { provider: row.provider },
            ...row.model === null ? {} : { model: row.model },
            frozenAt: row.frozen_at,
            ...row.memories_digest === null ? {} : { memoriesDigest: row.memories_digest },
            ...row.max_memory_id === null ? {} : { maxMemoryId: row.max_memory_id },
            ...row.max_memory_mutation_id === null ? {} : { maxMemoryMutationId: row.max_memory_mutation_id },
            ...row.project_epoch_fingerprint === null ? {} : { projectEpochFingerprint: row.project_epoch_fingerprint },
            ...row.profile_watermark === null ? {} : { profileWatermark: row.profile_watermark },
            ...row.profile_m0_digest === null ? {} : { profileM0Digest: row.profile_m0_digest },
            updatedAt: row.updated_at,
        };
    };
    const saveBaselineState = (state) => {
        db.prepare('INSERT INTO baseline_state(session_id, epoch, node_seq, provider, model, frozen_at, memories_digest, '
            + 'max_memory_id, max_memory_mutation_id, project_epoch_fingerprint, profile_watermark, profile_m0_digest, updated_at) '
            + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT(session_id) DO UPDATE SET epoch = excluded.epoch, node_seq = excluded.node_seq, '
            + 'provider = excluded.provider, model = excluded.model, frozen_at = excluded.frozen_at, '
            + 'memories_digest = excluded.memories_digest, max_memory_id = excluded.max_memory_id, '
            + 'max_memory_mutation_id = excluded.max_memory_mutation_id, '
            + 'project_epoch_fingerprint = excluded.project_epoch_fingerprint, '
            + 'profile_watermark = excluded.profile_watermark, '
            + 'profile_m0_digest = excluded.profile_m0_digest, '
            + 'updated_at = excluded.updated_at').run(state.sessionId, state.epoch, state.nodeSeq ?? null, state.provider ?? null, state.model ?? null, state.frozenAt, state.memoriesDigest ?? null, state.maxMemoryId ?? null, state.maxMemoryMutationId ?? null, state.projectEpochFingerprint ?? null, state.profileWatermark ?? null, state.profileM0Digest ?? null, state.updatedAt);
    };
    const toDomain = (row) => ({
        domainId: row.domain_id,
        kind: row.kind,
        enabled: row.enabled !== 0,
        budgetTokens: row.budget_tokens,
        cap: row.cap,
        shareCategories: parseShareCategories(row.share_categories),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    });
    const upsertDomain = (domain, now) => {
        // serializeShareCategories 在此处、写入时拒绝未知类别，
        // 而不是让某一行日后永久不可见。
        const shareCategories = serializeShareCategories(domain.shareCategories);
        db.prepare('INSERT INTO domains(domain_id, kind, enabled, budget_tokens, cap, share_categories, created_at, updated_at) '
            + 'VALUES(?, ?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT(domain_id) DO UPDATE SET kind = excluded.kind, enabled = excluded.enabled, '
            + 'budget_tokens = excluded.budget_tokens, cap = excluded.cap, '
            + 'share_categories = excluded.share_categories, updated_at = excluded.updated_at').run(domain.domainId, domain.kind, domain.enabled ? 1 : 0, domain.budgetTokens, domain.cap, shareCategories, now, now);
    };
    const listDomains = () => db.prepare('SELECT * FROM domains ORDER BY kind, domain_id').all().map(toDomain);
    const getDomain = (domainId) => {
        const row = db.prepare('SELECT * FROM domains WHERE domain_id = ?').get(domainId);
        return row === undefined ? undefined : toDomain(row);
    };
    const setDomainEnabled = (domainId, enabled, now) => {
        db.prepare('UPDATE domains SET enabled = ?, updated_at = ? WHERE domain_id = ?').run(enabled ? 1 : 0, now, domainId);
    };
    const addDomainMember = (domainId, identity, now) => {
        db.prepare('INSERT INTO domain_members(domain_id, identity, added_at) VALUES(?, ?, ?) '
            + 'ON CONFLICT(domain_id, identity) DO NOTHING').run(domainId, identity, now);
    };
    const removeDomainMember = (domainId, identity) => {
        db.prepare('DELETE FROM domain_members WHERE domain_id = ? AND identity = ?').run(domainId, identity);
    };
    const listDomainMembers = (domainId) => {
        const rows = (domainId === undefined
            ? db.prepare('SELECT * FROM domain_members ORDER BY domain_id, identity').all()
            : db.prepare('SELECT * FROM domain_members WHERE domain_id = ? ORDER BY identity').all(domainId));
        return rows.map(row => ({ domainId: row.domain_id, identity: row.identity, addedAt: row.added_at }));
    };
    const activeDomainIdentities = (identity) => {
        const rows = db.prepare('SELECT d.domain_id AS domain_id, d.kind AS kind FROM domain_members m '
            + 'JOIN domains d ON d.domain_id = m.domain_id '
            + 'WHERE m.identity = ? AND d.enabled = 1 ORDER BY d.kind, d.domain_id').all(identity);
        return rows.map(row => ({ domainId: row.domain_id, kind: row.kind, identity: row.domain_id }));
    };
    const toGlobalCandidate = (row) => ({
        id: row.id,
        domainId: row.domain_id,
        content: row.content,
        normalizedHash: row.normalized_hash,
        firstIdentity: row.first_identity,
        ...row.session_id === null ? {} : { sessionId: row.session_id },
        ...row.compartment_start === null ? {} : { compartmentStart: row.compartment_start },
        ...row.compartment_end === null ? {} : { compartmentEnd: row.compartment_end },
        distinctIdentities: row.distinct_identities,
        observationCount: row.observation_count,
        ...row.category === null ? {} : { category: row.category },
        ...row.source_memory_id === null ? {} : { sourceMemoryId: row.source_memory_id },
        ...row.suggested_domain === null ? {} : { suggestedDomain: row.suggested_domain },
        ...row.suggestion_reason === null ? {} : { suggestionReason: row.suggestion_reason },
        state: row.state,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    });
    const getGlobalCandidateByHash = (domainId, normalizedHash) => {
        const row = db
            .prepare('SELECT * FROM global_candidates WHERE domain_id = ? AND normalized_hash = ?')
            .get(domainId, normalizedHash);
        return row === undefined ? undefined : toGlobalCandidate(row);
    };
    /** 从观察记录重新计算复现权重（绝不使用调用方传入的计数器）。 */
    const refreshCandidateWeight = (candidateId, now) => {
        db.prepare('UPDATE global_candidates SET '
            + 'distinct_identities = (SELECT COUNT(*) FROM global_candidate_observations WHERE candidate_id = ?), '
            + 'observation_count = (SELECT COALESCE(SUM(observations), 0) FROM global_candidate_observations WHERE candidate_id = ?), '
            + 'updated_at = ? WHERE id = ?').run(candidateId, candidateId, now, candidateId);
    };
    const upsertGlobalCandidate = (candidate, now) => {
        db.prepare('INSERT INTO global_candidates(domain_id, content, normalized_hash, first_identity, session_id, '
            + 'compartment_start, compartment_end, distinct_identities, observation_count, category, source_memory_id, '
            + 'suggested_domain, suggestion_reason, '
            + "state, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, 'pending', ?, ?) "
            + 'ON CONFLICT(domain_id, normalized_hash) DO UPDATE SET content = excluded.content, '
            // 后来一次不携带该元数据的目击不得将其抹去。
            + 'category = COALESCE(excluded.category, global_candidates.category), '
            + 'source_memory_id = COALESCE(excluded.source_memory_id, global_candidates.source_memory_id), '
            + 'suggested_domain = COALESCE(excluded.suggested_domain, global_candidates.suggested_domain), '
            + 'suggestion_reason = COALESCE(excluded.suggestion_reason, global_candidates.suggestion_reason), '
            + 'updated_at = excluded.updated_at, '
            + "state = CASE WHEN global_candidates.state = 'expired' THEN 'pending' ELSE global_candidates.state END").run(candidate.domainId, candidate.content, candidate.normalizedHash, candidate.firstIdentity, candidate.sessionId ?? null, candidate.compartmentStart ?? null, candidate.compartmentEnd ?? null, candidate.category ?? null, candidate.sourceMemoryId ?? null, candidate.suggestedDomain ?? null, candidate.suggestionReason ?? null, now, now);
        const row = getGlobalCandidateByHash(candidate.domainId, candidate.normalizedHash);
        if (row === undefined)
            throw new Error('magic-context dsh adapter: global candidate upsert did not land');
        return row;
    };
    const getGlobalCandidate = (id) => {
        const row = db.prepare('SELECT * FROM global_candidates WHERE id = ?').get(id);
        return row === undefined ? undefined : toGlobalCandidate(row);
    };
    const listGlobalCandidates = (filter) => {
        const where = [];
        const params = [];
        if (filter?.domainId !== undefined) {
            where.push('domain_id = ?');
            params.push(filter.domainId);
        }
        if (filter?.state !== undefined) {
            where.push('state = ?');
            params.push(filter.state);
        }
        const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
        const rows = db
            .prepare(`SELECT * FROM global_candidates${clause} ORDER BY updated_at DESC, id DESC`)
            .all(...params);
        return rows.map(toGlobalCandidate);
    };
    const setGlobalCandidateState = (id, state, now) => {
        db.prepare('UPDATE global_candidates SET state = ?, updated_at = ? WHERE id = ?').run(state, now, id);
    };
    const recordCandidateObservation = (observation, now) => {
        db.exec('BEGIN');
        try {
            db.prepare('INSERT INTO global_candidate_observations(candidate_id, identity, session_id, compartment_start, '
                + 'compartment_end, observations, first_seen_at, last_seen_at) VALUES(?, ?, ?, ?, ?, 1, ?, ?) '
                + 'ON CONFLICT(candidate_id, identity, session_id) DO UPDATE SET observations = observations + 1, '
                + 'last_seen_at = excluded.last_seen_at').run(observation.candidateId, observation.identity, observation.sessionId, observation.compartmentStart ?? null, observation.compartmentEnd ?? null, now, now);
            refreshCandidateWeight(observation.candidateId, now);
            db.exec('COMMIT');
        }
        catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const listCandidateObservations = (candidateId) => db.prepare('SELECT * FROM global_candidate_observations WHERE candidate_id = ? ORDER BY identity, session_id').all(candidateId).map(row => ({
        candidateId: row.candidate_id,
        identity: row.identity,
        sessionId: row.session_id,
        ...row.compartment_start === null ? {} : { compartmentStart: row.compartment_start },
        ...row.compartment_end === null ? {} : { compartmentEnd: row.compartment_end },
        observations: row.observations,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
    }));
    const toProfileConfirmation = (row) => ({
        id: row.id,
        contractCandidateId: row.contract_candidate_id,
        question: row.question,
        content: row.content,
        state: row.state,
        createdAt: row.created_at,
        ...row.decided_at === null ? {} : { decidedAt: row.decided_at },
    });
    const enqueueProfileConfirmation = (input, now) => {
        // 按待处理候选幂等：重试的史官轮次不得
        // 为同一观察生成第二个问题。
        const existing = db.prepare("SELECT * FROM profile_confirmations WHERE contract_candidate_id = ? AND state = 'pending'").get(input.contractCandidateId);
        if (existing !== undefined)
            return toProfileConfirmation(existing);
        const inserted = db.prepare("INSERT INTO profile_confirmations(contract_candidate_id, question, content, state, created_at) "
            + "VALUES(?, ?, ?, 'pending', ?) RETURNING *").get(input.contractCandidateId, input.question, input.content, now);
        return toProfileConfirmation(inserted);
    };
    const listProfileConfirmations = (state) => {
        const rows = (state === undefined
            ? db.prepare('SELECT * FROM profile_confirmations ORDER BY created_at, id').all()
            : db.prepare('SELECT * FROM profile_confirmations WHERE state = ? ORDER BY created_at, id').all(state));
        return rows.map(toProfileConfirmation);
    };
    const decideProfileConfirmation = (id, state, now) => {
        db.prepare('UPDATE profile_confirmations SET state = ?, decided_at = ? WHERE id = ?').run(state, now, id);
    };
    return {
        dbPath,
        upsertDomain,
        listDomains,
        getDomain,
        setDomainEnabled,
        addDomainMember,
        removeDomainMember,
        listDomainMembers,
        activeDomainIdentities,
        upsertGlobalCandidate,
        getGlobalCandidate,
        listGlobalCandidates,
        setGlobalCandidateState,
        recordCandidateObservation,
        listCandidateObservations,
        enqueueProfileConfirmation,
        listProfileConfirmations,
        decideProfileConfirmation,
        allocateTag,
        getTag,
        listTags,
        recordUsage,
        listUsage,
        latestUsage,
        latestHistoryChangeAt,
        queueDrop,
        listPendingDrops,
        requestFlush,
        listFlushRequestedDrops,
        clearFlushRequests,
        markDropLanded,
        dropState,
        tagSessions,
        allocateCompartment,
        listCompartments,
        listUnlandedCompartments,
        markCompartmentLanded,
        markCompartmentRejected,
        supersedeCompartment,
        replaceCompartmentDraft,
        coveredSeqs,
        baselineState,
        saveBaselineState,
        setMeta: (key, value) => {
            db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                .run(key, value);
        },
        getMeta: (key) => {
            const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
            return row?.value;
        },
        appendJournal: (entry) => {
            db.prepare('INSERT INTO journal(at, level, kind, session_id, summary, data) VALUES(?, ?, ?, ?, ?, ?)')
                .run(entry.at, entry.level, entry.kind, entry.sessionId ?? null, entry.summary, entry.data === undefined ? null : JSON.stringify(entry.data));
        },
        listJournal: (filter = {}) => {
            const clauses = [];
            const parameters = [];
            if (filter.since !== undefined) {
                clauses.push('at >= ?');
                parameters.push(filter.since);
            }
            if (filter.until !== undefined) {
                clauses.push('at <= ?');
                parameters.push(filter.until);
            }
            if (filter.sessionId !== undefined) {
                clauses.push('session_id = ?');
                parameters.push(filter.sessionId);
            }
            if (filter.kinds !== undefined && filter.kinds.length > 0) {
                clauses.push(`kind IN (${filter.kinds.map(() => '?').join(', ')})`);
                parameters.push(...filter.kinds);
            }
            if (filter.levels !== undefined && filter.levels.length > 0) {
                clauses.push(`level IN (${filter.levels.map(() => '?').join(', ')})`);
                parameters.push(...filter.levels);
            }
            const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
            const limit = filter.limit === undefined ? '' : ` LIMIT ${String(Math.max(1, Math.floor(filter.limit)))}`;
            const rows = db.prepare(`SELECT * FROM journal${where} ORDER BY id DESC${limit}`)
                .all(...parameters);
            return rows.map((row) => {
                let data;
                if (row.data !== null) {
                    try {
                        data = JSON.parse(row.data);
                    }
                    catch {
                        data = { unparsable: true };
                    }
                }
                return {
                    at: row.at,
                    level: row.level,
                    kind: row.kind,
                    summary: row.summary,
                    ...row.session_id === null ? {} : { sessionId: row.session_id },
                    ...data === undefined ? {} : { data },
                };
            });
        },
        journalByKind: (since, sessionId) => {
            const clauses = [];
            const parameters = [];
            if (since !== undefined) {
                clauses.push('at >= ?');
                parameters.push(since);
            }
            if (sessionId !== undefined) {
                clauses.push('session_id = ?');
                parameters.push(sessionId);
            }
            const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
            return db.prepare(`SELECT kind, level, COUNT(*) AS count FROM journal${where} GROUP BY kind, level ORDER BY count DESC`).all(...parameters);
        },
        pruneJournal: (before) => {
            const result = db.prepare('DELETE FROM journal WHERE at < ?').run(before);
            return Number(result.changes);
        },
        recordMemoryEvent: (projectIdentity, memoryId, kind, now) => {
            // 刻意使用两条语句：upsert 播种该行，bump 应用
            // 事件指定的那一个计数器。每轮 ≤约 46 个事件（memoryLimit +
            // 搜索行），因此相对于正确性，额外的 prepare 只是噪声。
            db.prepare('INSERT INTO memory_stats(project_identity, memory_id, updated_at) VALUES(?, ?, ?) '
                + 'ON CONFLICT(project_identity, memory_id) DO NOTHING').run(projectIdentity, memoryId, now);
            if (kind === 'hit') {
                db.prepare('UPDATE memory_stats SET hits = hits + 1, last_hit_at = ?, updated_at = ? '
                    + 'WHERE project_identity = ? AND memory_id = ?').run(now, now, projectIdentity, memoryId);
            }
            else {
                db.prepare('UPDATE memory_stats SET injections = injections + 1, last_injected_at = ?, updated_at = ? '
                    + 'WHERE project_identity = ? AND memory_id = ?').run(now, now, projectIdentity, memoryId);
            }
        },
        listMemoryStats: (projectIdentity, memoryIds) => {
            const toStat = (row) => ({
                projectIdentity: row.project_identity,
                memoryId: row.memory_id,
                hits: row.hits,
                ...row.last_hit_at === null ? {} : { lastHitAt: row.last_hit_at },
                injections: row.injections,
                ...row.last_injected_at === null ? {} : { lastInjectedAt: row.last_injected_at },
                localArchived: row.local_archived !== 0,
                updatedAt: row.updated_at,
            });
            if (memoryIds !== undefined && memoryIds.length === 0)
                return [];
            if (memoryIds === undefined) {
                return db.prepare('SELECT * FROM memory_stats WHERE project_identity = ?')
                    .all(projectIdentity).map(toStat);
            }
            const out = [];
            // 分块的 IN 列表保持在 SQLite 的绑定参数上限之下。
            for (let index = 0; index < memoryIds.length; index += 500) {
                const chunk = memoryIds.slice(index, index + 500);
                const placeholders = chunk.map(() => '?').join(', ');
                const rows = db.prepare(`SELECT * FROM memory_stats WHERE project_identity = ? AND memory_id IN (${placeholders})`).all(projectIdentity, ...chunk);
                out.push(...rows.map(toStat));
            }
            return out;
        },
        // 注：`local_archived` 已不再有 setter —— 它自诞生起就
        // 零生产调用者（2026-10-10 TTL 排查定案），且 S(t) 退役
        // 在召回时实时计算（memory-bridge pick），在报告
        // 计量器中也是实时的。该列以及 pick() 中的读取保留作为手动退役钩子。
        pruneMemoryStats: (projectIdentity, keepIds) => {
            // 单条语句：孤儿是其 memory_id 已离开已知池的行。
            // keepIds 是项目完整的可见池（除受 memoryLimit 限制的
            // 渲染之外，池保持在大约数百项 —— 远低于 SQLite 的
            // 绑定参数上限）。
            if (keepIds.length === 0) {
                const result = db.prepare('DELETE FROM memory_stats WHERE project_identity = ?').run(projectIdentity);
                return Number(result.changes);
            }
            const placeholders = keepIds.map(() => '?').join(', ');
            const result = db.prepare(`DELETE FROM memory_stats WHERE project_identity = ? AND memory_id NOT IN (${placeholders})`).run(projectIdentity, ...keepIds);
            return Number(result.changes);
        },
        journalBounds: () => {
            const row = db.prepare('SELECT COUNT(*) AS rows, MIN(at) AS oldest, MAX(at) AS newest FROM journal')
                .get();
            return {
                rows: row.rows,
                ...row.oldest === null ? {} : { oldest: row.oldest },
                ...row.newest === null ? {} : { newest: row.newest },
            };
        },
        get closed() {
            return closed;
        },
        close: () => {
            closed = true;
            db.close();
        },
    };
}
