import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const LIFECYCLE_DIR = '.dsh-go-lifecycle';
export const MUTATION_DIR = '_mutations';
export const TOMBSTONE_FILE = 'deleted.json';

export const sha256Hex = (text) => createHash('sha256').update(String(text)).digest('hex');
export const slotNameOfSession = (sessionId) => sha256Hex(String(sessionId));
export const controlDirOf = (dshHome) => join(String(dshHome), 'sessions', LIFECYCLE_DIR);

/** 墓碑目录字段校验：相对路径、恰好 2 段、无 ..、非绝对路径。 */
export function isValidTombstoneDirectory(rel) {
  if (typeof rel !== 'string' || rel === '') return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return false;
  if (rel.includes('\\')) return false;
  const parts = rel.split('/');
  if (parts.length !== 2) return false;
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
  }
  return true;
}

/**
 * 读取并校验墓碑：无效墓碑只报告、不跟随符号链接、不修改任何文件。
 * 返回 { exists, tombstones: [{slotName, slotPath, rel, id, workspace, version}], invalid, liveSlots }。
 */
export function loadTombstones(dshHome) {
  const controlDir = controlDirOf(dshHome);
  const tombstones = [];
  const invalid = [];
  let liveSlots = 0;
  if (!existsSync(controlDir)) return { exists: false, controlDir, tombstones, invalid, liveSlots };
  let names = [];
  try { names = readdirSync(controlDir).sort(); } catch { return { exists: true, controlDir, tombstones, invalid, liveSlots }; }
  for (const name of names) {
    if (name === MUTATION_DIR) continue;
    const slotPath = join(controlDir, name);
    let lst;
    try { lst = lstatSync(slotPath); } catch { continue; }
    if (lst.isSymbolicLink()) { invalid.push({ slotName: name, slotPath, reason: '墓碑槽是符号链接，已跳过' }); continue; }
    if (!lst.isDirectory()) continue;
    const marker = join(slotPath, TOMBSTONE_FILE);
    let markerStat;
    try { markerStat = lstatSync(marker); } catch { liveSlots += 1; continue; }
    if (markerStat.isSymbolicLink()) { invalid.push({ slotName: name, slotPath, reason: 'deleted.json 是符号链接，已跳过' }); continue; }
    if (!markerStat.isFile()) { liveSlots += 1; continue; }
    let rec;
    try { rec = JSON.parse(readFileSync(marker, 'utf8')); }
    catch { invalid.push({ slotName: name, slotPath, reason: '墓碑 JSON 无法解析，已跳过' }); continue; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) { invalid.push({ slotName: name, slotPath, reason: '墓碑记录不是对象，已跳过' }); continue; }
    if (rec.version !== 1) { invalid.push({ slotName: name, slotPath, reason: '墓碑 version 必须为 1，已跳过' }); continue; }
    if (!isValidTombstoneDirectory(rec.directory)) {
      invalid.push({ slotName: name, slotPath, reason: '墓碑 directory 字段不合法（需相对路径且恰好 2 段），已跳过' });
      continue;
    }
    const parts = rec.directory.split('/');
    tombstones.push({
      slotName: name, slotPath, rel: rec.directory, workspace: parts[0], id: parts[1], version: 1,
    });
  }
  return { exists: true, controlDir, tombstones, invalid, liveSlots };
}
