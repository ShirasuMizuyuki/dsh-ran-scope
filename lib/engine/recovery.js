/** 重启恢复：从 v2 session 日志重建隔间、展开状态与操作记录。 */
export function loadCompartments(store, sessionId, { includeUncommitted = false } = {}) {
  const lines = store.readSessionLines(sessionId);
  const map = new Map();
  for (const line of lines) {
    if (line.t === 'compartment' && line.compartment?.id) {
      const comp = { ...line.compartment };
      if (comp.status === undefined) comp.status = 'committed';
      map.set(comp.id, comp);
    } else if (line.t === 'operation' && line.compartmentId && map.has(line.compartmentId)) {
      const comp = map.get(line.compartmentId);
      if (line.op === 'expand') comp.expanded = true;
      else if (line.op === 'collapse') comp.expanded = false;
      else if (line.op === 'compress-failed') { comp.failed = true; comp.status = 'failed'; }
      else if (line.op === 'compress-commit' || line.op === 'compress') { comp.status = 'committed'; comp.failed = false; }
      else if (line.op === 'recomp') { comp.revision = (comp.revision ?? 0) + 1; comp.recompiled = true; }
      else if (line.op === 'compartment-updated' && line.compartment) { map.set(comp.id, { ...comp, ...line.compartment }); }
    } else if (line.t === 'compartment-update' && line.compartment?.id) {
      const prev = map.get(line.compartment.id) ?? { ...line.compartment };
      map.set(line.compartment.id, { ...prev, ...line.compartment });
    }
  }
  const list = [...map.values()].sort((a, b) => a.seqStart - b.seqStart || a.createdAt - b.createdAt);
  return includeUncommitted ? list : list.filter((c) => c.status === 'committed' && !c.failed);
}
export function markExpanded(store, sessionId, compartmentId, expanded, now) {
  store.appendSession(sessionId, { t: 'operation', at: now, op: expanded ? 'expand' : 'collapse', compartmentId });
}
export function updateCompartment(store, sessionId, compartment, now) {
  store.appendSession(sessionId, { t: 'compartment-update', at: now, compartment });
}
