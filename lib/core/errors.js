/** Ran Scope 2.0 统一错误类型：所有对外错误都是可序列化的纯 JSON 对象。 */
export class RanScopeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'RanScopeError';
    this.code = String(code ?? 'RANSCOPE_ERROR');
    this.details = details ?? null;
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}
export const fail = (code, message, details) => { throw new RanScopeError(code, message, details); };
export function errorJSON(error) {
  if (error instanceof RanScopeError) return { ok: false, ...error.toJSON() };
  return {
    ok: false,
    code: 'RANSCOPE_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
    details: null,
  };
}
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
