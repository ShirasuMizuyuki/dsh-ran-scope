/**
 * T19/T20：OpenAI 兼容的远程 embedding 客户端。
 *
 * 本模块有意只处理协议。provider 预设提供
 * endpoint 和模型列表描述符；两者都不提供模型 id 或向量
 * 宽度。维度来自探测响应，绝不来自编译期表。
 *
 * 安全姿态是契约的一部分，而不是事后补充：
 * 密钥在调用时从环境读取，拒绝重定向，
 * endpoint 不能携带 userinfo/查询字符串，且链路本地/元数据
 * 地址会在发送请求之前被拒绝。
*/
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { liveNumber, liveString, liveValue } from "../dsh/volatile.js";
/** 通过一次调用读取 abort 位，让 TS 保持该属性可观察。 */
const isAborted = (signal) => signal?.aborted === true;
/** 稳定、脱敏的失败信息。消息是一个错误码，绝不是 provider 响应体。 */
export class EmbeddingRemoteError extends Error {
    code;
    status;
    retryAfterMs;
    constructor(code, status, retryAfterMs) {
        super(code);
        this.name = 'EmbeddingRemoteError';
        this.code = code;
        this.status = status;
        this.retryAfterMs = retryAfterMs;
    }
}
const DEFAULT_ENDPOINT = 'https://api.siliconflow.cn/v1';
const DEFAULT_KEY_ENV = 'SILICONFLOW_API_KEY';
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_MODELS = 2_000;
/** 解析实时配置且不因坏数字抛出：收敛到契约范围。 */
export function resolveEmbeddingConfig(config, env = process.env) {
    const raw = (config.embedding ?? {});
    const providerRaw = liveString(raw.provider, 'local').trim().toLowerCase();
    const provider = providerRaw === 'openai-compatible' || providerRaw === 'off' ? providerRaw : 'local';
    const preset = liveString(raw.preset, 'siliconflow').trim().toLowerCase() || 'siliconflow';
    const endpoint = normalizeEndpoint(liveString(raw.endpoint, ''), preset);
    const authRaw = liveString(raw.authHeader, 'authorization').trim().toLowerCase();
    const authHeader = authRaw === 'api-key' ? 'api-key' : 'authorization';
    const model = liveString(raw.model, '').trim();
    const apiKey = liveString(raw.apiKey, '');
    const keyEnvRaw = liveValue(raw.apiKeyEnv);
    const keyEnvValue = typeof keyEnvRaw === 'string' ? keyEnvRaw.trim() : undefined;
    // 自定义预设可能有意使用空值来连接无需认证的本地
    // 服务器。SiliconFlow 预设保留其常规的环境变量回退。
    const apiKeyEnv = keyEnvValue !== undefined && keyEnvValue !== ''
        ? keyEnvValue
        : preset === 'siliconflow' ? DEFAULT_KEY_ENV : '';
    const dimensions = clampInt(liveNumber(raw.dimensions, 0), 0, 0, 16_384);
    const queryInstruction = liveString(raw.queryInstruction, '');
    const documentPrefix = liveString(raw.documentPrefix, '');
    const timeoutMs = clampInt(liveNumber(raw.timeoutMs, 8_000), 8_000, 1_000, 120_000);
    const queryTimeoutMs = clampInt(liveNumber(raw.queryTimeoutMs, 2_500), 2_500, 500, 10_000);
    const batchSize = clampInt(liveNumber(raw.batchSize, 16), 16, 1, 64);
    void env;
    return {
        provider,
        remote: {
            provider: 'openai-compatible',
            preset: preset === 'siliconflow' ? 'siliconflow' : 'custom',
            endpoint,
            authHeader,
            model,
            apiKeyEnv,
            apiKey,
            dimensions,
            queryInstruction,
            documentPrefix,
            timeoutMs,
            queryTimeoutMs,
            batchSize,
        },
    };
}
function clampInt(value, fallback, min, max) {
    if (!Number.isFinite(value))
        return fallback;
    const rounded = Math.floor(value);
    if (!Number.isFinite(rounded))
        return fallback;
    return Math.min(max, Math.max(min, rounded));
}
/** endpoint 是基地址；为方便起见也接受完整的 `/embeddings` URL。 */
export function normalizeEndpoint(value, preset = 'custom') {
    const trimmed = value.trim();
    if (trimmed === '')
        return preset === 'siliconflow' ? DEFAULT_ENDPOINT : '';
    return trimmed.replace(/\/+$/, '').replace(/\/embeddings$/i, '');
}
export function apiKeyOf(remote, env = process.env, credential) {
    // 优先级：字面配置 > 宿主凭据存储 > 环境变量。
    // 字面字段存在是为了无头/宿主桥接；设置 UI 从不写入
    // 它，所以界面输入的密钥在这里从 `credential` 解析。
    if (remote.apiKey.trim() !== '')
        return remote.apiKey.trim();
    // 空/格式错误的引用不是密钥槽：忽略任何来自
    // 先前引用的陈旧凭据值，而不是把它发送出去。
    if (remote.apiKeyEnv === '')
        return undefined;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(remote.apiKeyEnv)) {
        throw new EmbeddingRemoteError('invalid-key-env');
    }
    if (credential !== undefined && credential !== '')
        return credential;
    const value = env[remote.apiKeyEnv];
    return value === undefined || value === '' ? undefined : value;
}
export function keyPresent(remote, env = process.env, credential) {
    try {
        return apiKeyOf(remote, env, credential) !== undefined;
    }
    catch {
        return false;
    }
}
/** 仅存于内存；绝不持久化、记录日志或返回。 */
export function keyFingerprint(remote, env = process.env, credential) {
    let key;
    try {
        key = apiKeyOf(remote, env, credential);
    }
    catch {
        // 无效的引用不是值；绝不让状态/目标推导
        // 因为用户在名称字段里输入了看起来像密钥的字符串而抛出。
        return 'invalid';
    }
    return key === undefined ? 'absent' : createHash('sha256').update(key).digest('hex').slice(0, 16);
}
/** 带命名空间的身份，远程行永远不会被误认为本地行。 */
export function remoteIdentityHash(remote, dimensions, env = process.env, credential) {
    const digest = createHash('md5').update(JSON.stringify({
        provider: 'openai-compatible',
        model: remote.model,
        endpoint: remote.endpoint,
        apiKeyPresent: keyPresent(remote, env, credential),
        dimensions,
        documentPrefix: remote.documentPrefix,
    })).digest('hex');
    return `embedding-remote:${digest}`;
}
export function isRemoteModelId(value) {
    return value?.startsWith('embedding-remote:') === true;
}
export function endpointWarning(remote) {
    try {
        const url = new URL(remote.endpoint);
        if (url.protocol === 'http:' && !isLocalHost(url.hostname) && !isPrivateHost(url.hostname))
            return 'plain-http';
    }
    catch {
        return 'invalid-endpoint';
    }
    return undefined;
}
/* ------------------------------------------------------------------ *
 * URL / SSRF 防护
 * ------------------------------------------------------------------ */
