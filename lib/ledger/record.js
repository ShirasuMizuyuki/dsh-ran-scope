import { classifySource } from './classify.js';

export const countUsage = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** 从事件里取 usage（兼容直接 usage 与 stream 末尾 usage chunk）。 */
export function usageSampleOf(event) {
  if (!event || typeof event !== 'object') return null;
  const direct = event.data?.usage;
  if (direct && typeof direct === 'object') return direct;
  const stream = event.data?.stream;
  if (Array.isArray(stream)) {
    for (let i = stream.length - 1; i >= 0; i -= 1) {
      const chunk = stream[i]?.chunk;
      if (chunk?.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') return chunk.usage;
    }
  }
  return null;
}

/** UsageRecord schema 2：ledger 实时入账与文件扫描对同一事件分类一致。 */
export function usageRecordFromEvent(event, sessionId, { now = 0 } = {}) {
  if (!event || (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')) return null;
  const sample = usageSampleOf(event);
  if (!sample) return null;
  const input = countUsage(sample.inputTokens);
  const cached = countUsage(sample.cacheReadTokens);
  const cacheWrite = countUsage(sample.cacheWriteTokens);
  const output = countUsage(sample.outputTokens);
  if (input + cached + cacheWrite + output <= 0) return null;
  const source = event.data?.message?.source ?? {};
  const provider = typeof source.provider === 'string' ? source.provider : '';
  const model = typeof source.model === 'string' && source.model !== '' ? source.model : 'unknown';
  return {
    schemaVersion: 2,
    sessionId,
    turn: String(event.data?.turn ?? ''),
    step: event.data?.step,
    model,
    provider,
    source: classifySource(provider, source),
    input, cached, cacheWrite, output,
    cost: 0,
    seq: Number(event.seq) || 0,
    time: Number(event.time) || now,
  };
}
