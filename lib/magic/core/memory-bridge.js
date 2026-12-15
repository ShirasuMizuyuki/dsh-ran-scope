/**
 * 项目记忆桥接层——插件自有的语料库（`memories.db`，于 2026-10-13 从旧版共享存储切换而来），由 DSH 适配器读取。
 *
 * 本模块所依据的事实（结构逐字继承自 Magic
 * Context 的 v95 存储层；现在模式归我们所有——见 corpus-store.ts）：
 *  - `memories` 没有 `harness` 列：同一台机器上的项目记忆通过语料库在
 *    会话之间共享；
 *  - `project_path` 存储的是标识（`git:<root-commit-sha>` 或
 *    `dir:<hash>`），而不是路径；旧记录可能仍保存原始路径，因此桥接层
 *    同时匹配标识与规范化路径；
 *  - 模式版本保存在 `schema_migrations` 中（lane `< 10000`）；
 *    比 `MEMORY_SCHEMA_MAX_VERSION` 更新的数据库会
 *    按失败关闭处理（不读取任何内容），而不是猜测；
 *  - 可注入的记录为 `status IN ('active','permanent')` 且未过期；
 *    域共享记录还需要 `shareable = 1`、
 *    `scope IN ('project','ecosystem','universe')`，且类别属于
 *    已激活域的 `share_categories` 允许列表；
 *  - 选择优先级为永久 → 重要性 → max(last_seen_at,
 *    verified_at) → id，并裁剪到令牌预算内。
 *
 * 写入被刻意省略：插入记忆还意味着计算
 * local-context-cost 的规范化哈希，仅在可注入集合变化时递增 `project_state.project_memory_epoch`，
 * 追加 `memory_mutation_log`，以及遵守权限守卫——这些不变量归 local-context-cost 的存储层所有。
 * 适配器只负责召回；不会另建记忆存储。
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { estimateTokens, MEMORY_VISIBILITY_SENTINEL } from "./compartments.js";
import { memoryCategoryOrder } from "./memory-categories.js";
import { scoreMemory } from "./memory-scoring.js";
import { errText } from "./types.js";
/** 本构建能够理解的语料库模式上限。自有谱系：该结构
 * 在 2026-10-13 切换时逐字继承自上游 MC 的 v95 存储（适配器
 * 不再共享 `context.db`；见 corpus-store.ts），
 * 此后每一行 `schema_migrations` 都归我们所有——高于此
 * 上限的版本只能意味着语料库比本构建更新，此时必须
 * 像以前一样隔离为只读。 */
export const MEMORY_SCHEMA_MAX_VERSION = 95;
/** MC 的终止性变更类型（`storage-memory-mutation-log.ts:9-15`）：
 * 在这些类型之后排队的 `update` 不得让该记忆复活。 */
export const TERMINAL_MUTATION_TYPES = new Set(['archive', 'delete', 'superseded']);
/** MC 的 `MAX_MEMORY_REPLACEMENT_DEPTH`——替代链遍历上限。 */
export const MAX_MEMORY_REPLACEMENT_DEPTH = 8;
/** 单次游标读取的默认页大小（真实日志包含数百行）。 */
export const DEFAULT_MUTATION_PAGE_LIMIT = 1_000;
/** 缺少 `share_categories` 时默认的域共享允许列表。 */
export const DEFAULT_SHARE_CATEGORIES = ['CONSTRAINTS'];
/** 语料库路径的直接调用方回退值（脚本、工具）。lane 自身会
 *  显式解析语料库——位于 profile 的 dataDir 中适配器存储旁边——
 *  且绝不查询此值（2026-10-13 切换：不再共享上游 MC 的
 *  `context.db`）。 */
export function defaultMemoryDbPath() {
    return join(homedir(), '.local', 'share', 'cortexkit', 'magic-context-dsh-poc', 'memories.db');
}
/** `<user-profile>` 的默认 m[0] 预算（local-context-cost 自己的数值）。 */
export const PROFILE_M0_BUDGET_TOKENS = 4000;
const SELECT_COLUMNS = 'id, project_path, category, content, importance, shareable, status, expires_at, updated_at, last_seen_at, verified_at';
/** local-context-cost 的规范化哈希空白字符集，仅用于稳定摘要。 */
export function normalizeMemoryContent(content) {
    return content.toLowerCase().replace(/\s+/g, ' ').trim();
}
/**
 * 目录标识，与 local-context-cost 的
 * `directoryFallback`（`project-identity.ts`）逐字节兼容：`path.resolve(directory)` 的 MD5
 * 截断为 12 个十六进制字符。
 *
 * 不要在这里规范化分隔符：local-context-cost 在哈希解析后的路径时
 * 保持原样，因此在 Windows 上摘要包含反斜杠。将分隔符
 * 规范化为正斜杠会悄悄孤立每个非 git
 * 项目的所有记忆（实测：`dir:1afbff92eb86` 与同一目录错误的 `dir:931289036571`）。
 */
