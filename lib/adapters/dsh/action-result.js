/** /action 与 DSH Go 面板共用的压缩结果归一化与短 toast 文案。 */
export const clipToast = (text, max = 40) => {
  const s = [...String(text ?? '').replace(/\s+/g, ' ').trim()];
  if (s.length === 0) return '操作未完成';
  return s.length <= max ? s.join('') : `${s.slice(0, max - 1).join('')}…`;
};

export function reasonText(reason) {
  const map = {
    'too-small': '没有可压缩的段落',
    'all-protected-tail': '尾部受保护，暂无可压段',
    'tools-protected': '最近工具结果受保护，暂无可压段',
    'cooldown': '冷却中，请稍后再试',
    'no-eligible-nodes': '没有可压缩的节点',
    'tool-pair-boundary': '工具调用边界不可切分',
    'empty-surface': '会话为空',
    'no-context-window': '缺少上下文窗口信息',
    'single-flight': '压缩正在进行中',
    'engine disabled': '压缩已关闭',
    'manual wrapup': '手动压缩',
  };
  return map[reason] ?? (reason ? `未压缩：${reason}` : '当前不需要压缩');
}

/** 统一 compress 响应：{ok, mode, published, status, reason/message, plan, result}。 */
export function compressActionPayload(res, fallbackMode = 'shadow') {
  const mode = res?.mode ?? fallbackMode;
  if (!res || res.ok === false) {
    return {
      ok: false, mode, published: false, status: 'error',
      code: res?.code ?? 'RANSCOPE_COMPRESS_FAILED',
      message: res?.message ?? res?.error ?? res?.failed ?? '压缩失败',
      reason: res?.reason ?? res?.failed ?? '', plan: res?.plan ?? null, result: null,
    };
  }
  if (res.published) {
    const start = res.plan?.startSeq ?? '?'; const end = res.plan?.endSeq ?? '?';
    const tokens = res.plan?.coveredTokens ?? 0; const id = res.result?.compartment?.id ?? '';
    return {
      ok: true, mode, published: true, status: 'compressed',
      message: `已压缩 seq ${start}-${end}，≈${tokens} tokens，隔间 ${id}`,
      reason: res.reason ?? '', plan: res.plan ?? null, result: res.result ?? null,
    };
  }
  if (mode === 'shadow') {
    return {
      ok: true, mode, published: false, status: 'shadow',
      reason: res.plan?.reason ?? res.reason ?? 'shadow',
      message: '影子模式只计划不写会话，可点“设置”切到“开启”',
      plan: res.plan ?? null, result: null,
    };
  }
  const reason = res.reason ?? res.plan?.reason ?? 'skipped';
  return {
    ok: true, mode, published: false, status: 'skipped', reason,
    message: reasonText(reason), plan: res.plan ?? null, result: null,
  };
}

export function compressToast(out) {
  if (out.status === 'compressed') return clipToast(`已压缩 ${out.plan?.seqStart ?? out.plan?.startSeq ?? '?'}-${out.plan?.seqEnd ?? out.plan?.endSeq ?? '?'}，隔间已生成`);
  if (out.status === 'shadow') return clipToast('影子模式只计划不写会话，可在设置切到开启');
  if (out.status === 'skipped') return clipToast(reasonText(out.reason));
  return clipToast(`压缩失败：${out.message ?? '未知错误'}`);
}
