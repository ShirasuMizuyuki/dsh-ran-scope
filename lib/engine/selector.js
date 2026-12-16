/** 选择要压缩的连续前缀：跳过 system/developer/占位/已覆盖，保护尾部与工具调用配对。 */
const PROTECTED_ROLE = (node) => node.role === 'system' || node.role === 'developer' || node.protected === true;
const SKIP = (node) => PROTECTED_ROLE(node) || node.isPlaceholder === true || node.compacted === true;

export function selectRange(nodes, { profileDef, maxInputTokens = 24000 } = {}) {
  const total = nodes.length;
  if (total === 0) return { ok: false, reason: 'empty-surface' };
  let start = 0;
  while (start < total && SKIP(nodes[start])) start += 1;
  if (start >= total) return { ok: false, reason: 'no-eligible-nodes' };
  let end = total - (profileDef?.tailProtect ?? 16);
  if (end <= start) return { ok: false, reason: 'all-protected-tail' };
  // 编程档另外保护最近 8 条工具结果。
  if (profileDef?.id === 'coding') {
    let seen = 0;
    for (let i = total - 1; i >= start && seen < 8; i -= 1) if (nodes[i].role === 'tool') { seen += 1; end = Math.min(end, i); }
    if (end <= start) return { ok: false, reason: 'tools-protected' };
  }
  // 遇到 system/developer 或占位节点即截断，保证替换范围连续且不破坏基线。
  for (let i = start; i < end; i += 1) if (SKIP(nodes[i])) { end = i; break; }
  // 工具调用与结果不能拆开：候选内的 callId 必须都有结果也在候选内。
  for (let guard = 0; guard < 64; guard += 1) {
    const callIds = new Set();
    const resultIds = new Set();
    for (let i = start; i < end; i += 1) {
      const node = nodes[i];
      for (const id of node.callIds ?? []) callIds.add(id);
      if (node.role === 'tool' && node.callId) resultIds.add(node.callId);
    }
    let missingAt = -1;
    for (const id of callIds) if (!resultIds.has(id)) missingAt = Math.max(missingAt, start);
    if (missingAt < 0) break;
    // 回退到最后一条带未闭合调用的 assistant 节点之前
    let cut = end;
    for (let i = end - 1; i >= start; i -= 1) {
      const node = nodes[i];
      if ((node.callIds ?? []).some((id) => !resultIds.has(id))) { cut = i; break; }
    }
    if (cut >= end) cut = end - 1;
    if (cut <= start) return { ok: false, reason: 'tool-pair-boundary' };
    end = cut;
  }
  // 输入 token 上限：取最早连续前缀。
  let covered = 0;
  let count = 0;
  let limitEnd = end;
  const cap = Number.isFinite(maxInputTokens) && maxInputTokens > 0 ? maxInputTokens : 24000;
  for (let i = start; i < end; i += 1) {
    const tokens = Number(nodes[i].tokens) || 0;
    if (covered + tokens > cap) {
      limitEnd = i;
      // 若截断切开工具调用-结果，继续回退到调用节点之前。
      const partialIds = new Set();
      for (let j = start; j < limitEnd; j += 1) for (const id of nodes[j].callIds ?? []) partialIds.add(id);
      const resultIds = new Set();
      for (let j = start; j < limitEnd; j += 1) if (nodes[j].role === 'tool' && nodes[j].callId) resultIds.add(nodes[j].callId);
      let bad = -1;
      for (let j = limitEnd - 1; j >= start; j -= 1) {
        if ((nodes[j].callIds ?? []).some((id) => !resultIds.has(id))) { bad = j; break; }
      }
      if (bad >= 0) limitEnd = bad;
      break;
    }
    covered += tokens;
    count += 1;
  }
  if (count < 4 || covered < 2000) return { ok: false, reason: 'too-small', count, coveredTokens: covered };
  const seqs = [];
  for (let i = start; i < limitEnd; i += 1) seqs.push(nodes[i].seq);
  if (seqs.length === 0) return { ok: false, reason: 'empty-range' };
  return { ok: true, start, end: limitEnd, seqs, count, coveredTokens: covered, startSeq: seqs[0], endSeq: seqs[seqs.length - 1], protectedTail: total - limitEnd };
}
