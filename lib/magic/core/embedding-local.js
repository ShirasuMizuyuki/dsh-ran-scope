var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';
/**
 * 本地 MiniLM 嵌入提供器——适配器中 local-context-cost 的
 * `memory/embedding-local.ts` 孪生版本（v0.45.0 默认值），运行在 **onnxruntime-web 的
 * WASM 后端**上，而不是原生 onnxruntime-node 构建。
 *
 * 选择 WASM 的原因：原生栈（通过
 * `@huggingface/transformers` 的硬依赖引入约 287 MB 平台二进制文件）让分发包成本过高；
 * WASM 运行时是内置的 27 MB 二进制，零原生安装步骤。2026-10-09 验证：
 * 此路径在中英文探针集上以余弦 1.0000000 逐字节复现原生 fp32
 * 流水线，因此向量留在 local-context-cost 的共享空间内（见
 * memory-lane.ts 中的一致性门控——经验验证，绝不假定）。
 *
 * 为什么需要它：`ctx_search` 通过
 * `cosineSimilarity(query, stored)` 对语义评分（search.ts:722-727）。共享 `memory_embeddings` 表中的
 * 向量由 local-context-cost 自己的本地
 * 流水线生成，我们的验收探针（2026-10-07）证明本地嵌入的
 * fp32 向量与已存储向量以余弦 1.000000 匹配——同一向量
 * 空间，逐字节一致。因此读取该表并在此嵌入查询
 * 无需服务器。
 *
 * 借用自 MC 的 `embedding-identity.ts` 的纪律：本地向量与产生它们的运行时栈绑定。
 * 下方折叠精确复现 MC 的标识输入（`provider/model/endpoint/apiKeyPresent/
 * runtimeFingerprint`，fp32 省略为默认值），以便 `embeddingIdentityHash()`
 * 诚实地命名适配器自己的向量；针对存储的共享空间一致性
 * 在运行时由组合根的 `resolveSharedSpace` 闭包检查
 * （与已存向量计算余弦），绝不假定。指纹命名的是本栈
 *（wasm），不同于 MC 的原生折叠——这是诚实的命名，
 * 而非兼容性破坏：读取由经验一致性检查把关。
 *
 * 这里的一切都是惰性且失败开放的：模型资产在首次
 * `embed()` 调用时下载，重量级模块也在那时加载，任何失败都解析为
 * `null` 形状的遥测结果——搜索降级到 FTS 通道，而
 * 不会让工具调用失败。
 */
export const EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';
/** MC 默认 dtype（`DEFAULT_LOCAL_DTYPE`，embedding-local.ts）——必须保持
 *  fp32，否则向量会离开 MC 空间，所有存储比较都会降级。 */
export const EMBEDDING_DTYPE = 'fp32';
export const EMBEDDING_DIMS = 384;
/** sentence-transformers 对此模型的约定（tokenizer_config.json
 *  `model_max_length`）；原生流水线也会在此截断。 */
export const EMBEDDING_MAX_SEQ = 512;
/** 我们生成的每个向量背后的运行时栈——onnxruntime-web 的 wasm
 *  后端（内置，见 `vendor/onnx/`）加上官方 tokenizers 绑定。 */
export const LOCAL_EMBEDDING_RUNTIME_FINGERPRINT = 'onnxruntime-web@1.31.0-dev.20260914-8d85527a0(wasm);@huggingface/tokenizers@0.2.0';
/** 模型资产，解析一次到 `cacheDir` 后永久复用。
 *  同时固定上游修订版本和每个字节的 sha256：
 *  ONNX 文件由内置 WASM 运行时执行，因此浮动的
 *  `resolve/main` 既是静默质量风险（权重变化 → 向量空间漂移），
 *  也是供应链风险（hf-mirror 是提供可执行输入的第三方）。固定在上游 sha 751bff37182d3f1213fa05d7196b954e230abad9
 *  （2026-10-14，哈希已对照镜像下载验证）；`minBytes`
 *  保留为廉价的大小合理性检查，哈希才是权威。 */
