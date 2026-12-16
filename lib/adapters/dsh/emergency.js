import { snapshotOfSession } from './host.js';

/** F4：上下文溢出应急回收：只丢弃受保护尾部之外最旧的工具结果，失败不抛给宿主。 */
export function createEmergency({ core, surface, activeSessions, logger, hub }) {
  const attempted = new Set();
  async function reclaim(session, payload) {
    const sessionId = session.id;
    const snapshot = snapshotOfSession(session);
    const config = core.api.config.get();
    if (config.engine.enabled === 'off') return { seqs: [], reason: 'engine-off' };
    const resolved = core.internal.resolveProfile(sessionId, snapshot);
    const def = core.internal.profiles.get(resolved.profile) ?? core.internal.profiles.get('writing');
    const cfgTail = config.engine.protectTail?.[resolved.profile];
    const tailProtect = Number.isInteger(cfgTail) && cfgTail >= 0 ? cfgTail : def.tailProtect;
    const nodes = snapshot.nodes ?? [];
    const protectedIdx = new Set();
    for (let i = Math.max(0, nodes.length - tailProtect); i < nodes.length; i += 1) protectedIdx.add(i);
    if (resolved.profile === 'coding') {
      let seen = 0;
      for (let i = nodes.length - 1; i >= 0 && seen < 8; i -= 1) if (nodes[i].role === 'tool') { seen += 1; protectedIdx.add(i); }
    }
    const eligible = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (n.role !== 'tool' || n.isPlaceholder || n.compacted) continue;
      if (protectedIdx.has(i)) continue;
      eligible.push({ seq: n.seq, tokens: Number(n.tokens) || 0 });
    }
    if (eligible.length === 0) return { seqs: [], reason: 'no-eligible-tool-results' };
    const target = Math.max(1, Math.round((Number(snapshot.window) || 0) * 0.1));
    const chosen = [];
    let reclaimed = 0;
    for (const item of eligible) {
      if (chosen.length >= 4) break;
      chosen.push(item.seq);
      reclaimed += item.tokens;
      if (reclaimed >= target) break;
    }
    const dropped = [];
    for (const seq of chosen) {
      try {
        await surface.reduceToolResult({ sessionId, seq, tag: `emg-${seq}` });
        dropped.push(seq);
      } catch (error) { logger?.warn?.(`ranscope emergency reduce seq=${seq} failed: ${error?.message ?? error}`); break; }
    }
    if (dropped.length > 0) {
      try {
        core.internal.storage.appendSession(sessionId, { t: 'operation', op: 'emergency', at: core.internal.clock.now(), seqs: dropped, turn: payload?.turn, step: payload?.step, failure: 'CONTEXT_WINDOW_EXCEEDED' });
      } catch { /* ignore */ }
      core.internal.emitter.emit('emergency:reclaimed', { sessionId, seqs: dropped, turn: payload?.turn, step: payload?.step });
      hub?.notify?.(sessionId);
      logger?.info?.(`ranscope: 应急回收 session=${sessionId} seqs=${dropped.join(',')}（上下文溢出，重试一次）`);
    }
    return { seqs: dropped, reason: dropped.length > 0 ? 'reclaimed' : 'nothing-dropped' };
  }
  return {
    /** 返回 true 表示已执行回收并希望宿主重试。 */
    async handle(session, payload) {
      if (!session?.id || payload?.failure?.code !== 'CONTEXT_WINDOW_EXCEEDED') return false;
      const key = `${session.id}:${payload?.turn}:${payload?.step}`;
      if (attempted.has(key)) return false;
      attempted.add(key);
      if (attempted.size > 2000) attempted.clear();
      activeSessions.set(session.id, session);
      if (core.internal.compressor.running.has(session.id)) {
        logger?.info?.(`ranscope: 应急回收跳过 session=${session.id}（正常压缩进行中）`);
        return false;
      }
      try {
        let dropped = [];
        await core.internal.compressor.withGlobal(async () => {
          if (core.internal.compressor.running.has(session.id)) return;
          const res = await reclaim(session, payload);
          dropped = res.seqs;
        });
        return dropped.length > 0;
      } catch (error) {
        logger?.warn?.(`ranscope: 应急回收失败 session=${session.id}: ${error?.message ?? error}`);
        return false;
      }
    },
  };
}

export function registerEmergency(ctx, emergency, logger) {
  if (typeof ctx.on !== 'function') return () => {};
  return ctx.on('agent/request-error', async (payload, next) => {
    const action = await next();
    try {
      if (payload?.failure?.code !== 'CONTEXT_WINDOW_EXCEEDED') return action;
      const session = payload?.agent?.session;
      const ok = await emergency.handle(session, payload);
      if (ok) return { kind: 'retry' };
    } catch (error) { logger?.warn?.(`ranscope request-error listener failed: ${error?.message ?? error}`); }
    return action;
  });
}