export function assertEndpoint(remote) {
    let url;
    try {
        url = new URL(remote.endpoint);
    }
    catch {
        throw new EmbeddingRemoteError('invalid-endpoint');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new EmbeddingRemoteError('invalid-endpoint');
    if (url.username !== '' || url.password !== '')
        throw new EmbeddingRemoteError('endpoint-userinfo');
    if (url.search !== '' || url.hash !== '')
        throw new EmbeddingRemoteError('endpoint-query');
    if (url.hostname === '')
        throw new EmbeddingRemoteError('invalid-endpoint');
    return url;
}
async function guardHost(hostname, lookupImpl) {
    if (isLocalHost(hostname) || isPrivateHost(hostname))
        return;
    if (isIpAddress(hostname)) {
        if (isBlockedAddress(hostname))
            throw new EmbeddingRemoteError('blocked-endpoint');
        return;
    }
    let addresses;
    try {
        addresses = await lookupImpl(hostname);
    }
    catch {
        throw new EmbeddingRemoteError('dns-failed');
    }
    if (addresses.length === 0)
        throw new EmbeddingRemoteError('dns-failed');
    for (const entry of addresses) {
        if (isBlockedAddress(entry.address))
            throw new EmbeddingRemoteError('blocked-endpoint');
    }
}
function isLocalHost(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}
function isPrivateHost(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host.endsWith('.localhost') || host.endsWith('.local'))
        return true;
    const v4 = parseIpv4(host);
    if (v4 !== undefined)
        return isPrivateV4(v4);
    return false;
}
function isIpAddress(hostname) {
    const host = hostname.replace(/^\[|\]$/g, '');
    return parseIpv4(host) !== undefined || host.includes(':');
}
function isBlockedAddress(address) {
    const host = address.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === '::1' || host === '0:0:0:0:0:0:0:1')
        return false;
    if (host === '0.0.0.0' || host === '::')
        return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (mapped !== null)
        return isBlockedAddress(mapped[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
    if (mappedHex !== null) {
        const high = Number.parseInt(mappedHex[1], 16);
        const low = Number.parseInt(mappedHex[2], 16);
        return isBlockedAddress([high >> 8, high & 0xff, low >> 8, low & 0xff].join('.'));
    }
    const v4 = parseIpv4(host);
    if (v4 !== undefined) {
        if (v4[0] === 169 && v4[1] === 254)
            return true;
        if (v4[0] === 100 && v4[1] === 100 && v4[2] === 100 && v4[3] === 200)
            return true;
        return false;
    }
    if (host.startsWith('fe80:') || host.startsWith('fec0:'))
        return true;
    if (host.startsWith('fc') || host.startsWith('fd'))
        return false;
    return false;
}
function isPrivateV4(v4) {
    if (v4[0] === 10)
        return true;
    if (v4[0] === 127)
        return true;
    if (v4[0] === 192 && v4[1] === 168)
        return true;
    if (v4[0] === 172 && v4[1] !== undefined && v4[1] >= 16 && v4[1] <= 31)
        return true;
    return false;
}
function parseIpv4(host) {
    const parts = host.split('.');
    if (parts.length !== 4)
        return undefined;
    const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
    return nums.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : undefined;
}
/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */
function authHeaders(remote, env, credential) {
    const key = apiKeyOf(remote, env, credential);
    if (key === undefined) {
        if (remote.apiKeyEnv !== '')
            throw new EmbeddingRemoteError('missing-key');
        return {};
    }
    return remote.authHeader === 'api-key'
        ? { 'api-key': key }
        : { Authorization: `Bearer ${key}` };
}
async function readJson(deadline) {
    const { response } = deadline;
    try {
        const text = await response.text();
        if (text.length > MAX_BODY_BYTES)
            throw new EmbeddingRemoteError('response-too-large', response.status);
        try {
            return JSON.parse(text);
        }
        catch {
            throw new EmbeddingRemoteError('invalid-json', response.status);
        }
    }
    catch (error) {
        if (error instanceof EmbeddingRemoteError)
            throw error;
        throw new EmbeddingRemoteError(response.status >= 400 ? statusError(response.status).code : 'network', response.status);
    }
    finally {
        deadline.done();
    }
}
async function postWithDeadline(remote, deps, path, body, timeoutMs, signal) {
    const url = assertEndpoint(remote);
    const lookupImpl = deps.lookupImpl ?? (async (hostname) => dnsLookup(hostname, { all: true }));
    await guardHost(url.hostname, lookupImpl);
    if (isAborted(signal))
        throw new EmbeddingRemoteError('cancelled');
    const fetchImpl = deps.fetchImpl ?? fetch;
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    const timer = setTimeout(() => {
        timedOut = true;
        abort();
    }, Math.max(1, timeoutMs));
    let settled = false;
    const done = () => {
        if (settled)
            return;
        settled = true;
        clearTimeout(timer);
        if (signal !== undefined)
            signal.removeEventListener('abort', abort);
    };
    if (signal !== undefined) {
        if (signal.aborted)
            abort();
        else
            signal.addEventListener('abort', abort, { once: true });
    }
    try {
        const target = `${remote.endpoint.replace(/\/+$/, '')}${path}`;
        const response = await fetchImpl(target, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...authHeaders(remote, deps.env ?? process.env, deps.credential),
            },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: controller.signal,
        });
        return { response, done };
    }
    catch (error) {
        done();
        if (error instanceof EmbeddingRemoteError)
            throw error;
        if (isAborted(signal))
            throw new EmbeddingRemoteError('cancelled');
        throw new EmbeddingRemoteError(timedOut ? 'timeout' : 'network');
    }
}
function statusError(status) {
    if (status === 401 || status === 403)
        return new EmbeddingRemoteError('auth-failed', status);
    if (status === 404)
        return new EmbeddingRemoteError('model-not-found', status);
    if (status === 429)
        return new EmbeddingRemoteError('rate-limited', status);
    if (status === 400)
        return new EmbeddingRemoteError('bad-request', status);
    if (status >= 500)
        return new EmbeddingRemoteError('server-error', status);
    return new EmbeddingRemoteError('http-error', status);
}
const sleep = async (ms) => new Promise(resolve => setTimeout(resolve, ms));
/* ------------------------------------------------------------------ *
 * 模型
 * ------------------------------------------------------------------ */
