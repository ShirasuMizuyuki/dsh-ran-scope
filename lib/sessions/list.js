import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

function titleFromLog(filePath) {
  if (!filePath.endsWith('.jsonl')) return '';
  try {
    const text = readFileSync(filePath, 'utf8').slice(0, 65536);
    for (const line of text.split('\n').slice(0, 8)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const title = obj?.title ?? obj?.data?.title ?? obj?.data?.header?.title ?? obj?.header?.title ?? obj?.data?.session?.title;
      if (typeof title === 'string' && title.trim() !== '') return title.trim().slice(0, 80);
    }
  } catch { /* 标题只是展示信息 */ }
  return '';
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
      out.push({
        sessionId: sessEntry.name,
        title: titleFromLog(join(sessPath, logs.find((n) => !n.endsWith('.zstd')) ?? logs[0])),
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
