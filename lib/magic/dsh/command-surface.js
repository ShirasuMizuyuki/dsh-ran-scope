import { decideConfirmation, listPendingConfirmations } from "../core/profile-confirmation.js";
import { ORG_DOMAIN_ID, approvalGate, detectGlobalCandidates, promoteMemoryToCandidate, publishGlobalCandidate, } from "../core/global-domains.js";
import { DEFAULT_DOMAIN_BUDGET_TOKENS, DEFAULT_SHARE_CATEGORIES, defaultDomainCap, isDomainKind, } from "../core/domains.js";
const PROFILE_USAGE = 'list | show <id> | confirm <id> | reject <id> | retire <id> --yes';
const GLOBAL_USAGE = 'domains | create <domain> --kind org|machine | members [<domain>] | enable <domain> | disable <domain> --yes | '
    + 'add <domain> <identity> | remove <domain> <identity> --yes | candidates [<domain>] | '
    + 'promote <memoryId> [--domain <domain>] | detect | approve <candidateId> --yes | reject-candidate <candidateId> --yes | '
    + 'review via ctx_memory action=review_global (approval cards)';
/** 标志值提取器：`--kind org` → 'org'。 */
function flagValue(tokens, name) {
    const index = tokens.indexOf(name);
    return index === -1 || index + 1 >= tokens.length ? undefined : tokens[index + 1];
}
function tokenize(rawInput) {
    return (rawInput ?? '').trim().split(/\s+/).filter(token => token.length > 0);
}
function wantsApply(tokens) {
    return tokens.includes('--yes') || tokens.includes('-y');
}
function stripFlags(tokens) {
    return tokens.filter(token => !token.startsWith('-'));
}
function parseId(raw) {
    if (raw === undefined)
        return undefined;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : undefined;
}
// ── /ctx-profile ───────────────────────────────────────────────────────────
/**
 * 计划或执行一次 `/ctx-profile` 调用。
 *
 * `confirm` 故意不放在 `--yes` 之后：它是通知请人工执行的动作，
 * 加上门槛会让清空队列比填满它更难。`reject` 则有门槛，
 * 因为一次拒绝会让候选永久从审阅者视野中消失。
 */
