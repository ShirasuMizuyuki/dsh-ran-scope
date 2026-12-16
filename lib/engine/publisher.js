import { validateCompartment } from '../core/validate.js';
import { newCompactionId } from '../core/ids.js';
import { estimateTokens } from '../core/tokens.js';

export function summaryTextOf(comp) {
  const s = comp.summary ?? {};
  return `[compacted ${comp.id}]\n${s.p1 ?? ''}\n隔间引用：${comp.id}（${comp.profile} · seq ${comp.seqStart}-${comp.seqEnd} · 原文已保存，可用 ctx_expand 展开）`;
}

/** 发布链路：先落 store 与原文快照，再写宿主压缩事件与表层替换，最后提升记忆。 */
export class Publisher {
  constructor({ store, memory, emitter, logger, getConfig }) { this.store = store; this.memory = memory; this.emitter = emitter; this.logger = logger; this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({}); }
  async publish({ sessionId, profile, plan, output, surface, now, sourceCommandId, provider, model, rawText, signal }) {
    const id = newCompactionId(now);
    const originalRef = `orig_${id.slice(3)}`;
    const compartment = {
      schemaVersion: 1,
      id,
      sessionId,
      profile,
      seqStart: plan.startSeq,
      seqEnd: plan.endSeq,
      summary: { ...output.summary },
      ledger: output.ledger,
      importance: output.importance ?? 0,
      coveredTokens: plan.coveredTokens,
      summaryTokens: estimateTokens(summaryTextOf({ id, summary: output.summary })),
      originalRef,
      createdAt: now,
      expanded: false,
      status: 'pending',
    };
    const check = validateCompartment(compartment);
    if (!check.ok) throw new Error(`invalid compartment: ${check.errors.join('; ')}`);
    this.store.ensure();
    // 先以 pending 落盘原文，宿主提交成功后再标记 committed；失败标记 failed，查询/面板不显示。
    this.store.appendSession(sessionId, { t: 'compartment', compartment });
    this.store.writeOriginal(originalRef, { schemaVersion: 1, sessionId, compartmentId: id, seqs: plan.seqs, nodes: plan.originalNodes ?? [] });
    this.store.appendSession(sessionId, { t: 'facts', compartmentId: id, facts: output.facts ?? [], userDirectives: output.userDirectives ?? [], events: output.events ?? [], openQuestions: output.openQuestions ?? [] });
    const text = summaryTextOf(compartment);
    let publishResult;
    try {
      publishResult = await surface.commitCompaction({
        sessionId,
        compartmentId: id,
        summaryText: text,
        seqs: plan.seqs,
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        shadowedTokens: plan.coveredTokens,
        provider: provider ?? 'unknown',
        model: model ?? 'unknown',
        rawText: rawText ?? text,
        sourceCommandId,
        signal,
      });
    } catch (error) {
      this.store.appendSession(sessionId, { t: 'operation', at: now, op: 'compress-failed', compartmentId: id, error: error?.message ?? String(error) });
      this.emitter?.emit('compression:failed', { sessionId, stage: 'publish', code: 'RANSCOPE_PUBLISH_FAILED', message: error?.message ?? String(error), compartmentId: id });
      throw error;
    }
    this.store.appendSession(sessionId, { t: 'operation', at: now, op: 'compress-commit', compartmentId: id, sourceCommandId: sourceCommandId ?? null });
    compartment.status = 'committed';
    this.emitter?.emit('compartment:created', { sessionId, compartment });
    // 记忆提升：遵守配置 memory.autoPromote / promoteThreshold（失败不影响主线）。
    try {
      const memCfg = this.getConfig()?.memory ?? {};
      const autoPromote = memCfg.autoPromote !== false;
      const threshold = Number.isFinite(memCfg.promoteThreshold) ? memCfg.promoteThreshold : 60;
      const promoted = [];
      if (autoPromote) {
        for (const fact of output.facts ?? []) {
          const isDirective = fact.category === 'USER_DIRECTIVE';
          if (isDirective || (output.importance ?? 0) >= threshold || (fact.importance ?? 0) >= threshold) {
            const record = await this.memory.propose({
              schemaVersion: 1,
              scope: 'session',
              category: fact.category,
              text: fact.text,
              source: id,
              importance: fact.importance ?? output.importance ?? threshold,
              createdAt: now,
              sessionId,
            }, { workspace: plan.workspace });
            if (record) promoted.push(record);
          }
        }
        for (const directive of output.userDirectives ?? []) {
          const text = typeof directive === 'string' ? directive : directive?.text;
          if (typeof text !== 'string' || text.trim() === '' || 100 < threshold) continue;
          const record = await this.memory.propose({ schemaVersion: 1, scope: 'project', category: 'USER_DIRECTIVE', text: text.trim(), source: id, importance: 100, createdAt: now, sessionId }, { workspace: plan.workspace });
          if (record) promoted.push(record);
        }
      }
      if (promoted.length > 0) this.emitter?.emit('memory:promoted', { sessionId, compartmentId: id, records: promoted });
    } catch (error) {
      this.logger?.warn?.(`ranscope: memory promote failed: ${error?.message ?? error}`);
    }
    return { compartment, publishResult };
  }
}
