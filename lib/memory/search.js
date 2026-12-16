const terms = (text) => {
  const out = [];
  const s = String(text ?? '').toLowerCase();
  for (const part of s.split(/[\s,，。；;:：!！?？()（）\[\]{}"'`~@#$%^&*+=|\\/<>]+/)) {
    if (!part) continue;
    out.push(part);
    if (/[\u2e80-\u9fff]/.test(part)) for (let i = 0; i < part.length - 1; i += 1) out.push(part.slice(i, i + 2));
  }
  return [...new Set(out)];
};
export function searchRecords(records, query, { limit = 20, category } = {}) {
  const qs = terms(query);
  const max = Math.max(1, Math.min(200, Number(limit) || 20));
  const scored = [];
  for (const record of records) {
    if (!record || typeof record.text !== 'string') continue;
    if (category && record.category !== category) continue;
    const hay = record.text.toLowerCase();
    let score = 0;
    for (const term of qs) if (hay.includes(term)) score += term.length >= 2 ? 2 : 1;
    if (qs.length === 0) score = 1;
    if (score > 0) scored.push({ ...record, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return scored.slice(0, max);
}
