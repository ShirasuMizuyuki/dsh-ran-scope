import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { safeParse } from '../core/json.js';

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const sourceOf = (provider, source) => (/relay|proxy|openrouter|中转/i.test(`${provider} ${source ?? ''}`) || source?.kind === 'relay') ? 'relay' : 'official';

function usageSample(event) {
  if (event.type === 'assistant/message') {
    const u = event.data?.usage;
    if (u && typeof u === 'object') return u;
  }
  const stream = event.data?.stream;
  if (Array.isArray(stream)) {
    for (let i = stream.length - 1; i >= 0; i -= 1) {
      const chunk = stream[i]?.chunk;
      if (chunk?.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') return chunk.usage;
    }
  }
  return null;
}

export function parseSessionLog(text, sessionFallback = '') {
  const records = [];
  let sessionId = sessionFallback;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const event = safeParse(line, null);
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'session' && typeof event.id === 'string') { sessionId = event.id; continue; }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue;
    const sample = usageSample(event);
    if (!sample) continue;
    const input = count(sample.inputTokens); const cached = count(sample.cacheReadTokens);
    const cacheWrite = count(sample.cacheWriteTokens); const output = count(sample.outputTokens);
    if (input + cached + cacheWrite + output <= 0) continue;
    const source = event.data?.message?.source ?? {};
    const provider = typeof source.provider === 'string' ? source.provider : '';
    const model = typeof source.model === 'string' && source.model !== '' ? source.model : 'unknown';
    records.push({
      schemaVersion: 1,
      sessionId,
      turn: String(event.data?.turn ?? ''),
      step: event.data?.step,
      model,
      provider,
      source: sourceOf(provider, source),
      input, cached, cacheWrite, output,
      cost: 0,
      seq: Number(event.seq) || 0,
      time: Number(event.time) || 0,
    });
  }
  return { sessionId, records };
}

function walkSessions(root) {
  const out = new Map();
  const visit = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { visit(full, depth + 1); continue; }
      const m = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(entry.name);
      if (!m) continue;
      const version = Number(m[1]);
      const key = full.slice(0, full.length - entry.name.length);
      const prev = out.get(key);
      if (!prev || version > prev.version || (version === prev.version && !m[2] && prev.file.endsWith('.zstd'))) out.set(key, { file: full, version });
    }
  };
  visit(root, 0);
  return [...out.values()].map((v) => v.file);
}

/** 增量扫描 $DSH_HOME/sessions：按 mtime+size 复用文件记录。 */
export function scanSessions(root, cachedFiles = {}, { force = false } = {}) {
  const files = {};
  const records = [];
  const unavailable = [];
  let paths = [];
  try { paths = walkSessions(root); } catch { unavailable.push(root); }
  for (const file of paths) {
    let st;
    try { st = statSync(file); } catch { unavailable.push(file); continue; }
    const cached = cachedFiles[file];
    if (!force && cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && Array.isArray(cached.records)) {
      files[file] = { mtimeMs: st.mtimeMs, size: st.size, records: cached.records };
      records.push(...cached.records);
      continue;
    }
    try {
      const raw = readFileSync(file);
      const text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
      const sessionFallback = file.split(/[\\/]/).find((part) => part.startsWith('session-')) ?? '';
      const parsed = parseSessionLog(text, sessionFallback);
      files[file] = { mtimeMs: st.mtimeMs, size: st.size, records: parsed.records };
      records.push(...parsed.records);
    } catch (error) {
      unavailable.push(file);
      if (cached && Array.isArray(cached.records)) {
        files[file] = { mtimeMs: st.mtimeMs, size: st.size, records: cached.records, stale: true, error: error?.message ?? String(error) };
        records.push(...cached.records);
      }
    }
  }
  // 日志缺失时沿用缓存并标记 stale。
  for (const [file, cached] of Object.entries(cachedFiles)) {
    if (files[file] || !Array.isArray(cached.records)) continue;
    files[file] = { ...cached, stale: true, missing: true };
    records.push(...cached.records);
    unavailable.push(file);
  }
  return { files, records, unavailable };
}