export async function listRemoteModels(remote, deps = {}) {
    const url = assertEndpoint(remote);
    const lookupImpl = deps.lookupImpl ?? (async (hostname) => dnsLookup(hostname, { all: true }));
    await guardHost(url.hostname, lookupImpl);
    if (isAborted(deps.signal))
        throw new EmbeddingRemoteError('cancelled');
    const path = remote.preset === 'siliconflow' ? '/models?sub_type=embedding' : '/models';
    const fetchImpl = deps.fetchImpl ?? fetch;
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, remote.timeoutMs);
    if (deps.signal !== undefined) {
        if (deps.signal.aborted) {
            clearTimeout(timer);
            throw new EmbeddingRemoteError('cancelled');
        }
        deps.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const response = await fetchImpl(`${remote.endpoint.replace(/\/+$/, '')}${path}`, {
            method: 'GET',
            headers: authHeaders(remote, deps.env ?? process.env, deps.credential),
            redirect: 'error',
            signal: controller.signal,
        });
        if (!response.ok)
            throw statusError(response.status);
        const payload = await readJson({ response, done: () => { clearTimeout(timer); } });
        const data = payload.data;
        if (!Array.isArray(data))
            throw new EmbeddingRemoteError('invalid-response');
        const models = [];
        const seen = new Set();
        for (const entry of data.slice(0, MAX_MODELS)) {
            const id = entry.id;
            if (typeof id !== 'string' || id.trim() === '' || seen.has(id))
                continue;
            seen.add(id);
            models.push(id);
        }
        return { models, endpoint: remote.endpoint };
    }
    catch (error) {
        if (error instanceof EmbeddingRemoteError)
            throw error;
        if (isAborted(deps.signal))
            throw new EmbeddingRemoteError('cancelled');
        throw new EmbeddingRemoteError(timedOut ? 'timeout' : 'network');
    }
    finally {
        clearTimeout(timer);
        deps.signal?.removeEventListener('abort', onAbort);
    }
}
/* ------------------------------------------------------------------ *
 * 探测
 * ------------------------------------------------------------------ */
