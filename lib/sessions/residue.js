/**
 * 已删除会话残留体检/清理（cleanup-session-residue.py 行为规则的 JS 重构）。
 * 默认 dry-run；只走白名单、已核对目标；risky 只报告；L2/L3 需显式授权 + force。
 * 不跟随符号链接、不删活会话日志、不使用递归 rm。
 */
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { controlDirOf, loadTombstones } from './tombstones.js';
import { isLiveLogName, liveSessionIds } from './list.js';

const LOCK_NAME = 'session.lock';
const LOG_PREFIX = 'session-residue-cleanup-';
const SAFE_LEVELS = new Set(['L1', 'L2', 'L3']);

const isSymlink = (path) => {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
};
const isDir = (path) => {
  try { const st = lstatSync(path); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
};
const safeCacheName = (id) => {
  const text = String(id ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
  return text === '' || text === '.' || text === '..' ? 'default' : text;
};

/** 磁盘实际占用估算（blocks*512，递归目录，不跟随符号链接）。 */
export function blockUsage(path) {
  try {
    const st = lstatSync(path);
    let total = (Number(st.blocks) || 0) * 512 || (st.isFile() ? st.size : 0);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      for (const name of readdirSync(path)) total += blockUsage(join(path, name));
    }
    return total;
  } catch { return 0; }
}

function tokenCacheFiles(dshHome) {
  const dir = join(String(dshHome), 'cache', 'dsh-go-token-usage');
  return ['index.json', 'index.json.bak'].map((name) => ({ name, path: join(dir, name) })).filter((x) => existsSync(x.path));
}

function staleTokenKeys(path) {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const files = data?.files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
    return { data, total: Object.keys(files).length, stale: Object.keys(files).filter((key) => !existsSync(key)) };
  } catch { return null; }
}

function workspaceFileInfo(dshHome) {
  const path = join(String(dshHome), 'storages', 'workspace.json');
  if (!existsSync(path)) return null;
  if (isSymlink(path)) return { invalid: 'workspace.json 是符号链接，已跳过' };
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return { path, data };
  } catch { return { invalid: 'workspace.json 无法解析，已跳过' }; }
}

