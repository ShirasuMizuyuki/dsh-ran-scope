/** 宿主斜杠命令：名称只读 v2 配置的 canonical 映射；wrapup/recomp/flush 语义各自独立。 */
export function registerCommands(scope, core, ctx, activeSessions, surface, hub) {
  const commands = scope.commands ?? (typeof scope.get === 'function' ? scope.get('commands') : undefined);
  if (!commands || typeof commands.register !== 'function') return [];
  let disposers = [];
  let offConfig = null;
  const remember = (invocation) => { const s = invocation?.agent?.session; if (s?.id) activeSessions.set(s.id, s); return s; };
  const handlerFor = (key, name) => async (invocation) => {
    try {
      const session = remember(invocation);
      const sessionId = session?.id;
      if (key === 'status') {
        if (!sessionId) return { kind: 'error', text: '没有活动会话。' };
        const st = await core.api.context.status(sessionId);
        if (!st.ok) return { kind: 'error', text: `状态读取失败：${st.message}` };
        return { kind: 'success', text: `蓝镜 ${st.enabled} · ${st.profile} · 压力 ${st.pressure === null ? '—' : `${st.pressure}%`}（${st.usageSource}）· ${st.usedTokens}/${st.window} · 隔间 ${st.compartments} · 记忆 ${st.memory.total}` };
      }
      if (key === 'wrapup') {
        if (!sessionId) return { kind: 'error', text: '没有活动会话。' };
        const res = await core.api.context.compressNow(sessionId, { sourceCommandId: name });
        if (!res.ok) return { kind: 'error', text: `压缩失败：${res.message ?? res.error ?? res.failed ?? 'unknown'}` };
        if (res.published) {
          hub?.notify?.(sessionId);
          return { kind: 'success', text: `已压缩 ${res.plan.profile} seq ${res.plan.startSeq}-${res.plan.endSeq}（≈${res.plan.coveredTokens} tokens），隔间 ${res.result?.compartment?.id ?? ''}` };
        }
        if (res.mode === 'shadow') return { kind: 'success', text: `影子模式：计划压缩 ${res.plan?.profile ?? ''} seq ${res.plan?.startSeq ?? '-'}-${res.plan?.endSeq ?? '-'}，未改会话。` };
        return { kind: 'success', text: `未压缩：${res.reason ?? res.plan?.reason ?? '当前不需要'}` };
      }
      if (key === 'recomp') {
        if (!sessionId) return { kind: 'error', text: '没有活动会话。' };
        const res = await core.api.context.recompress(sessionId, { sourceCommandId: name });
        if (!res.ok) return { kind: 'error', text: `重算失败：${res.message ?? res.code ?? 'unknown'}` };
        hub?.notify?.(sessionId);
        return { kind: 'success', text: `已重算最近隔间 ${res.compartment.id}（${res.profile} · revision ${res.compartment.revision}），未重复压缩会话表层。` };
      }
      if (key === 'flush') {
        const res = await core.api.context.flush(sessionId);
        if (!res.ok) return { kind: 'error', text: `落盘失败：${res.message ?? res.code ?? 'unknown'}` };
        if (sessionId) hub?.notify?.(sessionId);
        return { kind: 'success', text: `已落盘待处理压缩任务 ${res.flushed} 个到 ${res.pendingFile}，用量账本 ${res.ledgerStats?.records ?? 0} 条。` };
      }
      return { kind: 'error', text: '未知命令。' };
    } catch (error) { return { kind: 'error', text: `蓝镜命令失败：${error?.message ?? error}` }; }
  };
  const disposeAll = () => {
    for (const d of disposers) { try { const r = d(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* ignore */ } }
    disposers = [];
  };
  function mount() {
    disposeAll();
    const canonical = core.api.config.get().commands.canonical;
    for (const key of ['status', 'wrapup', 'flush', 'recomp']) {
      const name = canonical[key];
      if (typeof name !== 'string' || !/^[a-z0-9_-]+$/.test(name)) continue;
      const descriptions = {
        status: 'Ran Scope: 查看上下文、档位、用量来源与记忆状态',
        wrapup: 'Ran Scope: 手动压缩当前会话新段（遵守档位与选段规则）',
        flush: 'Ran Scope: 落盘待处理压缩任务与用量索引',
        recomp: 'Ran Scope: 用原文快照重算最近隔间摘要（不重复压缩表层）',
      };
      try {
        const dispose = commands.register({ name, description: descriptions[key], input: { hint: '' }, handler: handlerFor(key, name) });
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) { core.internal.logger?.warn?.(`ranscope command ${name} register failed: ${error?.message ?? error}`); }
    }
  }
  mount();
  offConfig = core.internal.emitter?.on?.('config:changed', () => { try { mount(); } catch (error) { core.internal.logger?.warn?.(`ranscope command re-register failed: ${error?.message ?? error}`); } });
  const cleanup = () => { if (typeof offConfig === 'function') offConfig(); offConfig = null; disposeAll(); };
  return cleanup;
}
