import { decidePass, pressurePercent, pressureWindowTokens } from "../core/policy.js";
import { enumerateSurfaceToolResults, requestContextOf } from "./seams.js";
export function registerCtxStatusCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-status unavailable');
        return;
    }
    commands.register({
        name: 'ctx-status',
        description: 'Magic Context: pressure, reclaim ledger, and pass state for this session.',
        handler: (invocation) => {
            const sessionId = invocation.agent.session.id;
            const policy = typeof deps.policy === 'function' ? deps.policy() : deps.policy;
            const latest = deps.stores.latestUsage(sessionId);
            const { contextWindow } = requestContextOf(invocation.agent.session);
            // 与遍决策使用的相同分母，因此报告百分比
            // 与其下方打印的决策绝不会不一致。
            const pressureWindow = pressureWindowTokens(contextWindow, policy);
            const pressure = pressurePercent(latest, pressureWindow);
            const decision = decidePass({ latest, pressure, now: Date.now(), policy });
            const nodes = enumerateSurfaceToolResults(invocation.agent.session, callId => deps.stores.getTag(sessionId, { kind: 'tool-result', callId }));
            const tagged = nodes.filter(node => node.tagNumber !== undefined);
            const dropped = tagged.filter(node => node.isPlaceholder);
            const pending = deps.stores.listPendingDrops(sessionId);
            const compartments = deps.stores.listCompartments(sessionId);
            const unlanded = deps.stores.listUnlandedCompartments(sessionId);
            const baseline = deps.stores.baselineState(sessionId);
            const coveredTokens = compartments.reduce((total, compartment) => total + compartment.coveredTokens, 0);
            // 日志健康：验证期的概览检查（完整
            // 审查在 scripts/mc-report.mjs）。
            let journalLine = '- journal: unavailable';
            try {
                const bounds = deps.stores.journalBounds();
                const dayAgo = Date.now() - 24 * 60 * 60_000;
                const recent = deps.stores.journalByKind(dayAgo);
                const errors = recent.filter(row => row.level === 'error').reduce((total, row) => total + row.count, 0);
                const passes = recent.filter(row => row.kind === 'pass').reduce((total, row) => total + row.count, 0);
                journalLine = `- journal: ${String(bounds.rows)} entries`
                    + `${bounds.newest === undefined ? '' : `, latest ${new Date(bounds.newest).toISOString()}`}`
                    + `; last 24h: ${String(passes)} pass event(s), ${String(errors)} error(s)`
                    + `${bounds.rows === 0 ? ' (audit layer empty: was this build reloaded?)' : ''}`;
            }
            catch (error) {
                journalLine = `- journal: read failed (${error instanceof Error ? error.message : String(error)})`;
            }
            let embeddingLine = '- embedding: unavailable';
            if (deps.embedding !== undefined) {
                try {
                    const embedding = deps.embedding();
                    const dims = embedding.dimensions === null ? 'unknown' : `${String(embedding.dimensions)}d`;
                    const coverage = embedding.coverage === null
                        ? 'coverage unknown'
                        : `${String(embedding.coverage.covered)}/${String(embedding.coverage.total)} searchable rows`;
                    embeddingLine = `- embedding: ${embedding.state} · ${embedding.provider}`
                        + `${embedding.model === '' ? '' : ` · ${embedding.model}`}`
                        + ` · ${dims} · ${coverage}`;
                }
                catch {
                    embeddingLine = '- embedding: status read failed';
                }
            }
            const lines = [
                'Magic Context (dsh adapter) — status',
                `- usage: ${latest === undefined
                    ? 'no response recorded yet'
                    : `${pressure === undefined ? '?' : pressure.toFixed(1)}% of ${String(pressureWindow)} tokens`
                        + `${contextWindow === undefined ? ' (assumed; the route discloses none)' : ''} `
                        + `(last input ${String(latest.inputTokens ?? 0)} + cache `
                        + `${String((latest.cacheReadTokens ?? 0) + (latest.cacheWriteTokens ?? 0))}, `
                        + `at ${new Date(latest.recordedAt).toISOString()})`}`,
                `- pass: ${decision.kind} (${decision.reason})`,
                `- tool outputs: ${String(tagged.length)} tagged, ${String(dropped.length)} dropped as placeholders`,
                `- reclaim queue: ${pending.length === 0 ? 'empty' : pending.map(tag => `§${String(tag)}§`).join(', ')}`,
                `- historian: ${String(compartments.length)} compartment(s), ~${String(coveredTokens)} tokens digested`
                    + `${unlanded.length === 0 ? '' : `, ${String(unlanded.length)} awaiting publication`}`,
                embeddingLine,
                `- baseline: ${baseline === undefined
                    ? 'not built yet'
                    : `epoch ${String(baseline.epoch)}, node ${String(baseline.nodeSeq ?? '?')}, `
                        + `frozen ${new Date(baseline.frozenAt).toISOString()}`
                        + `${baseline.memoriesDigest === undefined ? '' : ', memories injected'}`}`,
                `- policy: execute ≥ ${String(policy.executeThreshold)}%, force ≥ ${String(policy.forceThreshold)}%, `
                    + `ttl ${String(Math.round(policy.ttlMs / 1000))}s, protect newest ${String(policy.protectedToolResults)} `
                    + `(+${String(policy.historianProtectedNodes)} from the historian), `
                    + `assumed window ${String(policy.assumedContextWindow)} tokens`,
                journalLine,
            ];
            return { kind: 'success', text: lines.join('\n') };
        },
    });
}