export function directoryIdentity(directory) {
    const canonical = resolve(directory);
    return `dir:${createHash('md5').update(canonical, 'utf8').digest('hex').slice(0, 12)}`;
}
/** git 标识缓存，因为目录的根提交不会改变。 */
const gitIdentityCache = new Map();
/**
 * 对于 git 仓库内的目录，返回 `git:<root commit sha>`，与
 * local-context-cost 的主标识一致。设计上采用尽力而为：缺少 git、
 * 非仓库或空历史会返回 undefined，调用方则
 * 回退到 {@link directoryIdentity}。local-context-cost 自身会带
 * 冷却时间重试 git；适配器则将该结果缓存至进程生命周期结束。
 */
export function gitProjectIdentity(directory, timeoutMs = 3_000) {
    const key = resolve(directory);
    const cached = gitIdentityCache.get(key);
    if (cached !== undefined || gitIdentityCache.has(key))
        return cached;
    let identity;
    try {
        const result = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
            cwd: key,
            encoding: 'utf8',
            timeout: timeoutMs,
            windowsHide: true,
        });
        // 多根历史：选取字典序最小的根 sha，使
        // 标识成为根提交集合的纯函数（MC project-identity.ts）。
        const first = result.status === 0
            ? (result.stdout ?? '').split('\n').map(line => line.trim().slice(0, 64)).filter(line => /^[0-9a-f]{7,64}$/.test(line)).sort()[0]
            : undefined;
        identity = first === undefined ? undefined : `git:${first}`;
    }
    catch {
        identity = undefined;
    }
    gitIdentityCache.set(key, identity);
    return identity;
}
/** local-context-cost 会为目录使用的标识：优先 git。 */
export function resolveProjectIdentity(directory) {
    return gitProjectIdentity(directory) ?? directoryIdentity(directory);
}
/** 唯一的标识规范化器：`git:`/`dir:` 标识直接通过，任何
 * 其他字符串都按目录解析。所有调用方（会话作用域、
 * `ctx_memory` 的 `project` 参数、召回作用域）共享此拼写。 */
export function resolveIdentitySpec(spec) {
    if (spec.startsWith('git:') || spec.startsWith('dir:'))
        return spec;
    return resolveProjectIdentity(spec);
}
function identityCandidates(project) {
    if (project === undefined || project.length === 0)
        return [];
    if (project.startsWith('git:') || project.startsWith('dir:'))
        return [project];
    // 目录：按 local-context-cost 的方式解析（git 根提交，然后
    // 目录哈希），并保留原始规范化路径作为旧版候选，以
    // 覆盖身份标识取代路径之前写入的记录。
    const primary = resolveProjectIdentity(project);
    const legacy = normalize(project).replace(/\\/g, '/');
    return primary === legacy ? [primary] : [primary, legacy];
}
function priorityOf(row) {
    return [
        row.permanent ? 1 : 0,
        row.importance,
        Math.max(row.lastSeenAt, row.verifiedAt ?? 0),
        row.id,
    ];
}
function comparePriority(left, right) {
    const a = priorityOf(left);
    const b = priorityOf(right);
    for (let index = 0; index < a.length; index += 1) {
        const difference = (b[index] ?? 0) - (a[index] ?? 0);
        if (difference !== 0)
            return difference;
    }
    return 0;
}
function categoryRank(category) {
    return memoryCategoryOrder(category);
}
/** 将一条记忆渲染为基线行（带类别标签，遵循 MC 渲染顺序）。 */
export function renderMemoryLine(row) {
    const badge = row.permanent ? ', permanent' : '';
    return `- [${row.category || 'MEMORY'}${badge}] ${row.content.replace(/\s+/g, ' ').trim()}`;
}
/** 将一条 profile 记录渲染为基线行。 */
export function renderProfileLine(row) {
    return `- ${row.content.replace(/\s+/g, ' ').trim()}`;
}
/**
 * 以只读方式打开共享记忆数据库。任何不兼容情况（文件缺失、
 * 未知模式版本、缺少表）都会以显著的警告禁用召回——
 * 绝不将异常抛入回合，也绝不写入。
 */
