import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

/** 活会话日志：session* 且含 .jsonl（含 .zstd），非 .tmp。 */
export function isLiveLogName(name) {
  return typeof name === 'string' && name.startsWith('session') && name.includes('.jsonl') && !name.includes('.tmp');
}

const safeIsDir = (path) => {
  try { const st = lstatSync(path); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
};
const safeIsFile = (path) => {
  try { const st = lstatSync(path); return st.isFile() && !st.isSymbolicLink(); } catch { return false; }
};

/** 标题缓存：文件 mtime/size 不变时不重复解压或重复解析。 */
const titleCache = new Map();
const rememberTitle = (key, stamp, title) => {
  if (titleCache.size >= 512) titleCache.delete(titleCache.keys().next().value);
  titleCache.set(key, { ...stamp, title });
};

function titleFromText(text) {
  for (const line of String(text ?? '').split('\n')) {
    if (!line.includes('"title"') && !line.includes('session/title')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const title = obj?.type === 'session/title'
      ? obj?.data?.title
      : (obj?.title ?? obj?.data?.title ?? obj?.data?.header?.title ?? obj?.header?.title ?? obj?.data?.session?.title);
    if (typeof title === 'string' && title.trim() !== '') return title.trim().slice(0, 80);
  }
  return '';
}

/** 宿主会把会话日志压成 .jsonl.zstd，标题在 session/title 事件里（通常晚于第 8 行）。 */
function titleFromLog(filePath) {
  if (!filePath.endsWith('.jsonl') && !filePath.endsWith('.zstd')) return '';
  let st;
  try { st = statSync(filePath); } catch { return ''; }
  const cached = titleCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.title;
  let text = '';
  try {
    const raw = readFileSync(filePath);
    text = filePath.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
  } catch { /* 标题只是展示信息 */ }
  const title = titleFromText(text);
  rememberTitle(filePath, { mtimeMs: st.mtimeMs, size: st.size }, title);
  return title;
}

/** 宿主会话投影缓存里有当前标题（含用户改名），优先读取它，避免每次解压日志。 */
function titleFromProjcache(dshHome, sessionId) {
  const file = join(String(dshHome), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  let st;
  try { st = statSync(file); } catch { return ''; }
  const key = `proj:${file}`;
  const cached = titleCache.get(key);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.title;
  let title = '';
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const rows = raw?.record?.rows ?? {};
    const val = rows?.title?.val;
    if (typeof val === 'string') title = val.trim().slice(0, 80);
    else if (val && typeof val === 'object' && typeof val.title === 'string') title = val.title.trim().slice(0, 80);
    if (title === '') {
      const snap = rows?.titleSnapshot?.val;
      if (snap && typeof snap.title === 'string') title = snap.title.trim().slice(0, 80);
    }
  } catch { /* 缓存损坏时回退日志，不影响展示 */ }
  rememberTitle(key, { mtimeMs: st.mtimeMs, size: st.size }, title);
  return title;
}

/** 遍历 $DSH_HOME/sessions/<workspace>/<session>/ 找出有正文日志的活会话。 */
export function scanLiveSessions(dshHome) {
  const root = join(String(dshHome), 'sessions');
  const out = [];
  if (!safeIsDir(root)) return out;
  let workspaces = [];
  try { workspaces = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const wsEntry of workspaces) {
    if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink() || wsEntry.name.startsWith('.')) continue;
    const wsPath = join(root, wsEntry.name);
    if (!safeIsDir(wsPath)) continue;
    let sessionEntries = [];
    try { sessionEntries = readdirSync(wsPath, { withFileTypes: true }); } catch { continue; }
    for (const sessEntry of sessionEntries) {
      if (!sessEntry.isDirectory() || sessEntry.isSymbolicLink()) continue;
      const sessPath = join(wsPath, sessEntry.name);
      if (!safeIsDir(sessPath)) continue;
      let files = [];
      try { files = readdirSync(sessPath); } catch { continue; }
      const logs = files.filter(isLiveLogName);
      if (logs.length === 0) continue;
      let updatedAt = 0;
      let sizeBytes = 0;
      for (const file of logs) {
        try {
          const st = statSync(join(sessPath, file));
          updatedAt = Math.max(updatedAt, st.mtimeMs || 0);
          sizeBytes += Number(st.size) || 0;
        } catch { /* ignore */ }
      }
      const sessionId = sessEntry.name;
      const title = titleFromProjcache(dshHome, sessionId)
        || titleFromLog(join(sessPath, logs.find((n) => !n.endsWith('.zstd')) ?? logs[0]));
      out.push({
        sessionId,
        title,
        workspace: wsEntry.name,
        updatedAt,
        sizeBytes,
        logs,
      });
    }
  }
  out.sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.sessionId).localeCompare(String(b.sessionId)));
  return out;
}

export function liveSessionIds(dshHome) {
  return new Set(scanLiveSessions(dshHome).map((s) => s.sessionId));
}

function sessionSummary(s, isRunning) {
  const running = Boolean(isRunning?.(s.sessionId));
  return {
    schemaVersion: 1,
    sessionId: s.sessionId,
    title: s.title ?? '',
    workspace: s.workspace ?? '',
    updatedAt: Number(s.updatedAt) || 0,
    sizeBytes: Number(s.sizeBytes) || 0,
    live: true,
    running,
    deletable: !running,
    reason: running ? '会话正在运行，无法删除' : '',
  };
}

/** 活会话摘要列表：每页 ≤ 50，按更新时间倒序。 */
export function listLiveSessions({ dshHome, offset = 0, limit = 20, isRunning } = {}) {
  const all = scanLiveSessions(dshHome).map((s) => sessionSummary(s, isRunning));
  const start = Math.max(0, Number(offset) || 0);
  const size = Math.max(1, Math.min(50, Number(limit) || 20));
  return { total: all.length, offset: start, limit: size, sessions: all.slice(start, start + size) };
}

export { safeIsFile };