/** dry-run：只读盘点残留，不写盘。 */
export function planResidues({ dshHome, ranscopeRoot = '', dshRunning = false, now = Date.now() } = {}) {
  const home = String(dshHome ?? '');
  const items = [];
  const risky = [];
  const sessionsRoot = join(home, 'sessions');
  const controlDir = controlDirOf(home);
  const tomb = loadTombstones(home);
  const liveIds = liveSessionIds(home);
  const running = typeof dshRunning === 'function' ? Boolean(dshRunning()) : Boolean(dshRunning);

  if (!existsSync(sessionsRoot)) {
    risky.push({ id: 'sessions-root:missing', target: 'sessions', reason: '找不到 sessions 目录' });
  }

  for (const t of tomb.tombstones) {
    const dir = join(sessionsRoot, ...t.rel.split('/'));
    if (isSymlink(dir)) {
      risky.push({ id: `empty-dir:${t.rel}`, target: t.rel, reason: '残留目录是符号链接，未跟随' });
    } else if (existsSync(dir)) {
      if (!isDir(dir)) {
        risky.push({ id: `empty-dir:${t.rel}`, target: t.rel, reason: '残留路径不是目录' });
      } else {
        let entries = [];
        try { entries = readdirSync(dir).sort(); } catch (error) { risky.push({ id: `empty-dir:${t.rel}`, target: t.rel, reason: `目录列不出来：${error?.message ?? error}` }); }
        if (entries.length > 0) {
          const lockPath = join(dir, LOCK_NAME);
          let lockOk = false;
          try { const st = lstatSync(lockPath); lockOk = !st.isSymbolicLink() && st.isFile() && st.size === 0; } catch { /* no lock */ }
          if (entries.length === 1 && entries[0] === LOCK_NAME && lockOk) {
            items.push({
              schemaVersion: 1, id: `empty-dir:${t.rel}`, kind: 'empty-dir', level: 'L1',
              bytes: blockUsage(dir), count: 1, safe: true, target: t.rel,
              detail: '残留目录仅含 0 字节 session.lock',
            });
          } else {
            risky.push({
              id: `empty-dir:${t.rel}`, target: t.rel,
              reason: '目录不止空锁文件（可能是没删完的日志，应重新执行删除而不是手删）',
              entries,
            });
          }
        }
      }
    }
    // L2 墓碑槽本体
    items.push({
      schemaVersion: 1, id: `tombstone:${t.slotName}`, kind: 'tombstone', level: 'L2',
      bytes: blockUsage(t.slotPath), count: 1, safe: true, target: `.dsh-go-lifecycle/${t.slotName}`,
      detail: '删除墓碑槽会失去「已删会话 ID 不可复用、不会复活」的保证',
    });
    // 蓝镜自身缓存（可选，仅当有墓碑且无活会话日志时）
    if (ranscopeRoot && !liveIds.has(t.id)) {
      const cachedSession = safeCacheName(t.id);
      const files = [
        join(String(ranscopeRoot), 'sessions', `${cachedSession}.jsonl`),
        join(String(ranscopeRoot), 'sessions', `${cachedSession}.tags.json`),
      ].filter((f) => existsSync(f) && !isSymlink(f));
      if (files.length > 0) {
        items.push({
          schemaVersion: 1, id: `ranscope-cache:${t.id}`, kind: 'ranscope-cache', level: 'L1',
          bytes: files.reduce((n, f) => n + blockUsage(f), 0), count: files.length, safe: true,
          target: `蓝镜缓存 ${t.id.slice(-12)}`,
          detail: `已删除会话的蓝镜会话缓存（${files.length} 个文件；不动 usage/memory/balance/secrets）`,
        });
      }
    }
  }
  for (const inv of tomb.invalid) {
    risky.push({
      id: `tombstone-invalid:${inv.slotName}`, target: `.dsh-go-lifecycle/${inv.slotName}`,
      reason: inv.reason,
    });
  }

  // L1 token 用量缓存过期键（递归/解析失败跳过，不清理）
  for (const entry of tokenCacheFiles(home)) {
    if (isSymlink(entry.path)) { risky.push({ id: `token-cache:${entry.name}`, target: `cache/dsh-go-token-usage/${entry.name}`, reason: '缓存文件是符号链接，已跳过' }); continue; }
    const info = staleTokenKeys(entry.path);
    if (!info || info.stale.length === 0) continue;
    items.push({
      schemaVersion: 1, id: `token-cache:${entry.name}`, kind: 'token-cache', level: 'L1',
      bytes: blockUsage(entry.path), count: info.stale.length, safe: true,
      target: `cache/dsh-go-token-usage/${entry.name}`,
      detail: `${info.total} 条中 ${info.stale.length} 条指向不存在的日志`,
    });
  }

  // L1 会话项目缓存孤儿
  const projDir = join(home, 'storages', 'session_projcache', 'sessions');
  if (isDir(projDir)) {
    let files = [];
    try { files = readdirSync(projDir).sort(); } catch { files = []; }
    for (const name of files) {
      if (!name.startsWith('session-') || !name.endsWith('.json')) continue;
      const full = join(projDir, name);
      if (isSymlink(full) || !existsSync(full)) continue;
      let st; try { st = lstatSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      const stem = name.slice(0, -'.json'.length);
      if (liveIds.has(stem)) continue;
      items.push({
        schemaVersion: 1, id: `projcache:${name}`, kind: 'projcache', level: 'L1',
        bytes: blockUsage(full), count: 1, safe: true,
        target: `storages/session_projcache/sessions/${name}`,
        detail: `活会话集合中没有 ${stem}`,
      });
    }
  } else if (isSymlink(projDir)) {
    risky.push({ id: 'projcache:dir', target: 'storages/session_projcache/sessions', reason: '项目缓存目录是符号链接，已跳过' });
  }

  // L3 workspace.json 孤儿 sessionId
  const ws = workspaceFileInfo(home);
  if (ws?.invalid) risky.push({ id: 'workspace-id:invalid', target: 'storages/workspace.json', reason: ws.invalid });
  if (ws?.data) {
    const workspaces = ws.data?.tables?.workspaces;
    if (workspaces && typeof workspaces === 'object' && !Array.isArray(workspaces)) {
      for (const [wid, record] of Object.entries(workspaces)) {
        const ids = record?.sessionIds;
        if (!Array.isArray(ids)) continue;
        const dead = ids.filter((id) => typeof id === 'string' && !liveIds.has(id));
        if (dead.length === 0) continue;
        items.push({
          schemaVersion: 1, id: `workspace-id:${wid}`, kind: 'workspace-id', level: 'L3',
          bytes: 0, count: dead.length, safe: true,
          target: `storages/workspace.json#${wid}`,
          detail: `孤儿 sessionId ${dead.length} 个：${dead.slice(0, 2).join('、')}${dead.length > 2 ? '…' : ''}`,
        });
      }
    }
  }

  const totals = { L1: 0, L2: 0, L3: 0, bytes: 0 };
  for (const item of items) {
    if (!SAFE_LEVELS.has(item.level)) continue;
    totals[item.level] += 1;
    totals.bytes += Number(item.bytes) || 0;
  }
  return {
    schemaVersion: 1,
    generatedAt: now,
    dshRunning: running,
    liveSessions: liveIds.size,
    tombstones: tomb.tombstones.length,
    items,
    risky,
    totals,
  };
}

/** 逐层删除空残留目录：再次核对只有 0 字节、非符号链接的 session.lock。 */
function removeEmptySessionDir(dir) {
  if (isSymlink(dir) || !isDir(dir)) return false;
  const entries = readdirSync(dir).sort();
  if (entries.length !== 1 || entries[0] !== LOCK_NAME) return false;
  const lock = join(dir, LOCK_NAME);
  const st = lstatSync(lock);
  if (st.isSymbolicLink() || !st.isFile() || st.size !== 0) return false;
  unlinkSync(lock);
  rmdirSync(dir);
  return true;
}

/** 受控逐层删除目录（不跟随符号链接；槽内含符号链接时拒绝）。 */
function removeTreeSafe(path) {
  if (isSymlink(path)) throw new Error('目标是符号链接，拒绝删除');
  const st = lstatSync(path);
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (isSymlink(child)) throw new Error('目录内含符号链接，拒绝删除');
      const cst = lstatSync(child);
      if (cst.isDirectory()) removeTreeSafe(child);
      else unlinkSync(child);
    }
    rmdirSync(path);
    return;
  }
  unlinkSync(path);
}

