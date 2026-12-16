import { applyDsh } from './adapters/dsh/index.js';

export const name = 'dsh-ran-scope';
export { create } from './api/index.js';
export { API_VERSION, ENGINE_VERSION } from './api/capabilities.js';

/** 唯一导出入口：插件加载只有 apply(ctx, options)；v2 不读旧配置/旧别名。 */
export function apply(ctx, options = {}) {
  return applyDsh(ctx, options).catch((error) => {
    ctx.logger?.warn?.(`dsh-ran-scope: failed to start: ${error?.message ?? error}`);
  });
}
