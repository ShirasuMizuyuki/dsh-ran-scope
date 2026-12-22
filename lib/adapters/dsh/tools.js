/** 工具注册：ctx_expand / ctx_reduce / ctx_memory；以及 tools/post-execute 稳定标签 [rc#N]。 */
import { estimateTokens } from '../../core/tokens.js';

const REACH = async () => {
  try { const mod = await import('@deepseek-ai/dsh-tools'); return mod.defineTool; } catch { return null; }
};
const safeName = (id) => String(id ?? 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'default';

/** 持久化 tag → {callId, seq} 映射（每会话一个 sessions/<id>.tags.json）。 */
export function createTagRegistry(store, logger) {
  const cache = new Map();
  const fileOf = (sessionId) => store.path('sessions', `${safeName(sessionId)}.tags.json`);
  const load = (sessionId) => {
    if (cache.has(sessionId)) return cache.get(sessionId);
    const raw = store.readJSON(fileOf(sessionId), null);
    const data = raw && raw.schemaVersion === 1 && raw.byTag && raw.byCall ? raw : { schemaVersion: 1, next: 1, byTag: {}, byCall: {} };
    cache.set(sessionId, data);
    return data;
  };
  const persist = (sessionId, data) => {
    try { store.writeJSON(fileOf(sessionId), { ...data, updatedAt: Date.now() }); }
    catch (error) { logger?.warn?.(`ranscope tag persist failed: ${error?.message ?? error}`); }
  };
  const parseTag = (input) => {
    const m = /(?:\[?\s*rc\s*#?\s*|§\s*|^)(\d+)\s*\]?$/i.exec(String(input ?? '').trim());
    return m ? String(Number(m[1])) : null;
  };
  return {
    assign(sessionId, callId) {
      const data = load(sessionId);
      if (data.byCall[callId] !== undefined) return Number(data.byCall[callId]);
      const tag = Number(data.next) || 1;
      data.next = tag + 1;
      data.byCall[callId] = String(tag);
      data.byTag[String(tag)] = { callId, seq: null, at: Date.now() };
      persist(sessionId, data);
      return tag;
    },
    bind(sessionId, callId, seq) {
      if (!sessionId || !callId || !Number.isInteger(seq)) return;
      const data = load(sessionId);
      const tag = data.byCall[callId];
      if (tag === undefined) return;
      const entry = data.byTag[tag];
      if (entry && entry.seq === null) { entry.seq = seq; persist(sessionId, data); }
    },
    resolveTag(sessionId, input) {
      const tag = parseTag(input);
      if (tag === null) return null;
      const data = load(sessionId);
      const entry = data.byTag[tag];
      return entry ? { tag: Number(tag), callId: entry.callId, seq: Number.isInteger(entry.seq) ? entry.seq : null } : null;
    },
    resolveSeq(sessionId, seq) {
      const data = load(sessionId);
      for (const [tag, entry] of Object.entries(data.byTag)) if (entry.seq === seq) return { tag: Number(tag), callId: entry.callId, seq };
      return null;
    },
    all(sessionId) { return load(sessionId).byTag; },
  };
}

/** tools/post-execute：给大工具结果加 [rc#N] 前缀；失败原样接受，不影响结果。 */
export function registerToolTagging(ctx, core, tags, logger) {
  if (typeof ctx.on !== 'function') return () => {};
  return ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind !== 'accept' || result?.isError) return decision;
      const sessionId = exec?.agent?.session?.id ?? exec?.session?.id;
      if (!sessionId || typeof exec.callId !== 'string') return decision;
      const content = decision.content ?? result.content;
      if (!Array.isArray(content)) return decision;
      const firstText = content.findIndex((b) => b?.type === 'text' && typeof b.text === 'string');
      if (firstText < 0) return decision;
      const text = content[firstText].text;
      if (text.startsWith('[rc#') || estimateTokens(text) < 120) return decision;
      const tag = tags.assign(sessionId, exec.callId);
      const tagged = content.map((block, i) => i === firstText ? { ...block, text: `[rc#${tag}] ${block.text}` } : block);
      return { ...decision, content: tagged };
    } catch (error) {
      logger?.warn?.(`ranscope tool tagging failed: ${error?.message ?? error}`);
      return decision;
    }
  });
}

