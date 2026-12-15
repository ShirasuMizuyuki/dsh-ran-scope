/**
 * DSH 适配器核心逻辑共用的中立词汇。
 *
 * `src/core` 中的任何东西都不得从 `@deepseek-ai/*` 导入。DSH 接触面
 * 完全位于 `src/dsh/`；两种词汇之间的转换在那里发生。
 * 这是升级隔离契约：
 * 当 DSH 迭代时，只有 `src/dsh/` 会变化；当接入 local-context-cost 核心时
 *（阶段 1+），它通过现有宿主接缝和本包的存储被消费，
 * 绝不通过 DSH 类型。
 */
/**
 * 唯一的错误转文本写法：每个记录或写入日志的 catch
 * 都通过它组装消息，绝不重新测试形状。
 */
export function errText(error) {
    return error instanceof Error ? error.message : String(error);
}
