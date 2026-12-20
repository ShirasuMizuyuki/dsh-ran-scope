import { listLiveSessions } from './list.js';
import { deleteSessions } from './delete.js';
import { planResidues, cleanResidues } from './residue.js';

/** 会话管理对外聚合：list / delete / residues / cleanResidues（活会话删除只走注入的宿主接缝）。 */
export function createSessionsManager({
  dshHome, ranscopeRoot = '', deleteSession, dshRunning, isRunning, getConfig, now = () => Date.now(), cacheMs = 5000,
} = {}) {
  let listCache = null;
  let residueCache = null;
  const running = () => (typeof dshRunning === 'function' ? Boolean(dshRunning()) : Boolean(dshRunning));
  const clearCache = () => { listCache = null; residueCache = null; };
  const fresh = (entry) => entry && (now() - entry.at) < cacheMs;
  return {
    invalidate: clearCache,
    list({ offset = 0, limit = 20, force = false } = {}) {
      const start = Math.max(0, Number(offset) || 0);
      const size = Math.max(1, Math.min(50, Number(limit) || 20));
      const key = `${start}:${size}`;
      if (!force && fresh(listCache) && listCache.key === key) return listCache.value;
      const value = listLiveSessions({ dshHome, offset: start, limit: size, isRunning });
      listCache = { key, value, at: now() };
      return value;
    },
    async delete(ids, opts = {}) {
      const res = await deleteSessions(ids, { confirm: opts.confirm === true, deleteSession });
      if (res?.ok) clearCache();
      return res;
    },
    residues({ force = false } = {}) {
      if (!force && fresh(residueCache)) return residueCache.value;
      const value = planResidues({ dshHome, ranscopeRoot, dshRunning: running(), now: now() });
      residueCache = { value, at: now() };
      return value;
    },
    cleanResidues(opts = {}) {
      const cfg = typeof getConfig === 'function' ? getConfig() : {};
      const res = cleanResidues({
        ...opts,
        dshHome, ranscopeRoot, dshRunning: running(),
        allowTombstonePurge: opts.allowTombstonePurge ?? cfg?.sessions?.allowTombstonePurge === true,
        allowWorkspaceFix: opts.allowWorkspaceFix ?? cfg?.sessions?.allowWorkspaceFix === true,
        now: now(),
      });
      if (res?.ok) clearCache();
      return res;
    },
  };
}
