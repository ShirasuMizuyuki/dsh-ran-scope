/**
 * 一次辅助 LLM 往返的实际耗时预算。
 *
 * historian 自接入以来就带有此保护（见
 * `src/dsh/historian.ts` 的 `collectAttempt`）：其策略说明写明了规则——
 * “永不结束的 provider 不得让运行无账可查”。维护通道
 * （verify + profile review）从未获得该保护，而那里的
 * 后果比丢失一行更糟：ticker 的 `setInterval` 只在
 * 首次 tick 完成后才安装，因此一条永不结束的流会让
 * TTL 过期、验证、profile review 和向量回填在整个进程
 * 生命周期内停止——而且是静默的，因为该通道从此不再报告。
 *
 * 预算有意在两个层面执行，与 historian 完全一样：
 *
 * - abort signal 通知合规的 provider 流停止，使 socket
 *   被释放，而非滞留到宿主自身的传输超时；
 * - 即使接缝完全忽略该 signal，`Promise.race` 也会拒绝，
 *   这正是本模块存在的场景（永远不产出任何内容的流
 *   永远观察不到 abort）。
 */
export class LlmDeadlineError extends Error {
    budgetMs;
    constructor(budgetMs) {
        super(`no terminal event within ${String(budgetMs)}ms`);
        this.name = 'LlmDeadlineError';
        this.budgetMs = budgetMs;
    }
}
/**
 * 在全新的 abort signal 上运行 `work`，一旦 `budgetMs` 过去
 * 就以 {@link LlmDeadlineError} 拒绝。定时器被 `unref`，因此挂起的预算
 * 本身永远不会保持宿主进程打开。
 */
export async function withDeadline(work, budgetMs) {
    const controller = new AbortController();
    let timer;
    const expiry = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            // 先 abort：本应因 signal 而停止的流将获得
            // 机会，在拒绝展开之前释放其 socket。
            controller.abort(new LlmDeadlineError(budgetMs));
            reject(new LlmDeadlineError(budgetMs));
        }, budgetMs);
        timer.unref?.();
    });
    try {
        return await Promise.race([work(controller.signal), expiry]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
