/** 零依赖 token 估算：CJK 约 1 字 1 token，其他文本约 4 字符 1 token。 */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK.test(ch)) cjk += 1;
    else if (ch.trim() !== '') other += 1;
  }
  return cjk + Math.ceil(other / 4);
}
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string') parts.push(block.text);
    else if (block && block.type === 'tool-call') parts.push(`\n[call ${block.name ?? ''} ${block.arguments ?? ''}]`);
  }
  return parts.join('');
}
export function totalTokens(t) {
  if (!t || typeof t !== 'object') return 0;
  return (Number(t.input) || 0) + (Number(t.cached) || 0) + (Number(t.cacheWrite) || 0) + (Number(t.output) || 0);
}
export const compactNumber = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
};
export const percent = (part, whole) => (whole > 0 && Number.isFinite(part) ? Math.round((part / whole) * 1000) / 10 : null);
