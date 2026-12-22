import { readdirSync, readFileSync } from 'node:fs';
import { contentText, estimateTokens } from '../../core/tokens.js';
import { detectProfile } from '../../profiles/index.js';
import { mapHostDeleteError } from '../../sessions/delete.js';

const tokenCache = new Map();
const tokenCacheOrder = [];
const eventsOf = (session) => {
  try { return session.snapshotEvents() ?? []; } catch { return []; }
};
const surfaceSeqsOf = (session) => {
  const nodes = session?.surface?.nodes;
  if (Array.isArray(nodes)) return nodes;
  try { return [...nodes]; } catch { return []; }
};
function roleOf(type) {
  if (type === 'system/message') return 'system';
  if (type === 'developer/message') return 'developer';
  if (type === 'user/message') return 'user';
  if (type === 'assistant/message') return 'assistant';
  if (type === 'tool/result') return 'tool';
  return 'other';
}
function messageOf(event) {
  if (!event) return null;
  return event.data?.message ?? event.data ?? null;
}
function textOfNode(event) {
  const message = messageOf(event);
  if (!message) return '';
  if (event.type === 'tool/result' || event.type === 'assistant/message' || event.type === 'user/message') {
    let text = contentText(message.content ?? '');
    if (event.type === 'assistant/message') {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'tool-call') text += `\n[call ${block.name ?? ''} ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')}]`;
      }
    }
    return text;
  }
  return contentText(message.content ?? event.data?.content ?? '');
}
function tokensFor(sessionId, event, text) {
  let cache = tokenCache.get(sessionId);
  if (!cache) { cache = new Map(); tokenCache.set(sessionId, cache); }
  const seq = event?.seq;
  if (seq !== undefined && cache.has(seq)) return cache.get(seq);
  const tokens = estimateTokens(text);
  if (seq !== undefined) {
    cache.set(seq, tokens);
    tokenCacheOrder.push([sessionId, seq]);
    while (tokenCacheOrder.length > 20000) {
      const [sid, s] = tokenCacheOrder.shift();
      const c = tokenCache.get(sid); if (c) c.delete(s);
    }
  }
  return tokens;
}

