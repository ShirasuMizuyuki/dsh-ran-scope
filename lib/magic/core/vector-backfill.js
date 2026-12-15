/**
 * WP11——填充向量通道。
 *
 * local-context-cost 过去拥有 `memory_embeddings` 并负责回填。该工作随它
 * 而去，后果可衡量：2026-10-10，实时存储有
 * 1224 条活跃记忆，820 条已嵌入（67%），最新已嵌入 id 落后最新 id 210 行——
 * 通道正在静默退化，因为缺少向量只会损失召回质量，
 * 绝不会报错。
 *
 * 本模块写入缺失的行。下方每条规则的存在都因为
 * 此处失败模式是静默的：
 *
 *  - **一致性是前提，不是逐行检查。** 写入此适配器无法复现
 *    空间的向量，事后看起来与好向量完全相同，并会降级触及它的每次读取。
 *    因此先运行共享空间门控，门控关闭会中止整个批次——绝不“跳过
 *    坏的那些，写入其余部分”。
 *  - **计划空间必须是已验证空间。** 计划会从存储重新读取
 *    主导 id；如果它与一致性已验证的空间不一致，则拒绝该批次，
 *    而不是写入当前碰巧占主导的那个空间。
 *  - **空计划不调用嵌入器。** 不只是优化：
 *    它是负对照，证明“没有候选”意味着“没有写入”，
 *    而不是“循环碰巧无事可做”。
 *  - **零向量或短向量绝不存储。** 两者都会静默破坏针对
 *    该行的每个查询的余弦相似度。
 *  - **单行绝不中止批次。** 嵌入或存储失败的行会
 *    被计数并跳过；其余仍会落盘，下一次轮询会重试缺口。
 */
import { errText } from "./types.js";
/**
 * 全零向量并非“没有信息”：对它计算余弦相似度是
 * 未定义的（0/0），有些读取器会变成 NaN，另一些会变成完美
 * 匹配。无论哪种都比缺少一行更糟，因此绝不存储。
 */
export function isUsableVector(vector, dims) {
    if (vector === undefined || vector.length !== dims)
        return false;
    // 必须扫描整个向量：在第一个
    // 非零项就提前 `return true`，永远不会到达后面的 NaN 或 Infinity，
    // 而后者正是会毁掉每次余弦比较的值。
    let anyNonZero = false;
    for (const value of vector) {
        if (!Number.isFinite(value))
            return false;
        if (value !== 0)
            anyNonZero = true;
    }
    return anyNonZero;
}
export async function runVectorBackfill(deps) {
    const empty = { created: 0, present: 0, skipped: 0, failed: 0, total: 0 };
    //（1）先为整个批次验证一致性。唯一的例外是首次写入者
    // 引导：空存储没有可供验证一致性的空间，因此
    // 只有调用方提供时，嵌入器的空间才成为目标。
    if (deps.parityModelId === null && deps.bootstrapModelId === undefined) {
        deps.journal.info('vector-lane', 'backfill skipped: shared-space parity is unproven', {
            outcome: 'backfill-parity-unproven',
            ...empty,
        });
        return { ...empty, reason: 'parity-unproven' };
    }
    const plan = deps.plan();
    if (plan === undefined)
        return { ...empty, reason: 'no-plan' };
    if (plan.candidates.length === 0) {
        return { ...empty, total: plan.total, reason: 'no-candidates' };
    }
    //（2）从存储重新读取计划空间；它必须是我们已验证的空间，
    // 或在尚无可验证内容时使用引导空间。
    const targetModelId = deps.parityModelId ?? deps.bootstrapModelId;
    if (targetModelId === undefined || plan.modelId !== targetModelId) {
        deps.journal.warn('vector-lane', 'backfill skipped: planned space is not the parity-proven space', {
            outcome: 'backfill-parity-mismatch',
            planned: plan.modelId,
            ...deps.parityModelId === null ? { bootstrap: targetModelId } : { proven: targetModelId },
        });
        return { ...empty, total: plan.total, reason: 'parity-mismatch' };
    }
    const bootstrap = deps.parityModelId === null;
    if (bootstrap) {
        deps.journal.info('vector-lane', 'backfill: creating the first embedding space', {
            outcome: 'backfill-bootstrap',
            modelId: targetModelId,
            total: plan.total,
        });
    }
    const batch = plan.candidates.slice(0, Math.max(1, deps.limit));
    const rows = deps.contents(batch).filter(row => row.content.trim().length > 0);
    if (rows.length === 0)
        return { ...empty, total: plan.total, reason: 'nothing-producible' };
    let vectors;
    try {
        vectors = await deps.embed(rows.map(row => row.content));
    }
    catch (error) {
        deps.journal.warn('vector-lane', `backfill embed failed: ${errText(error)}`, {
            outcome: 'backfill-embed-failed',
            attempted: rows.length,
        });
        return { ...empty, total: plan.total, reason: 'embed-failed' };
    }
    if (deps.isCancelled?.() === true) {
        return { ...empty, total: plan.total, reason: 'cancelled' };
    }
    let created = 0;
    let present = 0;
    let skipped = 0;
    let failed = 0;
    for (const [index, row] of rows.entries()) {
        if (deps.isCancelled?.() === true) {
            return { created, present, skipped, failed, total: plan.total, reason: 'cancelled' };
        }
        const vector = vectors[index];
        if (!isUsableVector(vector, deps.dims)) {
            skipped += 1;
            continue;
        }
        const stored = deps.store({ memoryId: row.id, modelId: plan.modelId, vector });
        if (!stored.ok) {
            failed += 1;
            continue;
        }
        if (stored.created === true)
            created += 1;
        else
            present += 1;
    }
    const outcome = {
        created,
        present,
        skipped,
        failed,
        total: plan.total,
    };
    deps.journal.info('vector-lane', `backfill: +${String(created)} vector(s) in the ${bootstrap ? 'new' : 'dominant'} space`
        + `${plan.total > batch.length ? ` (${String(plan.total - batch.length)} still missing)` : ''}`, {
        outcome: 'backfill',
        ...outcome,
        modelId: plan.modelId,
        batch: batch.length,
        ...outcome.skipped > 0 ? { skipped: outcome.skipped } : {},
        ...outcome.failed > 0 ? { failed: outcome.failed } : {},
    });
    return outcome;
}