export function openMemoryBridge(options) {
    const dbPath = options.dbPath ?? defaultMemoryDbPath();
    const unavailable = (detail) => {
        options.logger.warn(`magic-context memory bridge disabled: ${detail} (${dbPath})`);
        return {
            dbPath,
            status: { ok: false, detail },
            recall: () => undefined,
            // 没有存储就不进行空间解析：召回关闭，所有原本会使用此处的
            // 域限定读取也同样关闭。
            searchSpace: () => undefined,
            maxMemoryId: () => 0,
            mutations: () => undefined,
            maxMemoryMutationId: () => 0,
            projectMemoryEpochFingerprint: () => '',
            profileRecall: () => undefined,
            close: () => undefined,
        };
    };
    if (!existsSync(dbPath))
        return unavailable('database not found');
    let db;
    try {
        db = new DatabaseSync(dbPath, { readOnly: true });
    }
    catch (error) {
        return unavailable(`cannot open (${errText(error)})`);
    }
    try {
        const versionRow = db.prepare('SELECT MAX(version) AS version FROM schema_migrations WHERE version < 10000').get();
        const schemaVersion = versionRow?.version ?? undefined;
        if (schemaVersion === undefined || schemaVersion === null) {
            db.close();
            return unavailable('schema_migrations carries no recognized version');
        }
        if (schemaVersion > MEMORY_SCHEMA_MAX_VERSION) {
            db.close();
            return unavailable(`schema v${String(schemaVersion)} is newer than the adapter understands (v${String(MEMORY_SCHEMA_MAX_VERSION)})`);
        }
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get();
        if (table === undefined) {
            db.close();
            return unavailable('memories table missing');
        }
        const columns = new Set(db.prepare('PRAGMA table_info(memories)').all().map(row => row.name));
        for (const required of ['id', 'project_path', 'category', 'content', 'status', 'updated_at']) {
            if (!columns.has(required)) {
                db.close();
                return unavailable(`memories.${required} missing (older schema than expected)`);
            }
        }
        const selfStatement = db.prepare(`SELECT ${SELECT_COLUMNS} FROM memories
       WHERE project_path = ?
         AND status IN ('active','permanent')
         AND (expires_at IS NULL OR expires_at > ?)`);
        const foreignStatement = db.prepare(`SELECT ${SELECT_COLUMNS} FROM memories
       WHERE project_path = ?
         AND status IN ('active','permanent')
         AND (expires_at IS NULL OR expires_at > ?)
         AND shareable = 1
         AND scope IN ('project','ecosystem','universe')`);
        // B1：水位线是经可见性限定的最大值——已过期/已归档
        // 记录和非共享的对等记录落在水位线上方时，绝不能强制进行硬重建
        //（MC 冻结的是可见池上的最大值，而不是整张表）。
        const maxIdStatement = db.prepare(`SELECT MAX(id) AS id FROM memories WHERE project_path = ?`
            + ` AND status IN ('active','permanent') AND (expires_at IS NULL OR expires_at > ?)`);
        /** WP3：激活函数（见 MemoryBridgeOptions.domainResolver）。 */
        const peersFor = (identities) => {
            const resolve = options.domainResolver;
            if (resolve === undefined)
                return { members: [], peers: [] };
            const domains = [];
            let answered = false;
            for (const identity of identities) {
                const answer = resolve(identity);
                if (answer === undefined)
                    continue;
                answered = true;
                for (const domain of answer) {
                    if (!domains.some(existing => existing.identity === domain.identity))
                        domains.push(domain);
                }
            }
            // 尚无任何域拥有此标识：没有对等方。旧版回退到
            // 共享存储 `workspaces` 成员关系的做法，已随 2026-10-13
            // 语料库切换而终止——自有语料库不包含 workspace 表，且
            // 跨项目共享完全由域驱动。
            if (!answered)
                return { members: [], peers: [] };
            const members = domains.map(domain => domain.identity).filter(identity => !identities.includes(identity));
            if (members.length === 0)
                return { members: [], peers: [] };
            // SQL 过滤是单个 `category IN (...)`，因此实际
            // 允许列表是各已激活域允许列表的并集。这不会扩大
            // 某个域被允许共享的范围，因为发布时会预先按
            // 该域自己的允许列表检查类别（core/global-domains）。
            const categories = [...new Set(domains.flatMap(domain => [...domain.shareCategories]))]
                .sort((left, right) => left.localeCompare(right));
            return {
                domains: domains.map(domain => domain.identity).join('+'),
                members,
                shareCategories: categories,
                peers: domains,
            };
        };
        // WP8：用户 profile。`user_memories` 是可选的（旧契约缺少
        // 此表），其时间戳列会经过探测而非假定，因此模式
        // 漂移只会降级为“无 profile”，而不会拖垮召回路径。
        let profileStatement;
        if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_memories'").get() !== undefined) {
            const profileColumns = new Set(db.prepare('PRAGMA table_info(user_memories)').all().map(row => row.name));
            if (profileColumns.has('id') && profileColumns.has('content') && profileColumns.has('status')) {
                const promoted = profileColumns.has('promoted_at')
                    ? 'promoted_at'
                    : profileColumns.has('created_at') ? 'created_at' : 'id';
                const updated = profileColumns.has('updated_at') ? 'updated_at' : promoted;
                profileStatement = db.prepare('SELECT id, content, ' + promoted + ' AS promoted_at, ' + updated + ' AS updated_at '
                    + "FROM user_memories WHERE status = 'active' ORDER BY " + promoted + ' ASC, id ASC');
            }
        }
        const toRow = (row) => ({ id: row.id,
            projectPath: row.project_path,
            category: row.category ?? '',
            content: row.content,
            importance: row.importance ?? 50,
            shareable: row.shareable === 1,
            permanent: row.status === 'permanent',
            updatedAt: row.updated_at,
            lastSeenAt: row.last_seen_at ?? row.updated_at,
            ...row.verified_at === null ? {} : { verifiedAt: row.verified_at },
        });
        const maxFor = (identities, now) => {
            let highest = 0;
            for (const identity of identities) {
                const row = maxIdStatement.get(identity, now);
                if (row?.id != null && row.id > highest)
                    highest = row.id;
            }
            return highest;
        };
        /** B1：对等方侧最大值带有共享过滤（shareable + scope +
         *  类别允许列表）——位于水位线上方的隐藏对等记录并不
         *  算“可见”，冻结它只会产生一条虚幻的 m[1] 行。 */
        const maxForeignId = (peerIdentities, categories, now) => {
            if (peerIdentities.length === 0 || categories.length === 0)
                return 0;
            const placeholders = peerIdentities.map(() => '?').join(', ');
            const categoryPlaceholders = categories.map(() => '?').join(', ');
            const row = db.prepare(`SELECT MAX(id) AS id FROM memories WHERE project_path IN (${placeholders})`
                + ` AND status IN ('active','permanent') AND (expires_at IS NULL OR expires_at > ?)`
                + ` AND shareable = 1 AND scope IN ('project','ecosystem','universe')`
                + ` AND category IN (${categoryPlaceholders})`).get(...peerIdentities, now, ...categories);
            return row?.id ?? 0;
        };
        /** 可见池上的水位线最大值：自有记录（符合条件）加对等
         *  记录（符合条件且已共享）。 */
        const maxVisibleId = (ownIdentities, peerIdentities, categories, now) => Math.max(maxFor(ownIdentities, now), maxForeignId(peerIdentities, categories, now));
        // ── 非增量变更通道（`memory_mutation_log`，契约 §6） ────
        // 以下内容严格只读。两张表都会经过探测，因为
        // 较旧的模式（或合成夹具）可能缺少它们：缺少表
        // 就意味着“没有增量”，绝不代表失败。可选的
        // `memories` 列也是如此——该通道绝不能拖垮召回路径。
        const memoryColumnNames = new Set(db.prepare('PRAGMA table_info(memories)').all().map(row => row.name));
        const memoryColumn = (name) => memoryColumnNames.has(name) ? name : `NULL AS ${name}`;
        let hasMutationLog = false;
        let mutationStatement;
        let mutationMaxStatement;
        let epochStatement;
        let mutationMemoryStatement;
        try {
            hasMutationLog = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_mutation_log'").get() !== undefined;
            const hasProjectState = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_state'").get() !== undefined;
            const MUTATION_COLUMNS = 'id, project_path, mutation_type, target_memory_id, superseded_by_id, category, new_content, queued_at';
            mutationStatement = hasMutationLog
                ? db.prepare(`SELECT ${MUTATION_COLUMNS} FROM memory_mutation_log
            WHERE project_path = ? AND id > ? ORDER BY id ASC LIMIT ?`)
                : undefined;
            mutationMaxStatement = hasMutationLog
                ? db.prepare('SELECT MAX(id) AS id FROM memory_mutation_log WHERE project_path = ?')
                : undefined;
            epochStatement = hasProjectState
                ? db.prepare('SELECT project_memory_epoch AS epoch FROM project_state WHERE project_path = ?')
                : undefined;
            // 变更载荷会针对*实时*记忆记录解析：MC
            // 会为 `update` 重新读取目标（较晚的写入才是事实），并遍历
            // `superseded_by_memory_id` 到最终替代项（§6.3-§6.4）。
            mutationMemoryStatement = db.prepare(`SELECT id, project_path, category, content, ${memoryColumn('scope')}, ${memoryColumn('shareable')}, `
                + `status, ${memoryColumn('expires_at')}, ${memoryColumn('superseded_by_memory_id')} `
                + 'FROM memories WHERE id = ?');
        }
        catch (error) {
            mutationStatement = undefined;
            mutationMaxStatement = undefined;
            epochStatement = undefined;
            mutationMemoryStatement = undefined;
            options.logger.warn('magic-context memory mutation lane disabled: '
                + `${errText(error)} (${dbPath})`);
        }
        const epochOf = (identity) => {
            if (epochStatement === undefined)
                return 0;
            const row = epochStatement.get(identity);
            return row?.epoch ?? 0;
        };
        /**
         * 基线的纪元标识。仅凭一个纪元整数还不够：
         * 域成员关系变化会移动某个*对等方*的纪元，而 MC 会比较
         * 一个对所有成员纪元做哈希的指纹（`workspaces.ts:312-334`）。
         */
        const epochFingerprint = (identities) => {
            const pairs = [...new Set(identities)].sort().map(identity => `${identity}:${String(epochOf(identity))}`);
            return createHash('sha1').update(pairs.join('|')).digest('hex').slice(0, 16);
        };
        const maxMutationFor = (identities) => {
            if (mutationMaxStatement === undefined)
                return 0;
            let highest = 0;
            for (const identity of identities) {
                const row = mutationMaxStatement.get(identity);
                if (row?.id != null && row.id > highest)
                    highest = row.id;
            }
            return highest;
        };
        /**
         * MC 的 `coalesceMutations`（`storage-memory-mutation-log.ts:144-229`）：
         * 每个目标记忆一行，且终止状态优先于较晚的非终止状态，
         * 因此在 `archive`/`delete`/`superseded` 之后排队的 `update`
         * 无法让记忆复活。输入按从旧到新到达。
         */
        const coalesceMutations = (rows) => {
            const byTarget = new Map();
            for (const row of rows) {
                const selected = byTarget.get(row.targetMemoryId);
                if (selected === undefined) {
                    byTarget.set(row.targetMemoryId, row);
                    continue;
                }
                if (TERMINAL_MUTATION_TYPES.has(selected.mutationType)
                    && !TERMINAL_MUTATION_TYPES.has(row.mutationType))
                    continue;
                byTarget.set(row.targetMemoryId, row);
            }
            return [...byTarget.values()].sort((left, right) => left.id - right.id);
        };
        const eligibleRow = (row, now) => (row.status === 'active' || row.status === 'permanent')
            && (row.expires_at === null || row.expires_at > now);
        /** 自有记录始终归我们；对等方记录仅在其共享到这里时可见。 */
        const visibleRow = (row, identities, shared) => identities.includes(row.project_path)
            || (row.shareable === 1
                && row.scope !== null
                && ['project', 'ecosystem', 'universe'].includes(row.scope)
                && row.category !== null
                && shared.has(row.category));
        /**
         * 沿 `superseded_by_memory_id` 走到最终替代项（§6.3 步骤 4），
         * 以 MC 的深度上限为界。当链断裂、
         * 成环、过深，或替代项当前不符合条件/不可见时返回 undefined——
         * 调用方随后把 `<superseded .../>` 降级为 `<removed .../>`。
         */
        const resolveReplacement = (startId, identities, shared, now) => {
            let current = startId;
            const visited = new Set();
            for (let depth = 0; depth < MAX_MEMORY_REPLACEMENT_DEPTH; depth += 1) {
                if (current === undefined || visited.has(current) || mutationMemoryStatement === undefined)
                    return undefined;
                visited.add(current);
                const row = mutationMemoryStatement.get(current);
                if (row === undefined)
                    return undefined;
                if (!eligibleRow(row, now) || !visibleRow(row, identities, shared))
                    return undefined;
                const next = row.superseded_by_memory_id;
                if (next === null || next === undefined)
                    return row;
                current = next;
            }
            return undefined;
        };
        const toMutationRow = (raw) => ({
            id: raw.id,
            projectPath: raw.project_path,
            mutationType: raw.mutation_type,
            targetMemoryId: raw.target_memory_id,
            ...raw.superseded_by_id === null ? {} : { supersededById: raw.superseded_by_id },
            ...raw.category === null ? {} : { category: raw.category },
            ...raw.new_content === null ? {} : { newContent: raw.new_content },
            queuedAt: raw.queued_at,
        });
        /** 将合并后的记录折叠为 `<memory-updates>` 渲染的值对象。 */
        const toUpdateLine = (row, identities, shared, now) => {
            const target = mutationMemoryStatement?.get(row.targetMemoryId);
            const realCategory = row.category !== undefined && row.category.length > 0
                && row.category !== MEMORY_VISIBILITY_SENTINEL
                ? row.category
                : target?.category ?? undefined;
            // 只有对等方变更的类别与我们共享时才会渲染。
            if (!identities.includes(row.projectPath)
                && !(realCategory !== undefined && shared.has(realCategory)))
                return undefined;
            const base = {
                id: row.id,
                targetMemoryId: row.targetMemoryId,
                mutationType: row.mutationType,
                ...realCategory === undefined ? {} : { category: realCategory },
            };
            if (row.mutationType === 'superseded') {
                const replacement = resolveReplacement(row.supersededById, identities, shared, now);
                return {
                    ...base,
                    ...row.supersededById === undefined ? {} : { supersededById: row.supersededById },
                    replacementResolvable: replacement !== undefined,
                };
            }
            if (row.mutationType !== 'update')
                return base;
            // MC 会为更新载荷重新读取实时记录；`new_content` 是
            // 排队时的快照，也是记录已消失时的回退值。
            const content = target?.content ?? row.newContent;
            if (content === undefined || content.length === 0)
                return base;
            return { ...base, content };
        };
        const readMutations = (request) => {
            try {
                const identities = identityCandidates(request.project);
                const auto = peersFor(identities);
                const peers = request.domainProjects ?? auto.members;
                const peerIdentities = peers.flatMap(candidate => identityCandidates(candidate));
                const allIdentities = [...identities, ...peerIdentities];
                const shared = new Set(request.shareCategories ?? auto.shareCategories ?? DEFAULT_SHARE_CATEGORIES);
                const limit = Math.max(1, Math.floor(request.limit ?? DEFAULT_MUTATION_PAGE_LIMIT));
                const fingerprint = epochFingerprint(allIdentities);
                const raw = [];
                const seenIds = new Set();
                for (const identity of allIdentities) {
                    if (mutationStatement === undefined)
                        break;
                    // 使用 `limit + 1`，让截断的页可被检测，而不是靠猜。
                    const page = mutationStatement.all(identity, request.afterId, limit + 1);
                    for (const item of page) {
                        if (seenIds.has(item.id))
                            continue;
                        seenIds.add(item.id);
                        raw.push(toMutationRow(item));
                    }
                }
                const ordered = raw.sort((left, right) => left.id - right.id);
                const hasMore = ordered.length > limit;
                const page = hasMore ? ordered.slice(0, limit) : ordered;
                const cursor = page.length === 0
                    ? request.afterId
                    : Math.max(request.afterId, page[page.length - 1].id);
                const coalesced = coalesceMutations(page);
                const updates = coalesced
                    .map(row => toUpdateLine(row, identities, shared, request.now))
                    .filter((line) => line !== undefined);
                return {
                    updates,
                    rows: coalesced,
                    cursor,
                    currentCursor: maxMutationFor(allIdentities),
                    projectEpochFingerprint: fingerprint,
                    projectEpoch: identities[0] === undefined ? 0 : epochOf(identities[0]),
                    hasMore,
                    ...identities[0] === undefined ? {} : { identity: identities[0] },
                    members: peers,
                };
            }
            catch (error) {
                options.logger.warn(`magic-context memory mutation read failed (continuing without deltas): `
                    + `${errText(error)}`);
                return undefined;
            }
        };
        return {
            dbPath,
            status: { ok: true, schemaVersion },
            searchSpace: (project) => {
                try {
                    const identities = identityCandidates(project);
                    if (identities.length === 0)
                        return undefined;
                    const auto = peersFor(identities);
                    const foreignIdentities = auto.members.flatMap(candidate => identityCandidates(candidate));
                    return {
                        identity: identities[0],
                        ownIdentities: identities,
                        foreignIdentities,
                        members: auto.members,
                        ...auto.domains === undefined ? {} : { domains: auto.domains },
                        ...auto.shareCategories === undefined ? {} : { shareCategories: auto.shareCategories },
                    };
                }
                catch {
                    return undefined;
                }
            },
            maxMemoryId: (project) => {
                try {
                    const identities = identityCandidates(project);
                    const auto = peersFor(identities);
                    const peerIdentities = auto.members.flatMap(candidate => identityCandidates(candidate));
                    return maxVisibleId(identities, peerIdentities, auto.shareCategories ?? DEFAULT_SHARE_CATEGORIES, Date.now());
                }
                catch {
                    return 0;
                }
            },
            maxMemoryMutationId: (project) => {
                try {
                    const identities = identityCandidates(project);
                    const peers = peersFor(identities).members.flatMap(candidate => identityCandidates(candidate));
                    return maxMutationFor([...identities, ...peers]);
                }
                catch {
                    return 0;
                }
            },
            projectMemoryEpochFingerprint: (project) => {
                try {
                    const identities = identityCandidates(project);
                    const peers = peersFor(identities).members.flatMap(candidate => identityCandidates(candidate));
                    return epochFingerprint([...identities, ...peers]);
                }
                catch {
                    return '';
                }
            },
            mutations: readMutations,
            profileRecall: (request) => {
                try {
                    if (profileStatement === undefined)
                        return undefined;
                    const rows = profileStatement.all().map(row => ({
                        id: row.id,
                        content: row.content,
                        promotedAt: row.promoted_at ?? row.id,
                        updatedAt: row.updated_at ?? row.promoted_at ?? row.id,
                    }));
                    if (rows.length === 0)
                        return undefined;
                    const budget = request.budgetTokens ?? PROFILE_M0_BUDGET_TOKENS;
                    const watermark = request.maxId;
                    const pool = watermark === undefined ? rows : rows.filter(row => row.id <= watermark);
                    const additions = watermark === undefined ? [] : rows.filter(row => row.id > watermark);
                    const pick = (candidates, tokens) => {
                        const selected = [];
                        let used = 0;
                        for (const row of candidates) {
                            const cost = estimateTokens(renderProfileLine(row));
                            // `continue` 而非 `break`：一个昂贵的条目不能遮住
                            // 它后面更便宜的条目（记忆选择器遵循同一条规则）。
                            if (used + cost > tokens)
                                continue;
                            used += cost;
                            selected.push(row);
                        }
                        return selected;
                    };
                    const selectedPool = pick(pool, budget);
                    const selectedDelta = pick(additions, Math.max(1, Math.floor(budget * 0.25)));
                    if (selectedPool.length === 0 && selectedDelta.length === 0 && rows.length === 0)
                        return undefined;
                    const digestOf = (list) => createHash('sha1').update(list.map(row => `${String(row.id)}:${String(row.updatedAt)}`).join('|')).digest('hex');
                    return {
                        rows: selectedPool,
                        lines: selectedPool.map(renderProfileLine),
                        digest: digestOf(pool),
                        foldDigest: digestOf(rows),
                        newRows: selectedDelta,
                        newLines: selectedDelta.map(renderProfileLine),
                        currentMaxId: rows.reduce((max, row) => Math.max(max, row.id), 0),
                    };
                }
                catch (error) {
                    options.logger.warn(`magic-context profile read failed (continuing without it): ${errText(error)}`);
                    return undefined;
                }
            },
            recall: (request) => {
                try {
                    // B3（MC single_store_reads）：使用一个延迟读事务，让
                    // 池查询、最大值和水位线观察到同一快照——
                    // 语句之间的并发写入不能撕裂摘要。
                    db.exec('BEGIN');
                    try {
                        const identities = identityCandidates(request.project);
                        const auto = peersFor(identities);
                        const rows = [];
                        const seen = new Set();
                        for (const identity of identities) {
                            for (const raw of selfStatement.all(identity, request.now)) {
                                const row = toRow(raw);
                                if (!seen.has(row.id)) {
                                    seen.add(row.id);
                                    rows.push(row);
                                }
                            }
                        }
                        const shared = new Set(request.shareCategories ?? auto.shareCategories ?? DEFAULT_SHARE_CATEGORIES);
                        const peers = request.domainProjects ?? auto.members;
                        const peerIdentities = peers.flatMap(candidate => identityCandidates(candidate));
                        for (const identity of peerIdentities) {
                            for (const raw of foreignStatement.all(identity, request.now)) {
                                const row = toRow(raw);
                                if (seen.has(row.id))
                                    continue;
                                if (identities.includes(row.projectPath))
                                    continue;
                                if (!shared.has(row.category))
                                    continue;
                                seen.add(row.id);
                                rows.push(row);
                            }
                        }
                        const context = {
                            ...identities[0] === undefined ? {} : { identity: identities[0] },
                            ...auto.domains === undefined ? {} : { domains: auto.domains },
                            members: peers,
                        };
                        if (rows.length === 0)
                            return undefined;
                        const needle = request.query?.trim().toLowerCase();
                        const filtered = needle === undefined || needle.length === 0
                            ? rows
                            : rows.filter(row => row.content.toLowerCase().includes(needle) || row.category.toLowerCase().includes(needle));
                        if (filtered.length === 0)
                            return undefined;
                        // S(t) 衰减评分（模式 v7）：退役记录会退出
                        // 注入池，但保留在 eligibleIds 中——仍可搜索，且
                        // 指向它们的 `<memory-updates>` 指针仍可解析。选择器
                        // 偏好更热的记录（分数降序，MC 优先级作为并列决胜项）；
                        // 下方的渲染顺序仍是 MC 的类别顺序，因此注入
                        // 块读起来仍像 OpenCode/Pi 块。
                        const scoring = request.scoring;
                        const scoringActive = scoring !== undefined && scoring.config.enabled;
                        const retiredIds = new Set();
                        const scoreOf = (row) => {
                            if (scoring === undefined)
                                return 0;
                            const stat = scoring.statsById.get(row.id);
                            return scoreMemory({
                                importance: row.importance,
                                category: row.category,
                                hits: stat?.hits ?? 0,
                                ...stat?.lastHitAt === undefined ? {} : { lastHitAt: stat.lastHitAt },
                            }, scoring.config, request.now);
                        };
                        if (scoringActive && scoring !== undefined) {
                            for (const row of filtered) {
                                const stat = scoring.statsById.get(row.id);
                                if (stat?.localArchived === true || scoreOf(row) < scoring.config.archiveThreshold) {
                                    retiredIds.add(row.id);
                                }
                            }
                        }
                        // 增量通道：高于已存储水位线的记录是会话内的
                        // 新增项，渲染到 m[1] 中，因此绝不会扰动下方 m[0] 池
                        // 摘要（local-context-cost 的 maxMemoryId 契约）。
                        const watermark = request.maxMemoryId;
                        const pool = watermark === undefined ? filtered : filtered.filter(row => row.id <= watermark);
                        const additions = watermark === undefined ? [] : filtered.filter(row => row.id > watermark);
                        const pick = (candidates, budgetTokens) => {
                            // 优先级顺序决定预算（启用衰减评分时先按 S(t) 分数降序，
                            // MC 优先级为并列决胜项）；渲染
                            // 顺序是 MC 的类别顺序，因此注入块读起来像
                            // OpenCode/Pi 块。
                            const usable = scoringActive
                                ? candidates.filter(row => !retiredIds.has(row.id))
                                : candidates;
                            const selected = [];
                            let used = 0;
                            const ranked = scoringActive
                                ? [...usable].sort((left, right) => scoreOf(right) - scoreOf(left) || comparePriority(left, right))
                                : [...usable].sort(comparePriority);
                            for (const row of ranked) {
                                if (selected.length >= request.limit)
                                    break;
                                const cost = estimateTokens(renderMemoryLine(row));
                                if (used + cost > budgetTokens)
                                    continue;
                                used += cost;
                                selected.push(row);
                            }
                            return selected;
                        };
                        const poolSelected = pick(pool, request.budgetTokens);
                        // MC 将新增项预算设为记忆注入预算的 25%。
                        const deltaSelected = pick(additions, Math.max(1, Math.floor(request.budgetTokens * 0.25)));
                        if (poolSelected.length === 0 && deltaSelected.length === 0)
                            return undefined;
                        const order = (selected) => [...selected].sort((left, right) => categoryRank(left.category) - categoryRank(right.category) || right.updatedAt - left.updatedAt);
                        const orderedPool = order(poolSelected);
                        const orderedAdditions = order(deltaSelected);
                        // 摘要只覆盖 m[0] 池：新记忆不得使缓存失效。
                        const digest = createHash('sha1')
                            .update(orderedPool.map(row => `${String(row.id)}:${String(row.updatedAt)}`).join('|'))
                            .digest('hex');
                        // B1：经可见性限定的最大值（自有符合项 + 对等符合并共享项）。
                        const currentMaxMemoryId = maxVisibleId(identities, peerIdentities, [...shared], request.now);
                        return {
                            rows: orderedPool,
                            lines: orderedPool.map(renderMemoryLine),
                            digest,
                            newRows: orderedAdditions,
                            newLines: orderedAdditions.map(renderMemoryLine),
                            currentMaxMemoryId,
                            eligibleIds: rows.map(row => row.id),
                            eligibleRows: rows,
                            ...context,
                        };
                    }
                    finally {
                        // COMMIT 结束读快照；主体失败会使事务
                        // 中止，END 成为空操作（只读——无内容需要回滚）。
                        try {
                            db.exec('COMMIT');
                        }
                        catch {
                            /* 已中止的事务 */
                        }
                    }
                }
                catch (error) {
                    options.logger.warn(`magic-context memory recall failed (continuing without memories): ${errText(error)}`);
                    return undefined;
                }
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
