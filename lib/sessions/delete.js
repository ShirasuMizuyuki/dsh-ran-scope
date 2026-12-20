/** 删除编排：只调用注入的宿主安全删除函数，核心层绝不直接删活会话目录。 */

const HOST_CODES = {
  'session-active': ['RANSCOPE_SESSION_ACTIVE', '会话正在运行，无法删除'],
  'session-related': ['RANSCOPE_SESSION_RELATED', '会话有相关定时任务，无法删除'],
  'writer-held': ['RANSCOPE_SESSION_WRITER_HELD', '会话被其它写者占用，请稍后重试'],
  'not-found': ['RANSCOPE_SESSION_NOT_FOUND', '会话不存在'],
  unavailable: ['RANSCOPE_SESSION_DELETE_UNAVAILABLE', '当前宿主不支持安全删除会话'],
};

export function mapHostDeleteError(error) {
  const code = error?.code;
  if (Object.hasOwn(HOST_CODES, code)) return { code: HOST_CODES[code][0], message: HOST_CODES[code][1] };
  if (error?.name === 'SessionAlreadyOwnedError') return { code: 'RANSCOPE_SESSION_WRITER_HELD', message: HOST_CODES['writer-held'][1] };
  return { code: 'RANSCOPE_SESSION_DELETE_FAILED', message: '会话删除失败，可重试完成清理' };
}

export function normalizeSessionIds(input) {
  const raw = Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, reason: 'invalid', message: 'sessionId 必须是字符串' };
    const id = item.trim();
    if (id === '' || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) return { ok: false, reason: 'invalid', message: 'sessionId 无效' };
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  if (out.length === 0) return { ok: false, reason: 'empty', message: '未选择要删除的会话' };
  return { ok: true, ids: out };
}

export function emptyDeleteResult() { return { schemaVersion: 1, results: [] }; }

/**
 * 批量删除编排：逐个串行（并发 1），逐项结果；失败不中断其余项。
 * deleteSession 由 adapter 注入，返回 {ok, code?, message?} 或抛错（映射为 Ran Scope 码）。
 */
export async function deleteSessions(input, { confirm = false, deleteSession } = {}) {
  if (confirm !== true) {
    return { ok: false, code: 'RANSCOPE_CONFIRM_REQUIRED', message: '删除会话需要 confirm:true', details: null };
  }
  const normalized = normalizeSessionIds(input);
  if (!normalized.ok) {
    if (normalized.reason === 'empty') {
      return { ok: false, code: 'RANSCOPE_CONFIRM_REQUIRED', message: '请选择要删除的会话并确认', details: null };
    }
    return { ok: false, code: 'RANSCOPE_BAD_SESSION', message: normalized.message, details: null };
  }
  if (typeof deleteSession !== 'function') {
    return { ok: false, code: 'RANSCOPE_SESSION_DELETE_UNAVAILABLE', message: '当前宿主不支持安全删除会话', details: null };
  }
  const results = [];
  for (const sessionId of normalized.ids) {
    try {
      const res = await deleteSession(sessionId);
      if (res?.ok === true) {
        results.push({ sessionId, ok: true, code: '', message: typeof res.message === 'string' ? res.message : '' });
      } else {
        const code = typeof res?.code === 'string' && res.code ? res.code : 'RANSCOPE_SESSION_DELETE_FAILED';
        const message = typeof res?.message === 'string' && res.message ? res.message : '会话删除失败，可重试完成清理';
        results.push({ sessionId, ok: false, code, message });
      }
    } catch (error) {
      const mapped = mapHostDeleteError(error);
      results.push({ sessionId, ok: false, code: mapped.code, message: mapped.message });
    }
  }
  return { ok: true, schemaVersion: 1, results };
}
