import { memorySample, runMaintenanceTick } from "../core/maintenance.js";
import { PROFILE_REVIEW_META_KEY, runProfileReview } from "../core/profile-review.js";
import { quotaSkipSince, resolveMaintenanceRoute, ROUTE_QUOTA_HOLD_MS, RouteHealth } from "../core/route-health.js";
/** WP11 默认批次：一个维护 tick 可添加多少个向量。 */
export const VECTOR_BACKFILL_DEFAULT_LIMIT = 24;
/**
 * WP11 开关。自 2026-10-12 起默认 TRUE：记忆写入路径从不生成嵌入，
 * 因此通道关闭时每条新记忆都永远没有向量，并且中文
 * 语义召回（该语料上唯一真正有效的召回通道——unicode61 的 FTS 命中率约 18%）会随着行累积而悄然衰减。向量落在
 * 机器自己的单写者存储中，每 tick 受
 * `vectorBackfillLimit` 限制，并受共享空间一致性检查保护
 * （关闭的开关会中止整批）。将键设为 `false` 可保持
 * 共享存储不被写入。
 */
export function vectorBackfillEnabled(memory) {
    return liveBoolean(memory?.vectorBackfill, true);
}
/** 按适配器 DB 路径键控的实时维护 ticker——同 DB remount 会替换其前身（见 wireMaintenance）。 */
const maintenanceTickers = new Map();
import { errText } from "../core/types.js";
import { autoStageGlobalCandidates } from "../core/global-autostage.js";
import { liveBoolean, liveNumber, liveString } from "./volatile.js";
export function wireMaintenance(input) {
    const { ctx, config, stores, journal, llm, writer, profileWriter, vectorBackfill, routeHealth, lastSessionRoute, projects, disposers, isDisposed } = input;
    const { seenIdentities } = projects;
    let maintenanceLast;
    let profileReviewLast;
    let vectorBackfillLast;
    let maintenanceBusy = false;
    let maintenanceBusySince;
    const runMaintenance = async () => {
        if (maintenanceBusy || isDisposed() || stores.closed || journal === undefined)
            return;
        if (liveBoolean(config.maintenance?.enabled, true) === false)
            return;
        maintenanceBusy = true;
        maintenanceBusySince = Date.now();
        try {
            // 进程内存，每 tick 一次（2026-10-15）。上游 MC 0.49.1（#681）
            // 正是以这种形态泄漏——每个完成的流程都保留上一次流程
            // 及其完整消息历史；我们的静态审计未发现此类保留，
            // 因此该时间序列能让未来回归在数天之中可见
            // （无 profiler、无 LLM 调用，每 tick 一行 journal）。
            const memoryNow = memorySample(process.memoryUsage());
            journal.info('memory-sample', `rss ${String(memoryNow.rssMb)} MB · heap ${String(memoryNow.heapUsedMb)}/${String(memoryNow.heapTotalMb)} MB`, memoryNow);
            // 本 tick 每个 LLM 步骤使用的路由，只解析一次：显式
            // pin 优先（回滚杠杆），否则用主对话的最新
            // 路由。配额观察仅在 tick 即将沿用主对话自身
            // 精确路由时才跳过 LLM 步骤——该事件
            // 携带 provider 但没有 model，且配额是按路由限定的，因此
            // 只按 provider 键控的跳过会卡住同一 provider 下的其他活跃模型（2026-10-09：
            // model-a 已耗尽，而 model-b 正常验证）。
            // 一行 info，零请求；该观察是易失的，归真实流量
            // 所有，因此外部重置的配额会在一次 hold 后
            // 重新打开通道，代价是一次便宜的探测。
            const pinnedProvider = liveString(config.maintenance?.verifyProvider, '');
            const pinnedModel = liveString(config.maintenance?.verifyModel, '');
            const tickRoute = resolveMaintenanceRoute(pinnedProvider.length > 0 && pinnedModel.length > 0 ? { provider: pinnedProvider, model: pinnedModel } : undefined, lastSessionRoute());
            const tickQuotaAge = quotaSkipSince(routeHealth, tickRoute, lastSessionRoute(), Date.now());
            if (tickRoute !== undefined && tickQuotaAge !== undefined) {
                journal.info('maintenance', `LLM steps skipped: ${tickRoute.provider}/${tickRoute.model} observed quota-exhausted ${String(Math.round(tickQuotaAge / 60_000))}m ago (hold ${String(Math.round(ROUTE_QUOTA_HOLD_MS / 60_000))}m)`, { provider: tickRoute.provider, model: tickRoute.model, quotaAgeMs: tickQuotaAge, route: `${tickRoute.provider}/${tickRoute.model}` });
            }
            const tickLlmReady = llm !== undefined && tickRoute !== undefined && tickQuotaAge === undefined;
            const identities = new Set();
            if (config.memory?.project !== undefined)
                identities.add(config.memory.project);
            for (const identity of seenIdentities)
                identities.add(identity);
            for (const identity of identities) {
                const outcome = await runMaintenanceTick({
                    writer,
                    identity,
                    sessionId: 'mc-maintenance',
                    journal,
                    ...(tickLlmReady && tickRoute !== undefined && llm !== undefined
                        ? { llm: llm, route: tickRoute }
                        : {}),
                });
                // writer 级问题适用于每个身份——停止扫描。
                if (outcome.reason === 'writer-unavailable' || outcome.reason === 'read-only')
                    break;
                maintenanceLast = {
                    at: Date.now(),
                    expired: outcome.expired,
                    verified: outcome.verified,
                    updated: outcome.updated,
                    archived: outcome.archived,
                };
            }
            // L1① v10：先分类后路由的全局自动暂存。分类器需要与
            // verify 通道 SAME 的 LLM 接缝（路由、模型、会话 id），因此它
            // 使用本 tick 的路由。失败即关闭：没有路由（或 pin 路由处于
            // quota-hold）意味着不暂存任何内容——记忆保持在项目
            // 级别，绝不使用猜测的回退域。
            if (liveBoolean(config.memory?.global?.machine?.autoStage, true)
                && tickLlmReady && tickRoute !== undefined && llm !== undefined && writer !== undefined) {
                const outcome = await autoStageGlobalCandidates({
                    store: stores,
                    corpusDbPath: writer.dbPath,
                    now: Date.now(),
                    llm: llm,
                    route: tickRoute,
                });
                if (outcome.staged.length > 0) {
                    journal.info('memory-promote', `auto-staged ${String(outcome.staged.length)} global candidate(s): ${outcome.staged
                        .map(entry => `#${String(entry.candidateId)}(memory ${String(entry.memoryId)} → ${entry.domainId})`)
                        .join(', ')}`, { phase: 'auto-stage', staged: outcome.staged, skipped: outcome.skipped });
                }
                if (outcome.reason !== undefined) {
                    journal.info('memory-promote', `auto-stage paused: ${outcome.reason} (memories stay at project level)`, { phase: 'auto-stage', reason: outcome.reason });
                }
            }
            // WP7：`user` 域的 review。它是 GLOBAL 的——一个候选池、一个
            // profile——因此每 tick 运行一次而非按身份，并且它
            // 有意位于循环的 `break` 之外（memory writer 失败并不说明
            // profile 表有问题，后者虽在同一文件，但通过
            // 各自的连接访问）。
            //
            // 节流使用存储的时间戳，因为 DSH 没有每日调度器来
            // 挂载 MC 的 `review-user-memories` 节奏。它在流程
            // 到达 DECIDED 结果时写入——一次运行，或一次无事可做的跳过——从而将
            // 这些跳过变成每天一次的心跳行，而非每 tick 的噪音
            // （或每 tick 的沉默）。失败的调用从不盖戳，因此会在下一个 tick
            // 重试，而不会因自身的失败被静默一天。
            if (liveBoolean(config.memory?.global?.user?.review, true) && profileWriter !== undefined) {
                const lastReviewRaw = Number(stores.getMeta(PROFILE_REVIEW_META_KEY) ?? '');
                const review = await runProfileReview({
                    writer: profileWriter,
                    sessionId: 'mc-maintenance',
                    journal,
                    ...(tickLlmReady && tickRoute !== undefined && llm !== undefined
                        ? { llm: llm, route: tickRoute }
                        : {}),
                    ...(Number.isFinite(lastReviewRaw) && lastReviewRaw > 0 ? { lastReviewAt: lastReviewRaw } : {}),
                });
                if (review.attempted === true)
                    stores.setMeta(PROFILE_REVIEW_META_KEY, String(Date.now()));
                profileReviewLast = review;
            }
            // WP11：填充向量通道。同样是全局的、同样每 tick 一次，并自
            // 2026-10-12 起默认开启（理由见 {@link vectorBackfillEnabled}）。
            // 当通道不可用时，`vectorBackfill` 返回 undefined
            // （无 reader/embedder/writer），这会报告为“not run”
            // 而非悄悄看起来像“nothing missing”。
            if (vectorBackfillEnabled(config.memory) && vectorBackfill !== undefined) {
                const limit = Math.max(1, Math.floor(config.memory?.vectorBackfillLimit ?? VECTOR_BACKFILL_DEFAULT_LIMIT));
                const outcome = await vectorBackfill(limit, journal);
                if (outcome === undefined) {
                    journal.info('vector-lane', 'backfill lane unavailable (no embedder or no writable store)', {
                        outcome: 'backfill-unavailable',
                    });
                }
                else {
                    vectorBackfillLast = outcome;
                }
            }
        }
        catch (error) {
            journal.error('maintenance', `maintenance tick failed: ${errText(error)}`);
        }
        finally {
            maintenanceBusy = false;
            maintenanceBusySince = undefined;
        }
    };
    // 每个适配器 store 一个实时 ticker，进程级。一次 remount 若
    // 其前身未被 dispose（GUI 重连的重载路径）过去会
    // 在同一 DB 上叠加第二个 60s 首次 tick 和第二个 interval——
    // 实测 6 ticks/75 分钟。以 `dbPath` 键控的 registry 会替换
    // 实时 ticker：同 DB remount 接管，不同 DB 的 mount
    // （使用独立数据目录的测试）保持独立。
    const predecessor = maintenanceTickers.get(stores.dbPath);
    if (predecessor !== undefined)
        predecessor();
    let stopped = false;
    let maintenanceTimer;
    const stopTicker = () => {
        if (stopped)
            return;
        stopped = true;
        if (maintenanceTickers.get(stores.dbPath) === stopTicker)
            maintenanceTickers.delete(stores.dbPath);
        if (maintenanceTimer !== undefined)
            clearInterval(maintenanceTimer);
        clearTimeout(maintenanceFirst);
    };
    // 调度由其自己的定时器安装，而非来自首次 tick 的
    // `finally`（2026-11-11）。旧形态——`runMaintenance().finally(() =>
    // setInterval)`——意味着一个永不完成的 tick 也永远不会
    // 安装调度，因此 TTL 过期、验证、profile review 和
    // 向量通道都会在进程整个生命周期内静默停止（面板
    // 永远只显示“never ran”）。tick 的 LLM 调用现在带有实际耗时
    // 预算（core/llm-deadline.ts），且调度本身不再依赖
    // 任何单个 tick 返回。节奏不变：首次 tick 在 60s，之后每个
    // `intervalMs` 一次。仍超出自身 interval 的 tick 是 bug，
    // 会在下方记入 journal，而非隐藏。
    const intervalMs = Math.max(60_000, liveNumber(config.maintenance?.intervalMs, 1_800_000));
    let stallWarned = false;
    const installInterval = () => {
        if (stopped || maintenanceTimer !== undefined)
            return;
        maintenanceTimer = setInterval(() => {
            if (maintenanceBusy) {
                if (!stallWarned && maintenanceBusySince !== undefined && Date.now() - maintenanceBusySince > intervalMs) {
                    stallWarned = true;
                    journal?.warn('maintenance', `maintenance tick has been running for over ${String(Math.round((Date.now() - maintenanceBusySince) / 60_000))}m — later ticks hold off until it returns`, { stalledMs: Date.now() - maintenanceBusySince });
                }
                return;
            }
            stallWarned = false;
            void runMaintenance();
        }, intervalMs);
        maintenanceTimer.unref?.();
    };
    const maintenanceFirst = setTimeout(() => {
        // 先安装：调度必须能在永不完成的 tick 中存活。
        installInterval();
        void runMaintenance();
    }, 60_000);
    maintenanceFirst.unref?.();
    maintenanceTickers.set(stores.dbPath, stopTicker);
    disposers.push(stopTicker);
    return {
        maintenanceLast: () => maintenanceLast,
        profileReviewLast: () => profileReviewLast,
        vectorBackfillLast: () => vectorBackfillLast,
    };
}