export async function probeRemoteEmbedding(remote, deps = {}) {
    const started = (deps.now ?? Date.now)();
    const deadline = await postWithDeadline(remote, deps, '/embeddings', {
        model: remote.model,
        input: ['dimension probe'],
        ...remote.dimensions > 0 ? { dimensions: remote.dimensions } : {},
    }, remote.timeoutMs, deps.signal);
    const { response } = deadline;
    if (!response.ok) {
        deadline.done();
        if (response.status === 400 && remote.dimensions > 0) {
            throw new EmbeddingRemoteError('dimensions-unsupported', response.status);
        }
        throw statusError(response.status);
    }
    const payload = await readJson(deadline);
    const served = payload.model;
    if (typeof served === 'string' && remote.model !== '' && !modelsMatch(served, remote.model)) {
        throw new EmbeddingRemoteError('model-substituted');
    }
    const data = payload.data;
    if (!Array.isArray(data) || data.length === 0)
        throw new EmbeddingRemoteError('invalid-response');
    const embedding = data[0].embedding;
    if (!Array.isArray(embedding) || embedding.length === 0)
        throw new EmbeddingRemoteError('invalid-response');
    const width = embedding.length;
    if (remote.dimensions > 0 && width !== remote.dimensions) {
        throw new EmbeddingRemoteError('dimensions-unsupported');
    }
    return {
        model: typeof served === 'string' && served !== '' ? served : remote.model,
        dimensions: width,
        latencyMs: Math.max(0, (deps.now ?? Date.now)() - started),
    };
}
/* ------------------------------------------------------------------ *
 * Embeddings
 * ------------------------------------------------------------------ */