/** 读取宿主实时/持久会话的只读快照，归一化为核心可用的数据（核心不依赖 DSH）。 */
export function snapshotFromEvents({ sessionId, events, surfaceSeqs, header, workspace }) {
  const bySeq = new Map();
  for (const e of events) if (e && typeof e.seq === 'number') bySeq.set(e.seq, e);
  const seqs = Array.isArray(surfaceSeqs) ? surfaceSeqs : events.filter((e) => e && e.surfaceOp && e.type && /message|tool\/result/.test(e.type)).map((e) => e.seq);
  const nodes = [];
  const toolNames = [];
  let window = 0;
  let route = { provider: '', model: '' };
  let lastUserText = '';
  let lastTurn = null;
  let reportedTokens = 0;
  let reportedAt = 0;
  for (const e of events) {
    if (!e) continue;
    if (e.type === 'request/context') {
      if (Number(e.data?.contextWindow) > 0) window = Number(e.data.contextWindow);
      if (e.data?.provider) route.provider = e.data.provider;
      if (e.data?.model) route.model = e.data.model;
    } else if (e.type === 'request/header') {
      const h = e.data?.header ?? e.data ?? {};
      const cfg = h.config ?? h;
      if (!route.provider && cfg.provider) route.provider = cfg.provider;
      if (!route.model && cfg.model) route.model = cfg.model;
    } else if (e.type === 'tool/call') {
      if (typeof e.data?.name === 'string') toolNames.push(e.data.name);
    } else if (e.type === 'turn/start') {
      lastTurn = e.data?.turn ?? lastTurn;
    } else if (e.type === 'assistant/message' && e.data?.message?.source) {
      const src = e.data.message.source;
      if (!route.provider && src.provider) route.provider = src.provider;
      if (!route.model && src.model) route.model = src.model;
    }
    if (e.type === 'assistant/message' && e.data?.usage && typeof e.data.usage === 'object') {
      const u = e.data.usage;
      const prompt = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0);
      if (prompt > 0 && (Number(e.time) || 0) >= reportedAt) { reportedTokens = prompt; reportedAt = Number(e.time) || 0; }
    }
  }
  for (const seq of seqs) {
    const e = bySeq.get(seq);
    if (!e) continue;
    const role = roleOf(e.type);
    if (role === 'other') continue;
    const message = messageOf(e);
    const text = textOfNode(e);
    const callIds = [];
    if (role === 'assistant' && Array.isArray(message?.content)) for (const block of message.content) if (block?.type === 'tool-call' && block.id) callIds.push(block.id);
    const callId = role === 'tool' ? (message?.toolCallId ?? message?.source?.callId ?? null) : null;
    const isPlaceholder = /^\[compacted rc_|^\[dropped /.test(text.trim());
    nodes.push({
      seq, role, type: e.type, text, tokens: tokensFor(sessionId, e, text), callIds, callId,
      isPlaceholder, compacted: isPlaceholder,
      protected: role === 'system' || role === 'developer',
    });
  }
  if (window <= 0) window = Number(header?.contextWindow) || 0;
  const estimatedTokens = nodes.reduce((n, x) => n + (Number(x.tokens) || 0), 0);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type === 'user/message') {
      const txt = contentText(messageOf(e)?.content ?? '').trim();
      if (txt && !txt.startsWith('[compacted ')) { lastUserText = txt; break; }
    }
  }
  const tools = toolNames.slice(-6);
  const detected = detectProfile({ tools, userText: lastUserText });
  const usedTokens = reportedTokens > 0 ? reportedTokens : estimatedTokens;
  return {
    sessionId, window, usedTokens, usedTokensEstimate: estimatedTokens, reportedTokens,
    usageSource: reportedTokens > 0 ? 'ledger' : 'estimate', nodes,
    tools, lastUserText, lastTurn,
    workspace: workspace ?? '',
    route,
    profile: detected.profile, profileBasis: detected.basis,
    breakdown: {
      system: nodes.filter((n) => n.role === 'system' || n.role === 'developer').reduce((a, n) => a + n.tokens, 0),
      tools: nodes.filter((n) => n.role === 'tool').reduce((a, n) => a + n.tokens, 0),
      summary: nodes.filter((n) => n.isPlaceholder).reduce((a, n) => a + n.tokens, 0),
      dialog: nodes.filter((n) => !['system', 'developer', 'tool'].includes(n.role) && !n.isPlaceholder).reduce((a, n) => a + n.tokens, 0),
    },
  };
}