function cleanupLogPath(dshHome, now) {
  const d = new Date(now);
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const dir = join(String(dshHome), 'cache');
  let seq = 1;
  let file = join(dir, `${LOG_PREFIX}${stamp}.log`);
  while (existsSync(file)) {
    seq += 1;
    file = join(dir, `${LOG_PREFIX}${stamp}-${seq}.log`);
  }
  return file;
}

function applyTokenCache(path, staleKeys) {
  const backup = `${path}.pre-cleanup`;
  copyFileSync(path, backup);
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const files = data.files && typeof data.files === 'object' ? data.files : {};
  let removed = 0;
  for (const key of staleKeys) {
    if (Object.hasOwn(files, key)) { delete files[key]; removed += 1; }
  }
  data.files = files;
  const tmp = `${path}.cleanup.tmp`;
  writeFileSync(tmp, JSON.stringify(data), 'utf8');
  renameSync(tmp, path);
  return { backup, removed };
}

/**
 * 残留清理（显式 apply+confirm）。重新体检后按当前状态执行，单项失败不影响其它项。
 * 无 apply/confirm 不写盘；risky 永不清理；L2/L3 需配置授权 + 运行中 force。
 */
export function cleanResidues(options = {}) {
  const {
    dshHome, ranscopeRoot = '', apply = false, confirm = false, force = false,
    itemIds, kinds, level, allowTombstonePurge = false, allowWorkspaceFix = false,
    dshRunning = false, now = Date.now(),
  } = options;
  if (apply !== true || confirm !== true) {
    return { ok: false, code: 'RANSCOPE_CONFIRM_REQUIRED', message: '清理残留需要 apply:true 与 confirm:true，默认只做 dry-run 体检', details: null };
  }
  const plan = planResidues({ dshHome, ranscopeRoot, dshRunning, now });
  const byId = new Map(plan.items.map((i) => [i.id, i]));
  const riskyIds = new Set(plan.risky.map((r) => r.id));
  let selected = [];
  if (Array.isArray(itemIds) && itemIds.length > 0) {
    const picked = [];
    for (const id of itemIds) {
      if (typeof id !== 'string' || id === '') return { ok: false, code: 'RANSCOPE_RESIDUE_UNSAFE', message: '清理项 ID 无效', details: null };
      if (riskyIds.has(id)) return { ok: false, code: 'RANSCOPE_RESIDUE_UNSAFE', message: `risky 项只报告不可清理：${id}`, details: { id } };
      const item = byId.get(id);
      if (!item) return { ok: false, code: 'RANSCOPE_RESIDUE_UNSAFE', message: `清理项不存在或已过期：${id}`, details: { id } };
      picked.push(item);
    }
    selected = picked;
  } else if (Array.isArray(kinds) && kinds.length > 0) {
    const wanted = new Set(kinds);
    selected = plan.items.filter((i) => wanted.has(i.kind));
  } else if (typeof level === 'string' && SAFE_LEVELS.has(level)) {
    selected = plan.items.filter((i) => i.level === level && i.kind !== 'ranscope-cache');
  } else {
    selected = plan.items.filter((i) => i.level === 'L1' && i.kind !== 'ranscope-cache');
  }
  // 去重
  const seen = new Set();
  selected = selected.filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)));

  const hasTombstone = selected.some((i) => i.kind === 'tombstone');
  const hasWorkspace = selected.some((i) => i.kind === 'workspace-id');
  if (hasTombstone && allowTombstonePurge !== true) {
    return { ok: false, code: 'RANSCOPE_FORCE_REQUIRED', message: '未开启墓碑清理授权（sessions.allowTombstonePurge），不能清理 L2 墓碑槽', details: null };
  }
  if (hasWorkspace && allowWorkspaceFix !== true) {
    return { ok: false, code: 'RANSCOPE_FORCE_REQUIRED', message: '未开启 workspace.json 修复授权（sessions.allowWorkspaceFix），不能清理 L3 孤儿 ID', details: null };
  }
  const running = typeof dshRunning === 'function' ? Boolean(dshRunning()) : Boolean(plan.dshRunning);
  if ((hasTombstone || hasWorkspace) && running && force !== true) {
    return { ok: false, code: 'RANSCOPE_FORCE_REQUIRED', message: 'DSH 正在运行，清理 L2/L3 需要 force:true 强制确认', details: null };
  }

  const result = {
    schemaVersion: 1, ok: true, freedBytes: 0, removedDirs: 0, tokenStaleRemoved: 0,
    projcacheRemoved: 0, ranscopeCacheRemoved: 0, tombstonesRemoved: 0, workspaceFixed: 0,
    risky: plan.risky, logFile: '', backups: [], items: [],
  };
  const record = (kind, ok, message) => { result.items.push({ kind, ok, message }); };
  const liveIds = liveSessionIds(dshHome);
  const sessionsRoot = join(String(dshHome), 'sessions');
  const controlDir = controlDirOf(dshHome);

  for (const item of selected) {
    try {
      if (item.kind === 'empty-dir') {
        const rel = item.id.slice('empty-dir:'.length);
        const dir = join(sessionsRoot, ...rel.split('/'));
        const ok = removeEmptySessionDir(dir);
        if (ok) { result.removedDirs += 1; result.freedBytes += item.bytes; record('empty-dir', true, `已删除 ${rel}`); }
        else record('empty-dir', false, `再次核对未通过，跳过 ${rel}`);
      } else if (item.kind === 'token-cache') {
        const name = item.id.slice('token-cache:'.length);
        const path = join(String(dshHome), 'cache', 'dsh-go-token-usage', name);
        const info = staleTokenKeys(path);
        if (!info || info.stale.length === 0) { record('token-cache', true, `${name} 已无过期键`); continue; }
        const before = blockUsage(path);
        const applied = applyTokenCache(path, info.stale);
        result.backups.push(applied.backup);
        result.tokenStaleRemoved += applied.removed;
        result.freedBytes += Math.max(0, before - blockUsage(path));
        record('token-cache', true, `${name} 删除 ${applied.removed} 条过期键`);
      } else if (item.kind === 'projcache') {
        const name = item.id.slice('projcache:'.length);
        const path = join(String(dshHome), 'storages', 'session_projcache', 'sessions', name);
        if (isSymlink(path) || !existsSync(path)) { record('projcache', false, `${name} 不存在或是符号链接，跳过`); continue; }
        unlinkSync(path);
        result.projcacheRemoved += 1;
        result.freedBytes += item.bytes;
        record('projcache', true, `已删除 ${name}`);
      } else if (item.kind === 'ranscope-cache') {
        const sessionId = item.id.slice('ranscope-cache:'.length);
        const cached = safeCacheName(sessionId);
        const files = [
          join(String(ranscopeRoot), 'sessions', `${cached}.jsonl`),
          join(String(ranscopeRoot), 'sessions', `${cached}.tags.json`),
        ];
        let removed = 0;
        for (const f of files) {
          if (!existsSync(f) || isSymlink(f)) continue;
          unlinkSync(f);
          removed += 1;
        }
        result.ranscopeCacheRemoved += removed;
        result.freedBytes += item.bytes;
        record('ranscope-cache', true, `已删除蓝镜缓存 ${removed} 个文件`);
      } else if (item.kind === 'tombstone') {
        const slot = item.id.slice('tombstone:'.length);
        if (!/^[a-f0-9]{64}$/.test(slot)) { record('tombstone', false, '墓碑槽名不合法，跳过'); continue; }
        removeTreeSafe(join(controlDir, slot));
        result.tombstonesRemoved += 1;
        result.freedBytes += item.bytes;
        record('tombstone', true, `已删除墓碑槽 ${slot.slice(0, 12)}…`);
      } else if (item.kind === 'workspace-id') {
        // 汇总到下方一次性写回；这里只做标记
        record('workspace-id', true, '已加入 workspace.json 写回批次');
      } else {
        record(item.kind, false, '未知清理项，跳过');
      }
    } catch (error) {
      record(item.kind, false, `清理失败：${error?.message ?? error}`);
    }
  }

  // L3 workspace.json：按当前活会话重新计算，一次备份一次原子写回
  const wsItems = selected.filter((i) => i.kind === 'workspace-id');
  if (wsItems.length > 0) {
    try {
      const path = join(String(dshHome), 'storages', 'workspace.json');
      if (isSymlink(path) || !existsSync(path)) throw new Error('workspace.json 不存在或是符号链接');
      const data = JSON.parse(readFileSync(path, 'utf8'));
      let changed = 0;
      for (const item of wsItems) {
        const wid = item.id.slice('workspace-id:'.length);
        const ws = data?.tables?.workspaces?.[wid];
        if (!ws || !Array.isArray(ws.sessionIds)) continue;
        const before = ws.sessionIds.length;
        ws.sessionIds = ws.sessionIds.filter((id) => typeof id !== 'string' || liveIds.has(id));
        changed += before - ws.sessionIds.length;
      }
      if (changed > 0) {
        const backup = join(String(dshHome), 'storages', 'workspace.json.pre-cleanup');
        copyFileSync(path, backup);
        result.backups.push(backup);
        const tmp = join(String(dshHome), 'storages', 'workspace.json.cleanup.tmp');
        writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        renameSync(tmp, path);
        result.workspaceFixed += changed;
        record('workspace-id', true, `workspace.json 去掉 ${changed} 个孤儿 sessionId`);
      } else {
        record('workspace-id', true, 'workspace.json 已无孤儿 sessionId');
      }
    } catch (error) {
      record('workspace-id', false, `workspace.json 写回失败：${error?.message ?? error}`);
    }
  }

  // 清单日志
  try {
    const logFile = cleanupLogPath(dshHome, now);
    mkdirSync(join(String(dshHome), 'cache'), { recursive: true });
    writeFileSync(logFile, JSON.stringify({
      time: new Date(now).toISOString(),
      removed_dirs: selected.filter((i) => i.kind === 'empty-dir').map((i) => i.target),
      risky: plan.risky.map((r) => r.target || r.id),
      token_cache: selected.filter((i) => i.kind === 'token-cache').map((i) => ({ file: i.target.split('/').pop(), stale: i.count })),
      projcache: selected.filter((i) => i.kind === 'projcache').map((i) => i.target.split('/').pop()),
      ranscope_cache: selected.filter((i) => i.kind === 'ranscope-cache').map((i) => i.target),
      purge_tombstones: hasTombstone,
      tombstones_removed: result.tombstonesRemoved,
      workspace_fixed: hasWorkspace,
      workspace_removed: result.workspaceFixed,
      backups: result.backups,
    }, null, 2), 'utf8');
    result.logFile = logFile;
  } catch (error) {
    record('log', false, `清单日志写入失败：${error?.message ?? error}`);
  }
  return result;
}

export { SAFE_LEVELS };
export const RESIDUE_LOG_PREFIX = LOG_PREFIX;
