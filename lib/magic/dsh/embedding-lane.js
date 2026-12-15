/**
 * T20：embedding 通道——provider 选择、probe 缓存、重建状态以及
 * 插件拥有的 `/mc-embedding` 路由。
 *
 * 该通道有意是唯一知道“目标向量
 * 空间”的地方。搜索和回填都询问它；它们从不根据行数推断空间。
 * 远程空间带命名空间（`embedding-remote:…`），且只有在显式
 * armed `start` 之后才可查询或写入。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { liveBoolean } from "./volatile.js";
import { EmbeddingRemoteError, apiKeyOf, embedRemoteBatch, endpointWarning, keyFingerprint, isRemoteModelId, keyPresent, listRemoteModels, probeRemoteEmbedding, remoteIdentityHash, resolveEmbeddingConfig, } from "../core/embedding-remote.js";
import { defaultEmbeddingCacheDir, embeddingIdentityHash, openLocalEmbedder, } from "../core/embedding-local.js";
import { measureTargetCoverage, measureVectorLane } from "../core/vector-lane.js";
/**
 * 权威动作门控（T23）。浏览器保留其呈现
 * 门控，但原生面板或直接 HTTP 调用方不得绕过
 * 它们：memory 关闭、键已配置但缺失、目标未探测、
 * 语料为空以及重建运行中/已暂停，都在此处判定为拒绝。
 *
 * `rebuilt` 是当前目标的 armed 重建状态，而非
 * 呈现名称：当权威重建已在运行且覆盖行为零时，
 * `deriveState` 报告 `remote-target-missing`，因此只使用
 * `status.state` 会错误地在那里允许 models/probes，并让 Pause 显示
 * `not-running`。
 *
 * 返回稳定的错误码，或动作可继续时返回 `undefined`。
 * 纯函数且可由服务端导入，因此通道与其 spec 共用同一矩阵。
 */