/** F14：按会话增量游标：只处理新 seq，节点 token 按 seq 缓存。 */
const incrementalSnapshots = new WeakMap();
function newIncrementalState() {
  return { eventsCount: 0, lastSeq: undefined, meta: new Map(), toolNames: [], window: 0, route: { provider: '', model: '' }, lastUserText: '', lastTurn: null, reportedTokens: 0, reportedAt: 0 };
}
function observeEvent(state, sessionId, e) {
  if (!e) return;
  if (e.type === 'request/context') {
    if (Number(e.data?.contextWindow) > 0) state.window = Number(e.data.contextWindow);
    if (e.data?.provider) state.route.provider = e.data.provider;
    if (e.data?.model) state.route.model = e.data.model;
  } else if (e.type === 'request/header') {
    const h = e.data?.header ?? e.data ?? {};
    const cfg = h.config ?? h;
    if (!state.route.provider && cfg.provider) state.route.provider = cfg.provider;
    if (!state.route.model && cfg.model) state.route.model = cfg.model;
  } else if (e.type === 'tool/call') {
    if (typeof e.data?.name === 'string') { state.toolNames.push(e.data.name); if (state.toolNames.length > 12) state.toolNames.shift(); }
  } else if (e.type === 'turn/start') {
    state.lastTurn = e.data?.turn ?? state.lastTurn;
  } else if (e.type === 'assistant/message' && e.data?.message?.source) {
    const src = e.data.message.source;
    if (!state.route.provider && src.provider) state.route.provider = src.provider;
    if (!state.route.model && src.model) state.route.model = src.model;
  }
  if (e.type === 'assistant/message' && e.data?.usage && typeof e.data.usage === 'object') {
    const u = e.data.usage;
    const prompt = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0);
    if (prompt > 0 && (Number(e.time) || 0) >= state.reportedAt) { state.reportedTokens = prompt; state.reportedAt = Number(e.time) || 0; }
  }
  const role = roleOf(e.type);
  if (role === 'other') return;
  const message = messageOf(e);
  const text = textOfNode(e);
  const callIds = [];
  if (role === 'assistant' && Array.isArray(message?.content)) for (const block of message.content) if (block?.type === 'tool-call' && block.id) callIds.push(block.id);
  const callId = role === 'tool' ? (message?.toolCallId ?? message?.source?.callId ?? null) : null;
  const isPlaceholder = /^\[compacted rc_|^\[dropped /.test(text.trim());
  state.meta.set(e.seq, {
    seq: e.seq, role, type: e.type, text, tokens: tokensFor(sessionId, e, text), callIds, callId,
    isPlaceholder, compacted: isPlaceholder, protected: role === 'system' || role === 'developer',
  });
  if (e.type === 'user/message') {
    const txt = contentText(message?.content ?? '').trim();
    if (txt && !txt.startsWith('[compacted ')) state.lastUserText = txt;
  }
}
function finalizeState(state, sessionId, seqs, header, workspace) {
  const nodes = [];
  for (const seq of seqs) { const n = state.meta.get(seq); if (n) nodes.push(n); }
  let window = state.window;
  if (window <= 0) window = Number(header?.contextWindow) || 0;
  const estimatedTokens = nodes.reduce((n, x) => n + (Number(x.tokens) || 0), 0);
  const tools = state.toolNames.slice(-6);
  const detected = detectProfile({ tools, userText: state.lastUserText });
  const usedTokens = state.reportedTokens > 0 ? state.reportedTokens : estimatedTokens;
  return {
    sessionId, window, usedTokens, usedTokensEstimate: estimatedTokens, reportedTokens: state.reportedTokens,
    usageSource: state.reportedTokens > 0 ? 'ledger' : 'estimate', nodes,
    tools, lastUserText: state.lastUserText, lastTurn: state.lastTurn,
    workspace: workspace ?? '',
    route: { ...state.route },
    profile: detected.profile, profileBasis: detected.basis,
    breakdown: {
      system: nodes.filter((n) => n.role === 'system' || n.role === 'developer').reduce((a, n) => a + n.tokens, 0),
      tools: nodes.filter((n) => n.role === 'tool').reduce((a, n) => a + n.tokens, 0),
      summary: nodes.filter((n) => n.isPlaceholder).reduce((a, n) => a + n.tokens, 0),
      dialog: nodes.filter((n) => !['system', 'developer', 'tool'].includes(n.role) && !n.isPlaceholder).reduce((a, n) => a + n.tokens, 0),
    },
  };
}
/** 从实时 Session 读取快照（同步，增量）。 */
export function snapshotOfSession(session) {
  if (!session) throw new Error('session is not available');
  const events = eventsOf(session);
  let state = incrementalSnapshots.get(session);
  if (state && (events.length < state.eventsCount || (state.eventsCount > 0 && events[state.eventsCount - 1]?.seq !== state.lastSeq))) state = null;
  if (!state) { state = newIncrementalState(); incrementalSnapshots.set(session, state); }
  for (let i = state.eventsCount; i < events.length; i += 1) {
    const e = events[i];
    observeEvent(state, session.id, e);
    state.lastSeq = e?.seq;
  }
  state.eventsCount = events.length;
  return finalizeState(state, session.id, surfaceSeqsOf(session), session.header, session.header?.cwd);
}

/** 异步读取（优先 sessionQuery，回退实时 Session）。 */
export async function readSessionSnapshot(ctx, sessionId) {
  const query = safeGet(ctx, 'sessionQuery');
  if (query && typeof query.readSession === 'function' && typeof query.readSurface === 'function') {
    const [log, surface] = await Promise.all([query.readSession(sessionId), query.readSurface(sessionId)]);
    const events = Array.isArray(log?.events) ? log.events : [];
    const surfaceEvents = Array.isArray(surface?.events) ? surface.events : [];
    const seqs = surfaceEvents.map((e) => e?.seq).filter((n) => typeof n === 'number');
    return snapshotFromEvents({ sessionId, events, surfaceSeqs: seqs, workspace: log?.header?.cwd });
  }
  const sessions = safeGet(ctx, 'sessions');
  const live = sessions?.get?.(sessionId);
  if (live) return snapshotOfSession(live);
  throw new Error('session is not available');
}

export function safeGet(ctx, name) {
  try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined; } catch { return undefined; }
}


