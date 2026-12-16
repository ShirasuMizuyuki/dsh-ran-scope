/** 表层写操作：只在 DSH 适配器内触碰 Session.append / 压缩事件契约。 */
import { RanScopeError } from '../../core/errors.js';
export function createSurface({ resolveSession, logger }) {
  return {
    /** 写 compaction/start → compaction/summary → user/message 替换 → compaction/end。 */
    async commitCompaction({ sessionId, compartmentId, summaryText, seqs, startSeq, endSeq, shadowedTokens, provider, model, rawText, sourceCommandId }) {
      const session = await resolveSession(sessionId, seqs);
      if (!session) throw new RanScopeError('RANSCOPE_SESSION_NOT_LIVE', '会话不在实时状态，请打开会话后重试');
      if (typeof session.append !== 'function') throw new RanScopeError('RANSCOPE_SESSION_NOT_WRITABLE', '当前会话不可写');
      const content = [{ type: 'text', text: summaryText }];
      const base = { compactionId: compartmentId, ...(sourceCommandId ? { sourceCommandId } : {}), turn: null };
      const startEvent = session.append('compaction/start', { ...base });
      let summaryEvent; let replacement; let endEvent;
      try {
        const rawOutput = [{ type: 'text', text: typeof rawText === 'string' && rawText ? rawText : summaryText }];
        summaryEvent = session.append('compaction/summary', {
          ...base,
          summary: content,
          shadowedRange: { start: startSeq, end: endSeq },
          shadowedSeqs: [...seqs],
          shadowedTokenCount: shadowedTokens,
          provider: provider || 'unknown',
          model: model || 'unknown',
          rawOutput,
        });
        replacement = session.append('user/message', {
          id: `rc-${compartmentId}-${Date.now()}`,
          role: 'user',
          content: [...content],
          source: { kind: 'compact-checkpoint', compactionId: compartmentId, ...(sourceCommandId ? { sourceCommandId } : {}) },
        }, {
          surfaceOp: { op: 'replace', startSeq, endSeq },
          sourceEventSeqs: [...seqs],
        });
        endEvent = session.append('compaction/end', { ...base });
      } catch (error) {
        try { if (summaryEvent) session.append('compaction/end', { ...base, error: error?.message ?? String(error) }); } catch { /* fail-closed */ }
        throw error;
      }
      return { startSeq: startEvent.seq, summarySeq: summaryEvent.seq, replaceSeq: replacement.seq, endSeq: endEvent.seq };
    },
    async reduceToolResult(ref) {
      if (!ref || typeof ref !== 'object') throw new Error('toolResultRef must be an object');
      const session = await resolveSession(ref.sessionId, ref.seq ? [ref.seq] : []);
      if (!session) throw new RanScopeError('RANSCOPE_SESSION_NOT_LIVE', '会话不在实时状态，请打开会话后重试');
      const events = session.snapshotEvents();
      const target = events.find((e) => e.seq === ref.seq && e.type === 'tool/result');
      if (!target) throw new Error('tool result not found');
      const msg = target.data.message;
      const text = `[dropped ${ref.tag ?? `seq-${ref.seq}`}]`;
      const replacement = session.append('tool/result', {
        turn: target.data.turn, step: target.data.step,
        message: { ...msg, content: [{ type: 'text', text }] },
        ...(target.data.error !== undefined ? { error: target.data.error } : {}),
        ...(target.data.meta !== undefined ? { meta: target.data.meta } : {}),
      }, { surfaceOp: { op: 'replace', startSeq: ref.seq, endSeq: ref.seq }, sourceEventSeqs: [target.seq] });
      return { seq: replacement.seq, originalSeq: target.seq };
    },
    async expandCompartment() { return { ok: true, note: '原文通过 ctx_expand 返回，不重写表层' }; },
  };
}
