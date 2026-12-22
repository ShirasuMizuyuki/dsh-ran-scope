import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { safeParse } from '../core/json.js';
import { usageRecordFromEvent } from './record.js';

export function parseSessionLog(text, sessionFallback = '') {
  const records = [];
  let sessionId = sessionFallback;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const event = safeParse(line, null);
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'session' && typeof event.id === 'string') { sessionId = event.id; continue; }
    const record = usageRecordFromEvent(event, sessionId, { now: 0 });
    if (record) records.push(record);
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
  for (const [file, cached] of Object.entries(cachedFiles)) {
    if (files[file] || !Array.isArray(cached.records)) continue;
    files[file] = { ...cached, stale: true, missing: true };
    records.push(...cached.records);
    unavailable.push(file);
  }
  return { files, records, unavailable };
}