export async function registerTools(ctx, core, activeSessions, surface, tags) {
  const tools = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined);
  if (!tools || typeof tools.register !== 'function') return [];
  const defineTool = await REACH();
  const remember = (exec) => { const s = exec?.agent?.session; if (s?.id) activeSessions.set(s.id, s); return s; };
  const renderText = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 12000) }];

  const specs = [
    {
      name: 'ctx_expand',
      description: '展开 Ran Scope 隔间：返回已保存的摘要与原文节点快照（不重新执行工具，不改写会话表层）。参数 id 为隔间 ID（rc_...）。',
      parameters: { id: { type: 'string', required: true, description: '隔间 ID，例如 rc_...' } },
      output: { schema: { type: 'json' }, render: renderText },
      async execute(args) {
        const res = await core.api.context.expand(String(args.id ?? ''));
        if (!res?.ok) return { ok: false, error: { code: res.code ?? 'RANSCOPE_EXPAND_FAILED', message: res.message ?? 'expand failed', details: res.details ?? null } };
        return { ok: true, compartment: res.compartment, original: res.original };
      },
    },
    {
      name: 'ctx_reduce',
      description: '回收一个表层工具结果：把它替换为 [dropped ...] 占位事件，原文保留在日志中。工具结果开头的 [rc#N] 标签可直接作为 tag 传入；也支持 seq（事件序号）或 ref（"sessionId:seq"）。',
      parameters: {
        sessionId: { type: 'string', description: '会话 ID，省略时取当前会话' },
        tag: { type: 'string', description: '工具结果标签 [rc#N] 中的 N，例如 "3"' },
        seq: { type: 'integer', description: '要回收的 tool/result 事件 seq' },
        ref: { type: 'string', description: 'sessionId:seq 形式引用' },
      },
      output: { schema: { type: 'json' }, render: renderText },
      async execute(args, exec) {
        const s = remember(exec);
        let sessionId = typeof args.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : null;
        let seq = Number.isInteger(args.seq) ? args.seq : null;
        let refSessionId = null;
        if (typeof args.ref === 'string' && args.ref.includes(':')) {
          const at = args.ref.indexOf(':');
          const sid = args.ref.slice(0, at); const sq = Number(args.ref.slice(at + 1));
          if (sid !== '') refSessionId = sid;
          if (seq === null && Number.isInteger(sq) && sq >= 0) seq = sq;
        }
        sessionId = sessionId || refSessionId || s?.id || null;
        if (args.tag !== undefined && args.tag !== null && String(args.tag).trim() !== '') {
          if (!sessionId) return { ok: false, error: { code: 'RANSCOPE_BAD_REF', message: 'sessionId is required when using tag' } };
          const entry = tags?.resolveTag(sessionId, args.tag);
          if (!entry) return { ok: false, error: { code: 'RANSCOPE_TAG_NOT_FOUND', message: `tag ${args.tag} not found；请使用工具结果开头的 [rc#N] 标签` } };
          seq = entry.seq;
          if (!Number.isInteger(seq)) {
            const live = activeSessions.get(sessionId);
            try {
              const events = live?.snapshotEvents?.() ?? [];
              const found = events.find((e) => e?.type === 'tool/result' && (e.data?.message?.toolCallId === entry.callId || e.data?.message?.source?.callId === entry.callId));
              if (found) { seq = found.seq; tags.bind(sessionId, entry.callId, found.seq); }
            } catch { /* ignore */ }
          }
          if (!Number.isInteger(seq)) return { ok: false, error: { code: 'RANSCOPE_TAG_UNBOUND', message: `tag ${entry.tag} 还没有对应的结果事件` } };
        }
        if (!sessionId || !Number.isInteger(seq) || seq < 0) {
          return { ok: false, error: { code: 'RANSCOPE_BAD_REF', message: '需要 tag、seq 或 sessionId:seq 之一' } };
        }
        const res = await core.api.context.reduce({ sessionId, seq, tag: args.tag ?? tags?.resolveSeq?.(sessionId, seq)?.tag });
        return res?.ok ? res : { ok: false, error: res?.code ? { code: res.code, message: res.message ?? 'reduce failed', details: res.details ?? null } : (res?.error ?? { code: 'RANSCOPE_REDUCE_FAILED', message: 'reduce failed' }) };
      },
    },
    {
      name: 'ctx_memory',
      description: '查询或提议 Ran Scope 记忆：传 query 检索；传 propose（JSON 对象或字符串）写入记忆。',
      parameters: {
        query: { type: 'string', description: '检索关键词' },
        category: { type: 'string', description: '可选的记忆分类' },
        limit: { type: 'integer', description: '返回条数，默认 10' },
        propose: { type: 'json', description: '要写入的记忆记录 {scope, category, text, importance}' },
      },
      output: { schema: { type: 'json' }, render: renderText },
      async execute(args, exec) {
        const s = remember(exec);
        if (args.propose !== undefined && args.propose !== null) {
          let record = args.propose;
          if (typeof record === 'string') { try { record = JSON.parse(record); } catch { return { ok: false, error: { code: 'RANSCOPE_BAD_JSON', message: 'propose is not valid JSON' } }; } }
          if (record && typeof record === 'object' && s?.id && record.scope === 'session') record = { ...record, sessionId: s.id };
          return core.api.memory.propose({ source: 'ctx_memory', ...record });
        }
        const limit = Number.isInteger(args.limit) ? args.limit : (core.api.config.get().memory?.searchLimit ?? 10);
        const result = core.api.memory.search(args.query ?? '', { category: args.category, limit });
        if (s?.id) result.sessionId = s.id;
        return result;
      },
    },
  ];
  const disposers = [];
  for (const spec of specs) {
    try {
      const def = defineTool ? defineTool(spec) : {
        name: spec.name, description: spec.description,
        parameters: {
          type: 'object',
          properties: Object.fromEntries(Object.entries(spec.parameters).map(([k, v]) => [k, { type: v.type === 'json' ? 'object' : v.type, description: v.description }])),
          required: Object.entries(spec.parameters).filter(([, v]) => v.required).map(([k]) => k),
        },
        output: { schema: { type: 'object' }, render: spec.output.render },
        execute: spec.execute,
      };
      const dispose = tools.register(def);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) { core.internal.logger?.warn?.(`ranscope tool ${spec.name} register failed: ${error?.message ?? error}`); }
  }
  return disposers;
}