/** F8：优先会话最新用量记录（账本）→ 宿主上报 usage → 节点估算；返回新快照。 */
export function applyUsageSource(snapshot, ledger, sessionId) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const estimate = Number.isFinite(snapshot.usedTokensEstimate) ? snapshot.usedTokensEstimate : (Number.isFinite(snapshot.usedTokens) ? snapshot.usedTokens : (snapshot.nodes ?? []).reduce((n, x) => n + (Number(x.tokens) || 0), 0));
  let latest = null;
  try {
    if (typeof ledger?.latestRecord === 'function') {
      latest = ledger.latestRecord(sessionId);
    } else {
      const list = ledger?.records?.({ range: 'session', sessionId, limit: 1000 })?.records ?? [];
      for (const r of list) {
        if (!latest || (Number(r.time) || 0) > (Number(latest.time) || 0) || ((Number(r.time) || 0) === (Number(latest.time) || 0) && (Number(r.seq) || 0) > (Number(latest.seq) || 0))) latest = r;
      }
    }
  } catch { /* ignore */ }
  const prompt = latest ? (Number(latest.input) || 0) + (Number(latest.cached) || 0) + (Number(latest.cacheWrite) || 0) : 0;
  if (prompt > 0) {
    return { ...snapshot, usedTokens: prompt, usedTokensEstimate: estimate, usageSource: 'ledger', usageRecord: { time: latest.time, seq: latest.seq, model: latest.model } };
  }
  if (Number(snapshot.reportedTokens) > 0) {
    return { ...snapshot, usedTokens: Number(snapshot.reportedTokens), usedTokensEstimate: estimate, usageSource: 'ledger', usageRecord: { source: 'host' } };
  }
  return { ...snapshot, usedTokens: estimate, usedTokensEstimate: estimate, usageSource: 'estimate' };
}


/** 经宿主公开 credentials 服务读取指定余额 Provider 的 API Key；不直接读配置文件/环境/其它密钥存储。 */
export async function resolveHostBalanceKey(ctx, provider = 'deepseek') {
  const credentials = safeGet(ctx, 'credentials');
  if (!credentials || typeof credentials.resolve !== 'function') return '';
  const names = {
    deepseek: ['DEEPSEEK_API_KEY'],
    kimi: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
  }[provider];
  if (!names) return '';
  for (const id of [...names, provider]) {
    try {
      const resolved = await credentials.resolve(id);
      const value = typeof resolved === 'string' ? resolved : resolved?.value;
      if (typeof value === 'string' && value.trim() !== '') {
        return value.trim();
      }
    } catch { /* 继续尝试下一个公开凭据 id */ }
  }
  return '';
}