export function embeddingActionRefusal(action, status, rebuilt = null) {
    if (status.provider !== 'openai-compatible')
        return 'not-remote';
    if (!status.memoryEnabled)
        return 'memory-disabled';
    const keyMissing = status.keyEnv !== '' && !status.keyPresent;
    if (action === 'models' || action === 'probe') {
        if (rebuilt?.state === 'running' || rebuilt?.state === 'paused')
            return 'busy';
        if (status.endpoint === '')
            return 'endpoint-required';
        if (action === 'probe' && status.model.trim() === '')
            return 'model-required';
        if (keyMissing)
            return 'missing-key';
        return undefined;
    }
    if (action === 'start') {
        if (status.model.trim() === '')
            return 'model-required';
        if (keyMissing)
            return 'missing-key';
        if (status.state === 'remote-unprobed')
            return 'probe-required';
        if (rebuilt?.state === 'running')
            return 'already-running';
        if (rebuilt?.state === 'paused')
            return 'paused';
        if (status.state === 'remote-ready')
            return 'already-complete';
        // Coverage 必须存在且非空，但 `covered` 可以合理地
        // 在此为零：Start 正是开始覆盖该目标的动作。
        if (status.coverage === null || status.coverage.total === 0)
            return 'coverage-missing';
        // 与 Web 门控匹配：失败的 probe/models 调用会让通道处于
        // `remote-error`，用户必须再次测试后才能 arm。
        if (status.state !== 'remote-configured-not-started')
            return 'not-ready';
        return undefined;
    }
    if (action === 'pause') {
        if (rebuilt?.state === 'paused')
            return 'already-paused';
        return rebuilt?.state === 'running' ? undefined : 'not-running';
    }
    if (action === 'resume')
        return rebuilt?.state === 'paused' ? undefined : 'not-paused';
    return undefined;
}
const isAborted = (signal) => signal?.aborted === true;
const CACHE_FILE = 'embedding-cache.json';
const REBUILD_FILE = 'embedding-rebuild.json';
const MODEL_CACHE_MS = 15 * 60_000;
export function openEmbeddingLane(deps) {
    const env = deps.env ?? process.env;
    const now = deps.now ?? Date.now;
    const cachePath = join(deps.dataDir, CACHE_FILE);
    const statePath = join(deps.dataDir, REBUILD_FILE);
    let local;
    let lastError;
    let rollbackLocal = false;
    let modelCache;
    let runner;
    /**
     * 当前引用的最后一次凭据存储读取。Status 和
     * 同步身份检查使用该缓存；每个异步动作都会先刷新它
     *，因此轮换的 key 无需重启即可用于下一个请求。
     */
    let credentialValue;
    let credentialConfigured = false;
    let credentialSource;
    const resolved = () => resolveEmbeddingConfig(deps.config, env);
    const remote = () => resolved().remote;
    const refreshCredentials = async () => {
        const rem = remote();
        const ref = rem.apiKeyEnv;
        if (ref === '' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
            credentialValue = undefined;
            credentialConfigured = false;
            credentialSource = undefined;
            return;
        }
        let provider;
        try {
            provider = deps.credentials?.();
        }
        catch {
            provider = undefined;
        }
        if (provider === undefined) {
            credentialValue = undefined;
            credentialConfigured = false;
            credentialSource = undefined;
            return;
        }
        try {
            const described = await provider.describe(ref);
            credentialConfigured = described.configured === true;
            credentialSource = described.source;
            if (!credentialConfigured) {
                credentialValue = undefined;
                return;
            }
            const hit = await provider.resolve(ref);
            credentialValue = hit !== undefined && hit.value !== '' ? hit.value : undefined;
        }
        catch {
            credentialValue = undefined;
            credentialConfigured = false;
            credentialSource = undefined;
        }
    };
    const validKeyEnv = (value) => value === '' || /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
    const keyState = (rem) => {
        if (rem.apiKey.trim() !== '')
            return { present: true, source: 'literal' };
        // 空引用是自定义端点的无认证模式。它不得
        // 借用先前引用的缓存凭据，并且必须
        // 与 `apiKeyOf`/`keyPresent`（报告为缺失）一致，以便缓存键和
        // 身份在字段被清空时不会翻转。
        if (rem.apiKeyEnv === '')
            return { present: false, source: 'none' };
        if (!validKeyEnv(rem.apiKeyEnv))
            return { present: false, source: 'none' };
        if (credentialValue !== undefined)
            return { present: true, source: 'credential' };
        try {
            const value = env[rem.apiKeyEnv];
            return value === undefined || value === ''
                ? { present: false, source: 'none' }
                : { present: true, source: 'environment' };
        }
        catch {
            return { present: false, source: 'none' };
        }
    };
    const safeKeyEnv = (rem) => validKeyEnv(rem.apiKeyEnv) ? rem.apiKeyEnv : '';
    const readJsonFile = (path) => {
        try {
            if (!existsSync(path))
                return undefined;
            return JSON.parse(readFileSync(path, 'utf8'));
        }
        catch {
            return undefined;
        }
    };
    const writeJsonFile = (path, value) => {
        try {
            mkdirSync(dirname(path), { recursive: true });
            const temp = `${path}.${String(process.pid)}.${String(now())}.tmp`;
            writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
            renameSync(temp, path);
            return true;
        }
        catch (error) {
            deps.logger.warn(`embedding state write failed: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    };
    const cacheKeyOf = (rem) => [
        rem.endpoint,
        rem.preset,
        rem.authHeader,
        rem.model,
        String(rem.dimensions),
        keyState(rem).present ? 'key' : 'nokey',
    ].join('|');
    /** 一个 ENTRY 的缓存键（而非当前配置的）。 */
    const entryKey = (entry) => [
        entry.endpoint,
        entry.preset,
        entry.authHeader,
        entry.model,
        String(entry.dimensionsOverride),
        entry.keyPresent ? 'key' : 'nokey',
    ].join('|');
    /** probe 目标加上内存中的密钥指纹：一次完成的 probe
     * 只属于这个元组，绝不属于之后配置所说的任何内容。 */
    const targetFingerprint = () => {
        const cfg = resolved();
        if (cfg.provider !== 'openai-compatible')
            return cfg.provider;
        let fingerprint = 'invalid-key-env';
        try {
            fingerprint = keyFingerprint(cfg.remote, env, credentialValue);
        }
        catch {
            // 无效的环境变量名是其独立目标：绝不让比较
            // 本身在 catch 路径中抛出。
        }
        return `${cacheKeyOf(cfg.remote)}|${fingerprint}`;
    };
    const readCache = () => {
        const raw = readJsonFile(cachePath);
        if (raw === undefined || !Array.isArray(raw.entries))
            return undefined;
        const rem = remote();
        const wanted = cacheKeyOf(rem);
        for (const entry of raw.entries) {
            if (entry === null || typeof entry !== 'object')
                continue;
            const row = entry;
            if (typeof row.endpoint !== 'string' || typeof row.model !== 'string' || typeof row.dims !== 'number')
                continue;
            const candidate = {
                endpoint: row.endpoint,
                preset: typeof row.preset === 'string' ? row.preset : 'custom',
                authHeader: typeof row.authHeader === 'string' ? row.authHeader : 'authorization',
                model: row.model,
                dimensionsOverride: typeof row.dimensionsOverride === 'number' ? row.dimensionsOverride : 0,
                keyPresent: row.keyPresent === true,
                dims: row.dims,
                probedAt: typeof row.probedAt === 'number' ? row.probedAt : 0,
            };
            if (entryKey(candidate) === wanted && Number.isFinite(candidate.dims) && candidate.dims > 0)
                return candidate;
        }
        return undefined;
    };
    const writeCache = (entry) => {
        const raw = readJsonFile(cachePath);
        const entries = raw !== undefined && Array.isArray(raw.entries) ? raw.entries : [];
        // 仅驱逐本次写入所替换的条目——依据 CAPTURED
        // 条目，而非较慢请求可能已竞速改变的配置。在这里
        // 使用当前配置会让旧 probe 驱逐新目标的缓存。
        const key = entryKey(entry);
        const kept = entries.filter((candidate) => {
            if (candidate === null || typeof candidate !== 'object')
                return false;
            const row = candidate;
            return [
                String(row.endpoint ?? ''),
                String(row.preset ?? ''),
                String(row.authHeader ?? ''),
                String(row.model ?? ''),
                String(row.dimensionsOverride ?? 0),
                row.keyPresent === true ? 'key' : 'nokey',
            ].join('|') !== key;
        });
        return writeJsonFile(cachePath, { version: 1, entries: [...kept, entry] });
    };
    const clearCache = () => {
        try {
            if (existsSync(cachePath))
                rmSync(cachePath, { force: true });
        }
        catch {
            /* 尽力而为 */
        }
    };
    let warnedMalformedState = false;
    const readState = () => {
        const raw = readJsonFile(statePath);
        if (raw === undefined) {
            if (existsSync(statePath) && !warnedMalformedState) {
                warnedMalformedState = true;
                deps.logger.warn('embedding rebuild state is unreadable; treating it as absent');
            }
            return undefined;
        }
        if (raw.version !== 1
            || typeof raw.targetIdentity !== 'string'
            || (raw.state !== 'running' && raw.state !== 'paused' && raw.state !== 'complete')) {
            if (!warnedMalformedState) {
                warnedMalformedState = true;
                deps.logger.warn('embedding rebuild state is malformed; treating it as absent');
            }
            return undefined;
        }
        return {
            version: 1,
            targetIdentity: raw.targetIdentity,
            state: raw.state,
            armedAt: typeof raw.armedAt === 'number' ? raw.armedAt : 0,
            startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
            updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
            processed: typeof raw.processed === 'number' ? raw.processed : 0,
            total: typeof raw.total === 'number' ? raw.total : 0,
            failures: typeof raw.failures === 'number' ? raw.failures : 0,
        };
    };
    const writeState = (state) => writeJsonFile(statePath, state);
    const disarm = () => {
        try {
            if (existsSync(statePath))
                rmSync(statePath, { force: true });
            rollbackLocal = true;
            return { ok: true };
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : 'disarm-failed' };
        }
    };
    const identity = () => {
        if (resolved().provider !== 'openai-compatible')
            return null;
        const entry = readCache();
        if (entry === undefined)
            return null;
        return remoteIdentityHash(remote(), entry.dims, env, credentialValue);
    };
    const coverage = (target) => {
        if (target === null)
            return null;
        try {
            return measureTargetCoverage(deps.corpusDbPath, target, { includePermanent: true }) ?? null;
        }
        catch {
            return null;
        }
    };
    const localTargetModelId = () => {
        const localId = embeddingIdentityHash();
        try {
            const report = measureVectorLane(deps.corpusDbPath);
            if (report !== undefined) {
                if (report.spaces.some(space => space.modelId === localId && space.rows > 0))
                    return localId;
                const localSpaces = report.spaces
                    .filter(space => !isRemoteModelId(space.modelId) && space.rows > 0)
                    .sort((a, b) => b.rows - a.rows);
                if (localSpaces[0] !== undefined)
                    return localSpaces[0].modelId;
            }
        }
        catch {
            /* 回退到确定性的本地标识 */
        }
        return localId;
    };
    const localEmbedder = () => {
        if (resolved().provider !== 'local')
            return undefined;
        if (local !== undefined)
            return local;
        local = openLocalEmbedder({
            cacheDir: defaultEmbeddingCacheDir(deps.corpusDbPath),
            logger: deps.logger,
        });
        return local;
    };
    const targetModelId = () => {
        if (resolved().provider !== 'openai-compatible')
            return null;
        return identity();
    };
    const remoteCached = () => {
        const rem = remote();
        if (rem.model.trim() === '')
            return undefined;
        const entry = readCache();
        return entry === undefined ? undefined : { rem, entry };
    };
    const armedState = () => {
        const target = identity();
        if (target === null)
            return undefined;
        const state = readState();
        return state !== undefined && state.targetIdentity === target ? state : undefined;
    };
    const remoteQueryModelId = () => {
        if (resolved().provider !== 'openai-compatible' || lastError !== undefined)
            return null;
        const state = armedState();
        if (state === undefined)
            return null;
        if (state.state !== 'running' && state.state !== 'paused' && state.state !== 'complete')
            return null;
        const target = identity();
        const report = coverage(target);
        if (target === null || report === null || report.covered === 0)
            return null;
        return target;
    };
    const remoteWritable = () => {
        if (lastError !== undefined)
            return false;
        const state = armedState();
        return state !== undefined && (state.state === 'running' || state.state === 'complete');
    };
    const deriveState = () => {
        const cfg = resolved();
        if (cfg.provider === 'off') {
            if (readState() !== undefined)
                disarm();
            return 'remote-off';
        }
        if (cfg.provider === 'local') {
            if (readState() !== undefined)
                disarm();
            return rollbackLocal ? 'rollback-local' : 'local';
        }
        if (lastError !== undefined)
            return 'remote-error';
        const rem = remote();
        if (rem.model.trim() === '' || readCache() === undefined)
            return 'remote-unprobed';
        const state = armedState();
        if (state === undefined)
            return 'remote-configured-not-started';
        if (state.state === 'paused')
            return 'remote-paused';
        const report = coverage(identity());
        if (report === null || report.total === 0 || report.covered === 0)
            return 'remote-target-missing';
        return report.covered >= report.total ? 'remote-ready' : 'remote-migrating';
    };
    const status = () => {
        const cfg = resolved();
        const rem = cfg.remote;
        const entry = cfg.provider === 'openai-compatible' ? readCache() : undefined;
        const target = cfg.provider === 'openai-compatible' ? identity() : null;
        const report = cfg.provider === 'openai-compatible'
            ? coverage(target)
            : cfg.provider === 'local'
                ? (() => {
                    try {
                        return measureTargetCoverage(deps.corpusDbPath, localTargetModelId(), {
                            includePermanent: false,
                        }) ?? null;
                    }
                    catch {
                        return null;
                    }
                })()
                : null;
        const keys = keyState(rem);
        // 在推导状态前清除过期的 key 错误：通过
        // 凭据存储保存的 key 是正向状态，且保存后
        // 的首次状态读取不得仍报告 `remote-error`（那会停止客户端轮询）。
        if (keys.present && (lastError === 'missing-key' || lastError === 'auth-failed'))
            lastError = undefined;
        if (rem.apiKeyEnv === '' && lastError === 'missing-key')
            lastError = undefined;
        if (lastError === 'invalid-key-env' && validKeyEnv(rem.apiKeyEnv))
            lastError = undefined;
        const state = deriveState();
        const current = readState();
        const rebuild = current !== undefined && current.targetIdentity === target ? current : undefined;
        let warning;
        if (cfg.provider === 'openai-compatible') {
            try {
                warning = endpointWarning(rem);
            }
            catch {
                warning = 'invalid-endpoint';
            }
        }
        return {
            provider: cfg.provider,
            state,
            memoryEnabled: liveBoolean(deps.config.memory?.enabled, true),
            preset: rem.preset,
            endpoint: (() => {
                try {
                    const url = new URL(rem.endpoint);
                    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
                }
                catch {
                    return '';
                }
            })(),
            authHeader: rem.authHeader,
            model: cfg.provider === 'local' ? 'local' : rem.model,
            dimensions: cfg.provider === 'local' ? null : entry?.dims ?? null,
            keyEnv: safeKeyEnv(rem),
            keyEnvInvalid: rem.apiKeyEnv !== '' && !validKeyEnv(rem.apiKeyEnv),
            keyPresent: keys.present,
            keySource: keys.source,
            target,
            coverage: report,
            progress: rebuild === undefined
                ? { processed: null, total: null, failures: null }
                : {
                    processed: rebuild.processed,
                    total: rebuild.total,
                    failures: rebuild.failures,
                },
            ...lastError === undefined ? {} : { lastError },
            ...warning === undefined ? {} : { httpWarning: warning },
        };
    };
    const models = async (options = {}) => {
        await refreshCredentials();
        if (isAborted(options.signal))
            return { ok: false, error: 'cancelled' };
        const refusal = embeddingActionRefusal('models', status(), armedState() ?? null);
        if (refusal !== undefined)
            return { ok: false, error: refusal };
        const captured = targetFingerprint();
        const rem = remote();
        try {
            if (rem.apiKeyEnv !== '' && apiKeyOf(rem, env, credentialValue) === undefined) {
                lastError = 'missing-key';
                return { ok: false, error: 'missing-key' };
            }
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : 'missing-key' };
        }
        const key = `${rem.endpoint}|${rem.preset}|${rem.authHeader}|${keyFingerprint(rem, env, credentialValue)}`;
        if (modelCache !== undefined && modelCache.key === key && now() - modelCache.at < MODEL_CACHE_MS) {
            lastError = undefined;
            return { ok: true, models: modelCache.models };
        }
        try {
            const list = await listRemoteModels(rem, {
                env,
                credential: credentialValue,
                ...deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
                ...deps.lookupImpl === undefined ? {} : { lookupImpl: deps.lookupImpl },
                ...options.signal === undefined ? {} : { signal: options.signal },
            });
            // 超出其目标生命周期的 probe/list 不得缓存或报告其
            // models 为当前 provider 的。捕获的指纹是
            // 边界；每次 await 后都进行比较。
            if (isAborted(options.signal))
                return { ok: false, error: 'cancelled' };
            if (targetFingerprint() !== captured)
                return { ok: false, error: 'target-changed' };
            modelCache = { key, at: now(), models: list.models };
            lastError = undefined;
            return { ok: true, models: list.models };
        }
        catch (error) {
            if (isAborted(options.signal))
                return { ok: false, error: 'cancelled' };
            if (targetFingerprint() !== captured)
                return { ok: false, error: 'target-changed' };
            lastError = error instanceof Error ? error.message : 'models-failed';
            deps.logger.warn(`embedding models failed: ${lastError}`);
            return { ok: false, error: lastError };
        }
    };
    const probe = async (options = {}) => {
        await refreshCredentials();
        if (isAborted(options.signal))
            return { ok: false, error: 'cancelled' };
        // 内部维度修复在重建 armed 期间必须仍被允许；
        // 用户 probe 会被同一门控以 busy 拒绝。
        const refusal = embeddingActionRefusal('probe', status(), options.internal === true ? null : armedState() ?? null);
        if (refusal !== undefined)
            return { ok: false, error: refusal };
        const rem = remote();
        const captured = targetFingerprint();
        try {
            const result = await probeRemoteEmbedding(rem, {
                env,
                credential: credentialValue,
                ...deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
                ...deps.lookupImpl === undefined ? {} : { lookupImpl: deps.lookupImpl },
                ...deps.now === undefined ? {} : { now: deps.now },
                ...options.signal === undefined ? {} : { signal: options.signal },
            });
            if (isAborted(options.signal))
                return { ok: false, error: 'cancelled' };
            // await 之后进行完整的目标/密钥比较：变化的模型、端点、
            // preset、维度覆盖或密钥不得写入旧
            // 结果之下，也不得为新目标报告成功。
            if (targetFingerprint() !== captured)
                return { ok: false, error: 'target-changed' };
            if (!writeCache({
                endpoint: rem.endpoint,
                preset: rem.preset,
                authHeader: rem.authHeader,
                model: rem.model,
                dimensionsOverride: rem.dimensions,
                keyPresent: keyState(rem).present,
                dims: result.dimensions,
                probedAt: now(),
            })) {
                lastError = 'cache-write-failed';
                return { ok: false, error: lastError };
            }
            lastError = undefined;
            return { ok: true, model: result.model, dimensions: result.dimensions, latencyMs: result.latencyMs };
        }
        catch (error) {
            if (isAborted(options.signal))
                return { ok: false, error: 'cancelled' };
            if (targetFingerprint() !== captured)
                return { ok: false, error: 'target-changed' };
            lastError = error instanceof Error ? error.message : 'probe-failed';
            // `clearCache` 也对目标敏感：旧的失败不得删除
            // 用户刚刚在不同目标下 probe 得到的缓存。
            if (lastError === 'dimensions-unsupported')
                clearCache();
            deps.logger.warn(`embedding probe failed: ${lastError}`);
            return { ok: false, error: lastError };
        }
    };
    const start = async () => {
        await refreshCredentials();
        const refusal = embeddingActionRefusal('start', status(), armedState() ?? null);
        if (refusal !== undefined)
            return { ok: false, error: refusal };
        const rem = remote();
        const entry = readCache();
        if (entry === undefined)
            return { ok: false, error: 'probe-required' };
        if (rem.dimensions > 0 && entry.dims !== rem.dimensions)
            return { ok: false, error: 'probe-required' };
        const target = identity();
        if (target === null)
            return { ok: false, error: 'probe-required' };
        const previous = readState();
        if (previous !== undefined && previous.state === 'running' && previous.targetIdentity === target) {
            return { ok: false, error: 'already-running' };
        }
        const at = now();
        const written = writeState({
            version: 1,
            targetIdentity: target,
            state: 'running',
            armedAt: previous?.targetIdentity === target && previous.armedAt > 0 ? previous.armedAt : at,
            startedAt: previous?.targetIdentity === target && previous.startedAt > 0 ? previous.startedAt : at,
            updatedAt: at,
            processed: 0,
            total: 0,
            failures: 0,
        });
        if (!written)
            return { ok: false, error: 'state-write-failed' };
        rollbackLocal = false;
        lastError = undefined;
        if (runner !== undefined)
            void runner().catch((error) => {
                lastError = error instanceof Error ? error.message : 'backfill-failed';
            });
        return { ok: true };
    };
    const pause = () => {
        const refusal = embeddingActionRefusal('pause', status(), armedState() ?? null);
        if (refusal !== undefined)
            return { ok: false, error: refusal };
        const state = armedState();
        if (state === undefined || state.state !== 'running')
            return { ok: false, error: 'not-running' };
        return writeState({ ...state, state: 'paused', updatedAt: now() })
            ? { ok: true }
            : { ok: false, error: 'state-write-failed' };
    };
    const resume = () => {
        const refusal = embeddingActionRefusal('resume', status(), armedState() ?? null);
        if (refusal !== undefined)
            return { ok: false, error: refusal };
        const state = armedState();
        if (state === undefined || state.state !== 'paused')
            return { ok: false, error: 'not-paused' };
        if (!writeState({ ...state, state: 'running', updatedAt: now() })) {
            return { ok: false, error: 'state-write-failed' };
        }
        if (runner !== undefined)
            void runner().catch((error) => {
                lastError = error instanceof Error ? error.message : 'backfill-failed';
            });
        return { ok: true };
    };
    const afterBackfill = (outcome) => {
        const state = readState();
        if (state === undefined)
            return;
        // 在批次执行期间落地的 Pause 或 Disarm 优先。不要
        // 复活 `running`，并让已建立的 `complete` 状态保持完成。
        if (state.state !== 'running' && state.state !== 'complete')
            return;
        const target = identity();
        if (target === null || state.targetIdentity !== target)
            return;
        const report = coverage(target);
        const processed = state.processed + outcome.created + outcome.present + outcome.failed + outcome.skipped;
        const failures = state.failures + outcome.failed + outcome.skipped;
        const total = Math.max(state.total, outcome.total, report?.total ?? 0);
        const complete = report !== null && report.total > 0 && report.covered >= report.total;
        writeState({
            ...state,
            state: complete || state.state === 'complete' ? 'complete' : 'running',
            updatedAt: now(),
            processed,
            total,
            failures,
        });
    };
    const providerForEmbed = () => {
        const cached = remoteCached();
        if (cached === undefined)
            throw new EmbeddingRemoteError('probe-required');
        return cached;
    };
    const embedPassages = async (texts) => {
        if (texts.length === 0)
            return [];
        await refreshCredentials();
        const { rem, entry } = providerForEmbed();
        try {
            const batch = await embedRemoteBatch(rem, {
                env,
                credential: credentialValue,
                ...deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
                ...deps.lookupImpl === undefined ? {} : { lookupImpl: deps.lookupImpl },
            }, texts, 'passage', { allowRowFailure: true, expectedDimensions: entry.dims });
            return batch.vectors.map(vector => vector ?? new Float32Array(0));
        }
        catch (error) {
            if (error instanceof EmbeddingRemoteError && error.code === 'dimensions-changed') {
                clearCache();
                const repaired = await probe({ internal: true });
                if (!repaired.ok)
                    throw error;
                const { rem: fresh, entry: freshEntry } = providerForEmbed();
                const batch = await embedRemoteBatch(fresh, {
                    env,
                    credential: credentialValue,
                    ...deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
                    ...deps.lookupImpl === undefined ? {} : { lookupImpl: deps.lookupImpl },
                }, texts, 'passage', { allowRowFailure: true, expectedDimensions: freshEntry.dims });
                return batch.vectors.map(vector => vector ?? new Float32Array(0));
            }
            lastError = error instanceof Error ? error.message : 'embed-failed';
            throw error;
        }
    };
    const embedQuery = async (text, signal) => {
        await refreshCredentials();
        const cached = remoteCached();
        if (cached === undefined)
            return null;
        try {
            const batch = await embedRemoteBatch(cached.rem, {
                env,
                credential: credentialValue,
                ...deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
                ...deps.lookupImpl === undefined ? {} : { lookupImpl: deps.lookupImpl },
            }, [text], 'query', {
                ...signal === undefined ? {} : { signal },
                expectedDimensions: cached.entry.dims,
            });
            return batch.vectors[0] ?? null;
        }
        catch (error) {
            lastError = error instanceof Error ? error.message : 'query-failed';
            return null;
        }
    };
    const sendJson = (res, statusCode, payload) => {
        const body = JSON.stringify(payload);
        res.writeHead(statusCode, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
    };
    const requestUrl = (req) => new URL(req.url ?? '/', 'http://embedding.invalid');
    const methodOf = (req) => (req.method ?? 'GET').toUpperCase();
    const headerOf = (req, name) => {
        const value = req.headers?.[name];
        return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
    };
    const guard = (req, method) => {
        if (methodOf(req) !== method)
            return { ok: false, status: 405, error: 'method-not-allowed' };
        if (method !== 'POST')
            return { ok: true };
        const origin = headerOf(req, 'origin');
        const host = headerOf(req, 'host');
        if (origin !== '') {
            try {
                if (new URL(origin).host !== host)
                    return { ok: false, status: 403, error: 'origin-rejected' };
            }
            catch {
                return { ok: false, status: 403, error: 'origin-rejected' };
            }
        }
        if (!headerOf(req, 'content-type').toLowerCase().includes('application/json')) {
            return { ok: false, status: 415, error: 'content-type-required' };
        }
        const length = Number(headerOf(req, 'content-length') || '0');
        if (Number.isFinite(length) && length > 1024)
            return { ok: false, status: 413, error: 'body-too-large' };
        return { ok: true };
    };
    const handle = (req, res) => {
        const url = requestUrl(req);
        const base = '/mc-embedding';
        const path = url.pathname.startsWith(base) ? url.pathname.slice(base.length) || '/' : url.pathname;
        if (path === '/status') {
            if (!guard(req, 'GET').ok) {
                const bad = guard(req, 'GET');
                sendJson(res, bad.status ?? 405, { ok: false, error: bad.error });
                return;
            }
            try {
                sendJson(res, 200, { ok: true, ...status() });
            }
            catch (error) {
                sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : 'status-failed' });
            }
            return;
        }
        if (path === '/models') {
            const bad = guard(req, 'GET');
            if (!bad.ok) {
                sendJson(res, bad.status ?? 405, { ok: false, error: bad.error });
                return;
            }
            void models().then(result => sendJson(res, 200, result), error => sendJson(res, 500, {
                ok: false,
                error: error instanceof Error ? error.message : 'models-failed',
            }));
            return;
        }
        if (path === '/probe') {
            const bad = guard(req, 'POST');
            if (!bad.ok) {
                sendJson(res, bad.status ?? 405, { ok: false, error: bad.error });
                return;
            }
            void probe().then(result => sendJson(res, 200, result), error => sendJson(res, 500, {
                ok: false,
                error: error instanceof Error ? error.message : 'probe-failed',
            }));
            return;
        }
        if (path === '/rebuild') {
            const bad = guard(req, 'POST');
            if (!bad.ok) {
                sendJson(res, bad.status ?? 405, { ok: false, error: bad.error });
                return;
            }
            const action = url.searchParams.get('action');
            if (action === 'start') {
                void start().then(result => sendJson(res, result.ok ? 200 : 409, result));
                return;
            }
            if (action === 'pause') {
                const result = pause();
                sendJson(res, result.ok ? 200 : 409, result);
                return;
            }
            if (action === 'resume') {
                const result = resume();
                sendJson(res, result.ok ? 200 : 409, result);
                return;
            }
            if (action === 'disarm') {
                sendJson(res, 200, disarm());
                return;
            }
            sendJson(res, 400, { ok: false, error: 'unknown-action' });
            return;
        }
        sendJson(res, 404, { ok: false, error: 'unknown-route' });
    };
    return {
        status,
        refreshCredentials,
        localEmbedder,
        providerKind: () => resolved().provider,
        isRemote: () => resolved().provider === 'openai-compatible',
        localTargetModelId,
        targetModelId,
        dimensions: () => {
            if (resolved().provider === 'local')
                return localEmbedder()?.dims ?? null;
            return readCache()?.dims ?? null;
        },
        remoteQueryModelId,
        remoteWritable,
        models,
        probe,
        start,
        pause,
        resume,
        disarm,
        rebuildState: () => {
            const state = armedState();
            return state === undefined ? null : { state: state.state, targetIdentity: state.targetIdentity };
        },
        hasRebuildState: () => readState() !== undefined,
        setRunner: (next) => { runner = next; },
        embedPassages,
        embedQuery,
        afterBackfill,
        handle,
    };
}