export const EMBEDDING_ASSETS = [
    { name: 'tokenizer.json', path: 'Xenova/all-MiniLM-L6-v2/resolve/751bff37182d3f1213fa05d7196b954e230abad9/tokenizer.json', minBytes: 100_000, sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0' },
    { name: 'tokenizer_config.json', path: 'Xenova/all-MiniLM-L6-v2/resolve/751bff37182d3f1213fa05d7196b954e230abad9/tokenizer_config.json', minBytes: 32, sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' },
    { name: 'model.onnx', path: 'Xenova/all-MiniLM-L6-v2/resolve/751bff37182d3f1213fa05d7196b954e230abad9/onnx/model.onnx', minBytes: 10_000_000, sha256: '759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e' },
];
/** 优先 HuggingFace，公共镜像作为回退——两者都是普通 GET。 */
const MIRRORS = ['https://huggingface.co/', 'https://hf-mirror.com/'];
/** MC 的 `computeNormalizedHash`——记忆行使用的同一 MD5 折叠（§2.3）。 */
export function normalizedEmbeddingHash(content) {
    return createHash('md5').update(content.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
}
/** MC 的 `getEmbeddingProviderIdentity` 本地分支（embedding-identity.ts:79-88）。 */
export function embeddingIdentityHash() {
    return `embedding-provider:${normalizedEmbeddingHash(JSON.stringify({
        provider: 'local',
        model: EMBEDDING_MODEL,
        endpoint: '',
        apiKeyPresent: false,
        runtimeFingerprint: LOCAL_EMBEDDING_RUNTIME_FINGERPRINT,
    }))}`;
}
/** 等长向量上的余弦相似度（MC cosine-similarity.ts）。 */
export function cosineSimilarity(a, b) {
    let dot = 0;
    let na = 0;
    let nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom === 0 ? 0 : dot / denom;
}
/**
 * 在注意力掩码上对模型的 `last_hidden_state` 做均值池化，然后
 * 做 L2 归一化——这正是 transformers.js 的 `pooling: 'mean',
 * normalize: true` 配方。fp64 累加器保持求和顺序稳定；
 * 尖峰测试用它测得与原生流水线的余弦为 1.0000000。
 * 为测试导出：此函数就是向量空间。
 */
export function meanPoolNormalize(hidden, seq, dims, mask) {
    const acc = new Float64Array(dims);
    let maskSum = 0;
    for (let s = 0; s < seq; s++) {
        const m = mask[s] ?? 0;
        maskSum += m;
        for (let h = 0; h < dims; h++)
            acc[h] = acc[h] + hidden[s * dims + h] * m;
    }
    if (maskSum === 0)
        return new Float32Array(dims);
    let norm = 0;
    for (let h = 0; h < dims; h++) {
        acc[h] = acc[h] / maskSum;
        norm += acc[h] * acc[h];
    }
    norm = Math.sqrt(norm);
    const out = new Float32Array(dims);
    for (let h = 0; h < dims; h++)
        out[h] = acc[h] / norm;
    return out;
}
/** 内置的 ORT node 入口位于构建后的 lib 旁边，即 `<pkg>/vendor/onnx/`；
 *  `src/core/*` 和 `lib/core/*` 都位于包根下方两级，因此
 *  一个相对 URL 即可同时服务源码树（vitest）和构建树（DSH）。 */
function ortVendorUrl() {
    return new URL('../../../vendor/onnx/ort.node.min.mjs', import.meta.url).href;
}
async function ensureAsset(cacheDir, asset, fetchImpl, logger) {
    const dest = join(cacheDir, asset.name);
    // 缓存文件在由此代码路径写入时已经过哈希验证；大小
    // 下限使热路径免受任何哈希开销。
    if (existsSync(dest) && statSync(dest).size >= asset.minBytes)
        return;
    mkdirSync(cacheDir, { recursive: true });
    for (const mirror of MIRRORS) {
        try {
            logger?.info?.(`magic-context embedding assets: fetching ${asset.name} from ${mirror}`);
            const res = await fetchImpl(mirror + asset.path, { redirect: 'follow' });
            if (!res.ok || !res.body)
                throw new Error(`HTTP ${res.status}`);
            const tmp = `${dest}.part`;
            await streamPipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
            if (statSync(tmp).size < asset.minBytes)
                throw new Error(`suspiciously small (${statSync(tmp).size} bytes)`);
            const digest = createHash('sha256').update(readFileSync(tmp)).digest('hex');
            if (digest !== asset.sha256)
                throw new Error(`sha256 mismatch (got ${digest.slice(0, 16)}…, want ${asset.sha256.slice(0, 16)}…)`);
            renameSync(tmp, dest);
            logger?.info?.(`magic-context embedding assets: ${asset.name} cached (${statSync(dest).size} bytes)`);
            return;
        }
        catch (error) {
            logger?.warn?.(`magic-context embedding assets: ${asset.name} from ${mirror} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    throw new Error(`all mirrors failed for ${asset.name}`);
}
/**
 * 打开惰性本地嵌入器。`embed()` 会获取模型资产（首次使用）、
 * 加载内置 onnxruntime-web WASM 后端和官方 tokenizers
 * 绑定一次，然后复用二者。每种失败模式都解析为 `[]` 形状
 * 的结果——只影响遥测和召回质量，不影响正确性。
 */
export function openLocalEmbedder(options) {
    const logger = options.logger;
    let runnerPromise = null;
    const load = async () => {
        if (runnerPromise === null) {
            runnerPromise = (async () => {
                // 先加载内置 ORT：损坏的运行时快速且廉价地失败，
                // 甚至在任何模型资产流量被考虑之前。
                const ort = await import(__rewriteRelativeImportExtension(/* webpackIgnore: true */ options.ortUrl ?? ortVendorUrl()));
                const fetchImpl = options.fetchImpl ?? globalThis.fetch;
                for (const asset of options.assets ?? EMBEDDING_ASSETS)
                    await ensureAsset(options.cacheDir, asset, fetchImpl, logger);
                const { Tokenizer } = await import('@huggingface/tokenizers');
                const tok = new Tokenizer(JSON.parse(readFileSync(join(options.cacheDir, 'tokenizer.json'), 'utf8')), JSON.parse(readFileSync(join(options.cacheDir, 'tokenizer_config.json'), 'utf8')));
                const session = await ort.InferenceSession.create(join(options.cacheDir, 'model.onnx'), {
                    executionProviders: ['wasm'],
                });
                logger?.info?.(`magic-context local embedder ready (${EMBEDDING_MODEL} ${EMBEDDING_DTYPE}, wasm backend)`);
                return async (texts) => {
                    const vectors = [];
                    for (const text of texts) {
                        const raw = tok.encode(text, { add_special_tokens: true, return_token_type_ids: true });
                        const seq = Math.min(raw.ids.length, EMBEDDING_MAX_SEQ);
                        const ids = BigInt64Array.from(raw.ids.slice(0, seq).map((v) => BigInt(v)));
                        const mask = BigInt64Array.from(raw.attention_mask.slice(0, seq).map((v) => BigInt(v)));
                        const types = BigInt64Array.from((raw.token_type_ids ?? raw.ids.map(() => 0)).slice(0, seq).map((v) => BigInt(v)));
                        const out = await session.run({
                            input_ids: new ort.Tensor('int64', ids, [1, seq]),
                            attention_mask: new ort.Tensor('int64', mask, [1, seq]),
                            token_type_ids: new ort.Tensor('int64', types, [1, seq]),
                        });
                        const hidden = out.last_hidden_state ?? Object.values(out)[0];
                        const modelDims = hidden.dims.at(-1) ?? EMBEDDING_DIMS;
                        if (modelDims !== EMBEDDING_DIMS) {
                            logger?.warn?.(`magic-context embedder returned unexpected dims ${hidden.dims.join(',')}`);
                        }
                        const maskNums = raw.attention_mask.slice(0, seq);
                        vectors.push(meanPoolNormalize(hidden.data, seq, modelDims, maskNums));
                    }
                    return vectors;
                };
            })().catch((error) => {
                runnerPromise = null; // 允许稍后重试
                throw error;
            });
        }
        return runnerPromise;
    };
    return {
        modelId: embeddingIdentityHash(),
        dims: EMBEDDING_DIMS,
        async embed(texts) {
            if (texts.length === 0)
                return [];
            if (options.embedOverride !== undefined)
                return options.embedOverride(texts);
            try {
                const run = await load();
                return await run(texts);
            }
            catch (error) {
                logger?.warn?.(`magic-context local embedder unavailable (search degrades to FTS): `
                    + `${error instanceof Error ? error.message : String(error)}`);
                return [];
            }
        },
    };
}
/** 默认模型缓存目录，由适配器自己的数据目录派生
 *  （即保存适配器 SQLite 存储的目录）。 */
export function defaultEmbeddingCacheDir(adapterDbPath) {
    return join(dirname(adapterDbPath), 'models');
}
