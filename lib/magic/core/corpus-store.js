/**
 * 自有语料库引导——插件的记忆数据库，端到端自有。
 *
 * 切换（用户裁定 2026-10-13）：在小规模分发前，
 * 适配器停止共享上游 local-context-cost 的 `context.db`。双写入者
 * 冲突是结构性的，而非偶发的——上游几乎每日发布
 *（0.47/0.48/0.49 在四天内），围栏的版本余量为零，而且
 * MC 0.48 的 indexCoordination 会把每个非 MC 连接当作外来主体。
 * 语料库现在位于插件自己的数据目录；旧文件只被
 * 导入器读取一次（2026-10-13，运行后退役；方法记录在
 * git 历史 5c45d04e6 中），之后
 * 再也不触碰。只跟随上游的*功能*，绝不跟随其存储兼容性。
 *
 * 模式谱系：形状逐字继承自语料库导入时所来自的上游 v95
 * 存储（已对照线上 DDL 于 2026-10-13 验证），因此 `MEMORY_SCHEMA_MAX_VERSION` 继续守卫相同
 * 编号——但从本模块开始，每条新的 `schema_migrations` 行都是
 * 我们自己的：高于上限的版本只能说明此构建比
 * 语料库旧，必须像之前一样精确设围栏。
 *
 * 表集合：恰好是打开器会触碰的表（memory-bridge / memory-write /
 * profile-write / memory-search / vector-lane），不多不少。适配器
 * 从不读取的上游子系统（workspaces、权限守卫、tags、
 * session_meta、primers、git_commits_fts……）被刻意省略：
 *  - 缺少 `workspaces` 是设计使然——域解析读取
 *    适配器自己的 domains 表（设计 v2，不接管 workspace）；
 *  - 权限守卫触发器保护上游的模块管理项目；
 *    这里不存在此类模块，因此写入器的 hasAuthority=false 路径是
 *    诚实的。
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
/** 此构建创建并理解的版本。自有谱系，继承的形状。 */
export const CORPUS_SCHEMA_VERSION = 95;
/** 从旧共享存储导入的语料库的标记行。主
 * 围栏通道读取 `MAX(version) WHERE version < 10000`，因此 ≥ 10000 的
 * 附属标记绝不会影响它。 */
export const CORPUS_IMPORT_MARKER_VERSION = 10_001;
const SCHEMA_DDL = `
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT,
    applied_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_path TEXT NOT NULL,
    category TEXT NOT NULL,
    content TEXT NOT NULL,
    normalized_hash TEXT NOT NULL,
    importance INTEGER,
    scope TEXT NOT NULL DEFAULT 'project',
    shareable INTEGER NOT NULL DEFAULT 0,
    source_session_id TEXT,
    source_type TEXT DEFAULT 'historian',
    seen_count INTEGER DEFAULT 1,
    retrieval_count INTEGER DEFAULT 0,
    first_seen_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    last_retrieved_at INTEGER,
    status TEXT DEFAULT 'active',
    expires_at INTEGER,
    verification_status TEXT DEFAULT 'unverified',
    verified_at INTEGER,
    classified_at INTEGER,
    superseded_by_memory_id INTEGER,
    merged_from TEXT,
    metadata_json TEXT,
    mural_cue TEXT,
    mural_cue_hash TEXT,
    mural_cue_at INTEGER,
    mural_cue_rejection_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE(project_path, category, normalized_hash)
  );
  CREATE INDEX idx_memories_project_status_category ON memories(project_path, status, category);
  CREATE INDEX idx_memories_project_status_expires ON memories(project_path, status, expires_at);
  CREATE INDEX idx_memories_project_category_hash ON memories(project_path, category, normalized_hash);

  CREATE VIRTUAL TABLE memories_fts USING fts5(
    content, category, content='memories', content_rowid='id', tokenize='porter unicode61');

  CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, category) VALUES (new.id, new.content, new.category);
  END;
  CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.id, old.content, old.category);
  END;
  CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.id, old.content, old.category);
    INSERT INTO memories_fts(rowid, content, category) VALUES (new.id, new.content, new.category);
  END;

  CREATE TABLE memory_embeddings (
    memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    embedding BLOB NOT NULL,
    model_id TEXT NOT NULL,
    PRIMARY KEY(memory_id, model_id)
  );

  CREATE TABLE memory_mutation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_path TEXT NOT NULL,
    mutation_type TEXT NOT NULL CHECK (mutation_type IN ('archive', 'delete', 'update', 'superseded')),
    target_memory_id INTEGER NOT NULL,
    superseded_by_id INTEGER,
    category TEXT,
    new_content TEXT,
    queued_at INTEGER NOT NULL
  );
  CREATE INDEX idx_memory_mutation_log_project ON memory_mutation_log(project_path, id);
  CREATE INDEX idx_memory_mutation_log_visibility ON memory_mutation_log(project_path, category, id, target_memory_id);
  CREATE INDEX idx_memory_mutation_log_target ON memory_mutation_log(project_path, target_memory_id, id);

  CREATE TABLE project_state (
    project_path TEXT PRIMARY KEY,
    project_memory_epoch INTEGER NOT NULL DEFAULT 0,
    project_user_profile_version INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE user_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    promoted_at INTEGER NOT NULL,
    source_candidate_ids TEXT DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    source_candidate_provenance TEXT
  );

  CREATE TABLE user_memory_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    session_id TEXT NOT NULL,
    source_compartment_start INTEGER,
    source_compartment_end INTEGER,
    created_at INTEGER NOT NULL
  );
`;
/**
 * 确保在 `dbPath` 处存在自有语料库存储。幂等、失败放行：
 * 每个非 `exists` 结果仍让调用方打开存储并遇到
 * 打开器本来也会抛出的相同拒绝。已存在的文件
 * 绝不被触碰——操作员指向的旧存储保留其形状，
 * 围栏继续守卫它。
 */
export function ensureOwnCorpusStore(dbPath) {
    try {
        const existed = existsSync(dbPath);
        if (existed && statSync(dbPath).size > 0)
            return { outcome: 'exists' };
        mkdirSync(dirname(dbPath), { recursive: true });
        const db = new DatabaseSync(dbPath);
        try {
            db.exec('PRAGMA journal_mode = WAL');
            db.exec('BEGIN');
            db.exec(SCHEMA_DDL);
            db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES(?, ?, ?)')
                .run(CORPUS_SCHEMA_VERSION, 'own-corpus init (inherited upstream v95 shape)', Date.now());
            db.exec('COMMIT');
        }
        finally {
            db.close();
        }
        return { outcome: existed ? 'repaired-empty' : 'created', detail: `v${String(CORPUS_SCHEMA_VERSION)}` };
    }
    catch (error) {
        return { outcome: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
}