function modelsMatch(served, requested) {
    const normalize = (value) => value.toLowerCase().replace(/^[^/]+\//, '').replace(/[:@].*$/, '');
    const a = normalize(served);
    const b = normalize(requested);
    if (a === b)
        return true;
    return a.endsWith('/' + b) || b.endsWith('/' + a) || a.endsWith('-' + b) || b.endsWith('-' + a);
}
function looksInputTooLong(body) {
    const lower = body.toLowerCase();
    return /too long|max(imum)? (context|length|token)|input.*(length|token)|context length/.test(lower);
}
async function requestBatch(remote, deps, texts, purpose, signal, expectedDimensions) {
    const prefixed = texts.map(text => purpose === 'query' ? remote.queryInstruction + text : remote.documentPrefix + text);
    const deadline = await postWithDeadline(remote, deps, '/embeddings', {
        model: remote.model,
        input: prefixed,
        ...remote.dimensions > 0 ? { dimensions: remote.dimensions } : {},
    }, purpose === 'query' ? remote.queryTimeoutMs : remote.timeoutMs, signal);
    const { response } = deadline;
    if (!response.ok) {
        if (response.status === 400) {
            const body = await response.text().catch(() => '');
            deadline.done();
            if (looksInputTooLong(body))
                throw new EmbeddingRemoteError('input-too-long', response.status);
        }
        else {
            deadline.done();
        }
        if (response.status === 429) {
            const header = response.headers.get('retry-after');
            const seconds = header === null ? Number.NaN : Number(header);
            throw new EmbeddingRemoteError('rate-limited', 429, Number.isFinite(seconds) && seconds > 0 ? Math.min(5_000, seconds * 1_000) : undefined);
        }
        throw statusError(response.status);
    }
    const payload = await readJson(deadline);
    const served = payload.model;
    if (typeof served === 'string' && remote.model !== '' && !modelsMatch(served, remote.model)) {
        throw new EmbeddingRemoteError('model-substituted');
    }
    const data = payload.data;
    if (!Array.isArray(data) || data.length !== texts.length)
        throw new EmbeddingRemoteError('invalid-response');
    const slots = new Array(texts.length);
    let allMissingIndex = true;
    const seen = new Set();
    for (const entry of data) {
        const index = entry.index;
        const embedding = entry.embedding;
        if (!Array.isArray(embedding) || embedding.length === 0)
            throw new EmbeddingRemoteError('invalid-response');
        if (index !== undefined) {
            allMissingIndex = false;
            if (!Number.isInteger(index) || index < 0 || index >= texts.length || seen.has(index)) {
                throw new EmbeddingRemoteError('invalid-response');
            }
            seen.add(index);
            slots[index] = vectorOf(embedding);
        }
        else {
            const position = data.indexOf(entry);
            if (position < 0)
                throw new EmbeddingRemoteError('invalid-response');
            slots[position] = vectorOf(embedding);
        }
    }
    if (!allMissingIndex && seen.size !== texts.length)
        throw new EmbeddingRemoteError('invalid-response');
    if (allMissingIndex && data.length !== texts.length)
        throw new EmbeddingRemoteError('invalid-response');
    const expected = expectedDimensions ?? remote.dimensions;
    const vectors = [];
    for (let i = 0; i < texts.length; i += 1) {
        const vector = slots[i];
        if (vector === undefined)
            throw new EmbeddingRemoteError('invalid-response');
        if (expected > 0 && vector.length !== expected)
            throw new EmbeddingRemoteError('dimensions-changed');
        vectors.push(vector);
    }
    return { vectors, ...typeof served === 'string' ? { servedModel: served } : {} };
}
function vectorOf(value) {
    if (!value.every(item => typeof item === 'number' && Number.isFinite(item))) {
        throw new EmbeddingRemoteError('invalid-response');
    }
    return Float32Array.from(value);
}
export async function embedRemoteBatch(remote, deps, texts, purpose, options = {}) {
    if (texts.length === 0)
        return { vectors: [] };
    if (remote.model.trim() === '')
        throw new EmbeddingRemoteError('model-required');
    const size = Math.max(1, Math.floor(remote.batchSize));
    if (texts.length > size) {
        const vectors = [];
        for (let start = 0; start < texts.length; start += size) {
            const part = await embedRemoteBatch(remote, deps, texts.slice(start, start + size), purpose, options);
            vectors.push(...part.vectors);
        }
        return { vectors };
    }
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            return await requestBatch(remote, deps, texts, purpose, options.signal, options.expectedDimensions);
        }
        catch (error) {
            lastError = error;
            if (!(error instanceof EmbeddingRemoteError))
                throw error;
            if (error.code === 'input-too-long' && options.allowRowFailure === true) {
                return isolateLongRows(remote, deps, texts, purpose, options.signal, options.expectedDimensions);
            }
            if ((error.code === 'server-error' || (error.code === 'rate-limited' && purpose !== 'query')) && attempt === 0) {
                await sleep(error.code === 'rate-limited' ? (error.retryAfterMs ?? 500) : 150);
                continue;
            }
            throw error;
        }
    }
    throw lastError instanceof Error ? lastError : new EmbeddingRemoteError('network');
}
async function isolateLongRows(remote, deps, texts, purpose, signal, expectedDimensions) {
    const vectors = [];
    for (const text of texts) {
        try {
            const single = await requestBatch(remote, deps, [text], purpose, signal);
            vectors.push(single.vectors[0] ?? null);
        }
        catch (error) {
            if (error instanceof EmbeddingRemoteError && error.code === 'input-too-long') {
                vectors.push(null);
                continue;
            }
            throw error;
        }
    }
    return { vectors };
}