export function planProfileCommand(store, rawInput, now, profileWriter) {
    const tokens = stripFlags(tokenize(rawInput));
    const verb = tokens[0] ?? 'list';
    if (verb === 'list') {
        const pending = listPendingConfirmations(store);
        if (pending.length === 0)
            return { kind: 'success', text: 'Magic Context: no profile candidate is waiting.' };
        const blocks = pending.map(row => `#${String(row.id)}\n${row.question}`);
        return {
            kind: 'success',
            text: [`${String(pending.length)} candidate(s) waiting:`, ...blocks, `Reply with: /ctx-profile ${PROFILE_USAGE}`].join('\n\n'),
        };
    }
    if (verb === 'show') {
        const id = parseId(tokens[1]);
        const row = id === undefined
            ? undefined
            : store.listProfileConfirmations().find(candidate => candidate.id === id);
        if (row === undefined)
            return { kind: 'error', text: `Magic Context: no confirmation #${tokens[1] ?? '?'}.` };
        return { kind: 'success', text: `#${String(row.id)} [${row.state}]\n${row.question}` };
    }
    if (verb === 'confirm') {
        const id = parseId(tokens[1]);
        if (id === undefined)
            return { kind: 'error', text: `Magic Context: /ctx-profile confirm needs an id. Usage: ${PROFILE_USAGE}` };
        const decided = decideConfirmation(store, id, 'approved', now);
        if (decided === undefined)
            return { kind: 'error', text: `Magic Context: #${String(id)} is not waiting for a decision.` };
        return {
            kind: 'success',
            text: `Magic Context: #${String(id)} confirmed. It is now an approved profile rule and takes effect in every session.\n`
                + 'Promotion into the shared profile happens on the next maintenance tick; nothing is written from this command.',
        };
    }
    if (verb === 'reject') {
        const id = parseId(tokens[1]);
        if (id === undefined)
            return { kind: 'error', text: `Magic Context: /ctx-profile reject needs an id. Usage: ${PROFILE_USAGE}` };
        if (!wantsApply(tokenize(rawInput))) {
            return { kind: 'success', text: `Magic Context: would reject #${String(id)} (add --yes to apply).` };
        }
        const decided = decideConfirmation(store, id, 'rejected', now);
        if (decided === undefined)
            return { kind: 'error', text: `Magic Context: #${String(id)} is not waiting for a decision.` };
        return { kind: 'success', text: `Magic Context: #${String(id)} rejected. It will never be promoted.` };
    }
    if (verb === 'retire') {
        const id = parseId(tokens[1]);
        if (id === undefined)
            return { kind: 'error', text: `Magic Context: /ctx-profile retire needs a profile id. Usage: ${PROFILE_USAGE}` };
        if (profileWriter === undefined || profileWriter.status.ok !== true) {
            return {
                kind: 'error',
                text: 'Magic Context: the shared profile is not writable right now, so the row was left as it is.',
            };
        }
        const row = profileWriter.listActiveProfiles().find(profile => profile.id === id);
        if (row === undefined) {
            // 区分“未激活”和“不可写”很重要：一个已被
            // 关闭的 id 绝不能看起来像写入失败。
            return { kind: 'error', text: `Magic Context: #${String(id)} is not an active profile row.` };
        }
        if (!wantsApply(tokenize(rawInput))) {
            return {
                kind: 'success',
                text: `Magic Context: would retire #${String(id)} — "${row.content.slice(0, 120)}".\n`
                    + 'It would stop being injected in every session, and the removal forces a HARD baseline rebuild '
                    + '(the profile digest covers active rows). Add --yes to apply.',
            };
        }
        if (!profileWriter.retireProfile(id, now)) {
            return { kind: 'error', text: `Magic Context: #${String(id)} could not be retired; nothing changed.` };
        }
        return {
            kind: 'success',
            text: `Magic Context: #${String(id)} retired. It no longer renders in <user-profile>, and every session `
                + 'that had it folds its baseline on the next pass (the digest covers active rows). The row itself is '
                + 'kept as dismissed — it is the record of what was once injected.',
        };
    }
    return { kind: 'error', text: `Magic Context: unknown /ctx-profile subcommand '${verb}'. Usage: ${PROFILE_USAGE}` };
}
// ── /ctx-global ────────────────────────────────────────────────────────────
/** 域类型的显示标签（2026-10-25 命名：这条轴是受众——machine=全局, org=工作）。 */
function kindLabel(kind) {
    if (kind === 'machine')
        return '全局';
    if (kind === 'org')
        return '工作';
    if (kind === 'user')
        return '画像';
    return kind;
}
function domainLine(store, domain) {
    const members = store.listDomainMembers(domain.domainId).length;
    return `- ${domain.domainId} [${domain.kind}·${kindLabel(domain.kind)}] ${domain.enabled ? 'enabled' : 'disabled'}`
        + ` · budget ${String(domain.budgetTokens)} tok · cap ${String(domain.cap)}`
        + ` · shares ${domain.shareCategories.length === 0 ? '(nothing)' : domain.shareCategories.join(', ')}`
        + ` · ${String(members)} member(s)`;
}
export function planGlobalCommand(store, rawInput, now, corpusDbPath, publisher) {
    // 标志必须从原始 token 读取：stripFlags 会移除每个
    // `-` 前缀的 token，因此在 `tokens` 中查找任何标志都不可见（
    // 2026-10-12 的 promote --domain bug：该标志总是“缺失”，所以每次
    // 提升都静默落入 org——即使指定了未知域）。
    const rawTokens = tokenize(rawInput);
    const tokens = stripFlags(rawTokens);
    const verb = tokens[0] ?? 'domains';
    if (verb === 'domains') {
        const domains = store.listDomains();
        if (domains.length === 0) {
            return {
                kind: 'success',
                text: 'Magic Context: no global domain is defined yet. '
                    + 'Create one with: /ctx-global create <domain-id> --kind org|machine '
                    + '(e.g. /ctx-global create dir:global:org --kind org), then add members with: /ctx-global add <domain-id> <identity>',
            };
        }
        return { kind: 'success', text: ['Global domains:', ...domains.map(domain => domainLine(store, domain))].join('\n') };
    }
    if (verb === 'create') {
        const rawTokens = tokenize(rawInput);
        const domainId = tokens[1];
        const kind = flagValue(rawTokens, '--kind') ?? 'org';
        if (domainId === undefined) {
            return { kind: 'error', text: `Magic Context: /ctx-global create needs <domain>. Usage: ${GLOBAL_USAGE}` };
        }
        if (!isDomainKind(kind)) {
            return { kind: 'error', text: `Magic Context: --kind must be org (工作域, curated work projects) or machine (全局域, every project on this machine) — got '${kind}'. Usage: ${GLOBAL_USAGE}` };
        }
        if (store.getDomain(domainId) !== undefined) {
            return { kind: 'error', text: `Magic Context: domain '${domainId}' already exists.` };
        }
        // 生来就带着推导出的默认值，完全像 machine 引导
        //（machine-domain.ts）——操作员之后可以编辑 budget/cap/allowlist。
        store.upsertDomain({
            domainId,
            kind,
            enabled: true,
            budgetTokens: DEFAULT_DOMAIN_BUDGET_TOKENS[kind],
            cap: defaultDomainCap(kind),
            shareCategories: [...DEFAULT_SHARE_CATEGORIES],
        }, now);
        return { kind: 'success', text: `Magic Context: domain ${domainId} (kind ${kind}) created and enabled. Add members with: /ctx-global add ${domainId} <identity>` };
    }
    if (verb === 'members') {
        const domainId = tokens[1];
        const rows = store.listDomainMembers(domainId);
        if (rows.length === 0) {
            return { kind: 'success', text: domainId === undefined ? 'Magic Context: no domain members.' : `Magic Context: ${domainId} has no members (it activates nothing).` };
        }
        return { kind: 'success', text: rows.map(row => `- ${row.identity} (${row.domainId})`).join('\n') };
    }
    if (verb === 'add') {
        const domainId = tokens[1];
        const identity = tokens[2];
        if (domainId === undefined || identity === undefined) {
            return { kind: 'error', text: `Magic Context: /ctx-global add needs <domain> <identity>. Usage: ${GLOBAL_USAGE}` };
        }
        if (store.getDomain(domainId) === undefined) {
            return { kind: 'error', text: `Magic Context: unknown domain '${domainId}'.` };
        }
        store.addDomainMember(domainId, identity, now);
        return { kind: 'success', text: `Magic Context: ${identity} now activates ${domainId}.` };
    }
    if (verb === 'remove') {
        const domainId = tokens[1];
        const identity = tokens[2];
        if (domainId === undefined || identity === undefined) {
            return { kind: 'error', text: `Magic Context: /ctx-global remove needs <domain> <identity>. Usage: ${GLOBAL_USAGE}` };
        }
        if (!wantsApply(tokenize(rawInput))) {
            return { kind: 'success', text: `Magic Context: would remove ${identity} from ${domainId} (add --yes to apply).` };
        }
        store.removeDomainMember(domainId, identity);
        return { kind: 'success', text: `Magic Context: ${identity} no longer activates ${domainId}.` };
    }
    if (verb === 'enable' || verb === 'disable') {
        const domainId = tokens[1];
        if (domainId === undefined) {
            return { kind: 'error', text: `Magic Context: /ctx-global ${verb} needs a domain. Usage: ${GLOBAL_USAGE}` };
        }
        const enabled = verb === 'enable';
        if (!enabled && !wantsApply(tokenize(rawInput))) {
            return { kind: 'success', text: `Magic Context: would disable ${domainId} (add --yes to apply).` };
        }
        if (store.getDomain(domainId) === undefined) {
            return { kind: 'error', text: `Magic Context: unknown domain '${domainId}'.` };
        }
        store.setDomainEnabled(domainId, enabled, now);
        return {
            kind: 'success',
            text: enabled
                ? `Magic Context: ${domainId} enabled. Its rows become visible to its members on the next pass.`
                : `Magic Context: ${domainId} disabled. Its rows stop being injected; existing memories stay in the shared store.`,
        };
    }
    if (verb === 'detect') {
        if (corpusDbPath === undefined) {
            return { kind: 'error', text: 'Magic Context: the shared store is unavailable, so recurrence cannot be scanned.' };
        }
        const scan = detectGlobalCandidates(store, { corpusDbPath, now });
        if (scan.hashes === 0) {
            return {
                kind: 'success',
                text: 'Magic Context: recurrence scan found 0 cross-project candidates.\n'
                    + 'That is the expected result on this corpus (measured 2026-10-10: 1292 active rows across 33 projects, '
                    + 'no normalized hash shared by two projects) — historian facts are project-bound. '
                    + 'Use /ctx-global promote <memoryId> for human-judged work-domain knowledge.',
            };
        }
        return {
            kind: 'success',
            text: `Magic Context: recurrence scan found ${String(scan.hashes)} hash(es); upserted ${String(scan.upserted)}, `
                + `skipped ${String(scan.blocked)} credential-shaped.`,
        };
    }
    if (verb === 'promote') {
        const memoryId = parseId(tokens[1]);
        if (memoryId === undefined) {
            return { kind: 'error', text: `Magic Context: /ctx-global promote needs a memory id. Usage: ${GLOBAL_USAGE}` };
        }
        if (corpusDbPath === undefined) {
            return { kind: 'error', text: 'Magic Context: the shared store is unavailable, so a memory cannot be read.' };
        }
        const domainFlag = rawTokens.indexOf('--domain');
        const domainValue = domainFlag >= 0 ? rawTokens[domainFlag + 1] : undefined;
        // 没有值（或后面紧跟另一个标志）的标志必须失败，而不是回退
        // 到 org：静默回退会把人工判断的知识发布到
        // 错误的受众，而阻止这种错误正是该标志存在的意义。
        if (domainFlag >= 0 && (domainValue === undefined || domainValue.startsWith('-'))) {
            return { kind: 'error', text: `Magic Context: --domain needs a value. Usage: ${GLOBAL_USAGE}` };
        }
        const domainId = domainValue ?? ORG_DOMAIN_ID;
        const promoted = promoteMemoryToCandidate(store, {
            corpusDbPath,
            memoryId,
            domainId,
            now,
        });
        if (!promoted.ok)
            return { kind: 'error', text: `Magic Context: ${promoted.error}` };
        const candidate = promoted.candidate;
        return {
            kind: 'success',
            text: `Magic Context: memory #${String(memoryId)} is now candidate #${String(candidate.id)} for ${domainId}`
                + `${candidate.category === undefined ? '' : ` (category ${candidate.category})`}.\n`
                + `It is human-judged, so /ctx-global approve ${String(candidate.id)} does not need the recurrence gate.\n`
                + `Instant path next time: ctx_memory action=promote (memory_id + domain) enqueues AND raises the card.`,
        };
    }
    if (verb === 'candidates') {
        const domainId = tokens[1];
        const rows = store.listGlobalCandidates({ state: 'pending', ...domainId === undefined ? {} : { domainId } });
        if (rows.length === 0)
            return { kind: 'success', text: 'Magic Context: no pending global candidate.' };
        return {
            kind: 'success',
            text: rows.map(row => `- #${String(row.id)} [${row.domainId}] observed by ${String(row.distinctIdentities)} project(s), `
                + `${String(row.observationCount)} time(s): ${row.content.replace(/\s+/g, ' ').slice(0, 100)}`).join('\n'),
        };
    }
    if (verb === 'approve' || verb === 'reject-candidate') {
        const id = parseId(tokens[1]);
        if (id === undefined) {
            return { kind: 'error', text: `Magic Context: /ctx-global ${verb} needs a candidate id. Usage: ${GLOBAL_USAGE}` };
        }
        const apply = wantsApply(tokenize(rawInput));
        const row = store.getGlobalCandidate(id);
        if (row === undefined)
            return { kind: 'error', text: `Magic Context: no candidate #${String(id)}.` };
        if (verb === 'reject-candidate') {
            if (!apply) {
                return { kind: 'success', text: `Magic Context: would reject candidate #${String(id)} (add --yes to apply).` };
            }
            store.setGlobalCandidateState(id, 'rejected', now);
            return { kind: 'success', text: `Magic Context: candidate #${String(id)} rejected.` };
        }
        // `approve` 就是发布：只有状态标志会让候选
        // “已批准”却对任何人不可见。关卡在预览前运行，
        // 也在应用前运行，因此两者绝不会在可发布性上意见不一。
        const gate = approvalGate(store, row, publisher);
        if (!gate.ok)
            return { kind: 'error', text: `Magic Context: ${gate.error}` };
        if (!apply) {
            return {
                kind: 'success',
                text: `Magic Context: would publish candidate #${String(id)} as ${row.domainId} [${row.category}] `
                    + `— every peer project would see it. Add --yes to publish.`,
            };
        }
        if (publisher === undefined) {
            return {
                kind: 'error',
                text: 'Magic Context: the shared store is not writable right now (no memory writer), so the candidate '
                    + 'was left pending rather than marked approved with nothing published.',
            };
        }
        const published = publishGlobalCandidate(store, { candidateId: id, writer: publisher, now });
        if (!published.ok)
            return { kind: 'error', text: `Magic Context: ${published.error}` };
        return {
            kind: 'success',
            text: `Magic Context: candidate #${String(id)} ${published.created ? 'published' : 'was already published'} `
                + `as memory #${String(published.memoryId)} under ${published.identity} [${published.category}]`
                + `${published.created ? '' : ' (its recurrence counter moved instead of a duplicate row)'}; `
                + 'every member project sees it now.',
        };
    }
    return { kind: 'error', text: `Magic Context: unknown /ctx-global subcommand '${verb}'. Usage: ${GLOBAL_USAGE}` };
}
// ── 注册 ───────────────────────────────────────────────────────────
export function registerCtxProfileCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-profile unavailable');
        return;
    }
    commands.register({
        name: 'ctx-profile',
        description: 'Magic Context: answer the profile-confirmation queue (directive-shaped candidates need you).',
        input: { hint: PROFILE_USAGE },
        handler: invocation => planProfileCommand(deps.stores, invocation.rawInput, Date.now(), deps.profileWriter),
    });
}
export function registerCtxGlobalCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-global unavailable');
        return;
    }
    commands.register({
        name: 'ctx-global',
        description: 'Magic Context: global domains — inspect, activate, and manage their membership.',
        input: { hint: GLOBAL_USAGE },
        handler: invocation => planGlobalCommand(deps.stores, invocation.rawInput, Date.now(), deps.corpusDbPath, deps.publisher),
    });
}
