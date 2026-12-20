import { evaluatePolicy, pressureOf } from './policy.js';
import { selectRange } from './selector.js';
import { buildSummaryPrompt } from './prompts.js';
import { detectProfile } from '../profiles/index.js';

/** 压缩引擎：普通轮次 0 次 LLM；shadow 只计划不写会话；单飞 + 全局 1 并发 + 冷却。 */
export class Compressor {
  constructor({ getConfig, store, profiles, summarizer, publisher, memory, emitter, logger, clock }) {
    this.getConfig = getConfig;
    this.store = store;
    this.profiles = profiles;
    this.summarizer = summarizer;
    this.publisher = publisher;
    this.memory = memory;
    this.emitter = emitter;
    this.logger = logger;
    this.clock = clock;
    this.running = new Set();
    this.lastCompactionAt = new Map();
    this.profileBySession = new Map();
    this.global = Promise.resolve();
  }
  /** session 级唯一档位解析：压缩、status、dashboard 共用同一缓存，并持久化最近一次结果。 */
  resolveProfile(config, snapshot) {
    const sessionId = snapshot?.sessionId;
    const fixed = config.engine.profile !== 'auto' && this.profiles.has(config.engine.profile) ? config.engine.profile : null;
    if (fixed) {
      const result = { profile: fixed, basis: 'config' };
      if (sessionId) this.profileBySession.set(sessionId, result);
      return result;
    }
    let prev = sessionId ? this.profileBySession.get(sessionId) : undefined;
    if (!prev && sessionId) {
      try {
        for (const line of this.store.readSessionLines(sessionId)) {
          if (line.t === 'profile' && this.profiles.has(line.profile)) prev = { profile: line.profile, basis: line.basis ?? 'previous' };
        }
      } catch { /* ignore */ }
    }
    const result = detectProfile({ tools: snapshot?.tools ?? [], userText: snapshot?.lastUserText ?? '', previous: prev?.profile });
    const normalized = { profile: result.profile, basis: result.basis };
    if (sessionId) {
      this.profileBySession.set(sessionId, normalized);
      if (prev?.profile !== normalized.profile || prev?.basis !== normalized.basis) {
        try { this.store.appendSession(sessionId, { t: 'profile', profile: normalized.profile, basis: normalized.basis, at: this.clock.now() }); } catch { /* ignore */ }
      }
    }
    return normalized;
  }
  buildPlan(snapshot, { manual = false } = {}) {
    const config = this.getConfig();
    const used = Number.isFinite(snapshot.usedTokens) ? snapshot.usedTokens : (snapshot.nodes ?? []).reduce((n, x) => n + (Number(x.tokens) || 0), 0);
    const window = Number(snapshot.window) || 0;
    const policy = evaluatePolicy({ usedTokens: used, contextWindow: window, config, manual, now: this.clock.now(), lastCompactionAt: this.lastCompactionAt.get(snapshot.sessionId) });
    const p = pressureOf(used, window);
    const resolved = this.resolveProfile(config, snapshot);
    const baseDef = this.profiles.get(resolved.profile) ?? this.profiles.get('writing');
    const cfgTail = config?.engine?.protectTail?.[resolved.profile];
    const tailProtect = Number.isInteger(cfgTail) && cfgTail >= 0 ? cfgTail : baseDef.tailProtect;
    const profileDef = { ...baseDef, tailProtect };
    const base = { sessionId: snapshot.sessionId, profile: resolved.profile, profileBasis: resolved.basis, pressure: p.percent, usedTokens: used, window, level: policy.level, mode: policy.mode, manual };
    if (!policy.active || !policy.trigger) return { ...base, should: false, reason: policy.reason };
    const selection = selectRange(snapshot.nodes ?? [], { profileDef, maxInputTokens: config.engine.maxInputTokens });
    if (!selection.ok) return { ...base, should: false, reason: selection.reason };
    const nodesBySeq = new Map((snapshot.nodes ?? []).map((n) => [n.seq, n]));
    const originalNodes = selection.seqs.map((seq) => { const n = nodesBySeq.get(seq); return { seq, role: n?.role ?? 'unknown', text: typeof n?.text === 'string' ? n.text.slice(0, 20000) : '' }; });
    return {
      ...base, should: true, reason: policy.reason, level: policy.level,
      startSeq: selection.startSeq, endSeq: selection.endSeq, seqs: selection.seqs,
      count: selection.count, coveredTokens: selection.coveredTokens, protectedTail: selection.protectedTail,
      originalNodes, profileDef, workspace: snapshot.workspace,
      contextBlocks: Array.isArray(snapshot.contextBlocks) ? snapshot.contextBlocks : [],
    };
  }
  async withGlobal(fn) {
    const prev = this.global;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    this.global = prev.then(() => gate);
    await prev;
    try { return await fn(); } finally { release(); }
  }
  /** snapshot 来自宿主适配器；surface 提供 commitCompaction。 */
  async run(snapshot, { manual = false, sourceCommandId, surface, signal } = {}) {
    const config = this.getConfig();
    if (config.engine.enabled === 'off') return { mode: 'off', published: false, plan: null };
    const sessionId = snapshot.sessionId;
    if (!snapshot.window || snapshot.window <= 0) return { mode: config.engine.enabled, published: false, plan: null, reason: 'no-context-window' };
    if (this.running.has(sessionId)) return { mode: config.engine.enabled, published: false, plan: null, reason: 'single-flight' };
    this.running.add(sessionId);
    try {
      const lockedRun = () => this.withGlobal(async () => {
        const plan = this.buildPlan(snapshot, { manual });
        const mode = plan.mode;
        if (!plan.should) return { mode, published: false, plan };
        if (mode === 'shadow') {
          this.logger?.info?.(`ranscope: 计划压缩（shadow）session=${sessionId} profile=${plan.profile}(${plan.profileBasis}) level=${plan.level} seqs=${plan.startSeq}-${plan.endSeq} nodes=${plan.count} covered≈${plan.coveredTokens} pressure=${plan.pressure}% reason=${plan.reason}`);
          return { mode, published: false, plan };
        }
        const taskId = `task_${this.clock.now()}_${Math.random().toString(36).slice(2, 8)}`;
        try { this.store.appendSession(sessionId, { t: 'operation', op: 'compress-pending', taskId, at: this.clock.now(), profile: plan.profile, seqStart: plan.startSeq, seqEnd: plan.endSeq }); } catch { /* pending log is best-effort */ }
        try {
          const prompt = buildSummaryPrompt({ profileDef: plan.profileDef, nodes: plan.originalNodes, contextBlocks: plan.contextBlocks, budgets: config.engine.summaryBudget, maxOutputTokens: config.engine.maxOutputTokens });
          let output;
          try {
            output = await this.summarizer.summarize({ profile: plan.profile, prompt, config, route: snapshot.route, signal });
          } catch (error) {
            this.emitter?.emit('compression:failed', { sessionId, stage: 'summarize', code: 'RANSCOPE_SUMMARY_FAILED', message: error?.message ?? String(error) });
            return { mode, published: false, plan, failed: 'summarize', error: error?.message ?? String(error) };
          }
          let result;
          try {
            result = await this.publisher.publish({
              sessionId, profile: plan.profile, plan, output, surface,
              now: this.clock.now(), sourceCommandId,
              provider: snapshot.route?.provider, model: snapshot.route?.model,
              rawText: output.raw, signal,
            });
          } catch (error) {
            this.emitter?.emit('compression:failed', { sessionId, stage: 'publish', code: 'RANSCOPE_PUBLISH_FAILED', message: error?.message ?? String(error) });
            this.logger?.warn?.(`ranscope: 压缩发布失败 session=${sessionId}: ${error?.message ?? error}`);
            return { mode, published: false, plan, failed: 'publish', error: error?.message ?? String(error) };
          }
          this.lastCompactionAt.set(sessionId, this.clock.now());
          this.logger?.info?.(`ranscope: 压缩完成 session=${sessionId} id=${result.compartment.id} profile=${plan.profile} seqs=${plan.startSeq}-${plan.endSeq} covered≈${plan.coveredTokens} summary≈${result.compartment.summaryTokens}`);
          return { mode, published: true, plan, result };
        } finally {
          try { this.store.appendSession(sessionId, { t: 'operation', op: 'pending-done', taskId, at: this.clock.now() }); } catch { /* ignore */ }
        }
      });
      return await (typeof this.store.withLock === 'function' ? this.store.withLock('ranscope-write', lockedRun) : lockedRun());
    } finally {
      this.running.delete(sessionId);
    }
  }
}