/** 兼容旧调用：DeepSeek 官方 Key。 */
export async function resolveHostDeepseekKey(ctx) {
  return resolveHostBalanceKey(ctx, 'deepseek');
}

/** 移植 cleanup-session-residue.py 的 /proc 探测：命令行含 /dsh/ 且包含 bin.js 或 dsh-go。 */
export function probeDshRunning() {
  const hits = [];
  let names = [];
  try { names = readdirSync('/proc'); } catch { return hits; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`).toString('utf8').replace(/\0/g, ' ').trim();
      if (!cmd) continue;
      if (cmd.includes('/dsh/') && (cmd.includes('bin.js') || cmd.includes('dsh-go')) && !cmd.includes('cleanup-session-residue')) {
        hits.push(`${name}: ${cmd.slice(0, 110)}`);
      }
    } catch { /* 进程可能已退出 */ }
  }
  return hits;
}

/**
 * 宿主安全删除接缝（与 DSH Go 桥 lib/session-deletion.js 相同的版本标记与 hooks）。
 * 不可用时返回 RANSCOPE_SESSION_DELETE_UNAVAILABLE，绝不降级为文件系统删除。
 */
export function createHostSessionDeleter(ctx, logger) {
  const seam = async () => {
    const persistence = safeGet(ctx, 'sessionPersistence');
    const lifecycle = safeGet(ctx, 'agentLoop');
    const cache = safeGet(ctx, 'sessionProjectionCache');
    const query = safeGet(ctx, 'sessionQuery');
    const schedule = safeGet(ctx, 'schedule');
    const workspace = safeGet(ctx, 'workspaceRegistry');
    if (persistence?.dshGoDeletion?.version !== 2
      || typeof lifecycle?.dshGoValidateForDeletion !== 'function' || typeof lifecycle?.dshGoDisposeForDeletion !== 'function'
      || cache?.dshGoDeletionVersion !== 1 || query?.dshGoDeletionVersion !== 1
      || schedule?.dshGoDeletionVersion !== 1 || workspace?.dshGoDeletionVersion !== 1) return undefined;
    if (process.platform === 'win32') return undefined;
    try { if (!await schedule.dshGoCanDelete()) return undefined; } catch { return undefined; }
    return { persistence, lifecycle, cache, query, schedule, workspace };
  };
  const hooks = (services) => ({
    validate: async (sessionId, options) => {
      await services.lifecycle.dshGoValidateForDeletion(sessionId, options);
      const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]));
      if (activity.length) throw Object.assign(new Error('Session has active work.'), { code: 'session-active' });
    },
    dispose: async (sessionId, { cascade = false } = {}) => {
      await services.lifecycle.dshGoDisposeForDeletion(sessionId, { cascade });
    },
    inspectTasks: (sessionId) => services.schedule.dshGoInspectDeletion(sessionId),
    cleanup: async (sessionId) => {
      await services.cache.dshGoForget(sessionId);
      await services.query.dshGoForget(sessionId);
      await services.workspace.dshGoForget(sessionId);
    },
  });
  return {
    async supported() { return (await seam()) !== undefined; },
    async deleteSession(sessionId) {
      const services = await seam();
      if (services === undefined) {
        return { ok: false, code: 'RANSCOPE_SESSION_DELETE_UNAVAILABLE', message: '当前宿主不支持安全删除会话' };
      }
      try {
        await services.persistence.dshGoDeletion.delete(sessionId, hooks(services));
        return { ok: true, message: '已删除' };
      } catch (error) {
        const mapped = mapHostDeleteError(error);
        logger?.warn?.(`ranscope session delete failed: ${mapped.code}`);
        return { ok: false, code: mapped.code, message: mapped.message };
      }
    },
  };
}
