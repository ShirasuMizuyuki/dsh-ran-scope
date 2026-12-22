import { FileStore } from '../stores/file-store.js';
import { clone, defaultConfig, validateConfig, defaultDshHome } from '../stores/schema.js';
import { createSecretStore, redactSecrets } from '../stores/secret-store.js';
import { createBalanceManager } from '../ledger/balance.js';
import { createSessionsManager } from '../sessions/index.js';
import { settingsModel, validateSettingsPatch, maintenanceInfo, SETTINGS_SCHEMA_VERSION } from '../settings/index.js';
import { Emitter } from '../core/emitter.js';
import { createClock } from '../core/clock.js';
import { RanScopeError, errorJSON } from '../core/errors.js';
import { createProfiles } from '../profiles/index.js';
import { Memory } from '../memory/store.js';
import { UsageLedger } from '../ledger/ledger.js';
import { Summarizer } from '../engine/summarizer.js';
import { Publisher } from '../engine/publisher.js';
import { Compressor } from '../engine/compressor.js';
import { loadCompartments, markExpanded, updateCompartment } from '../engine/recovery.js';
import { buildSummaryPrompt } from '../engine/prompts.js';
import { summaryTextOf } from '../engine/publisher.js';
import { estimateTokens } from '../core/tokens.js';
import { validateSummary } from '../core/validate.js';
import { plainJSON, sha256 } from '../core/json.js';
import { PACKAGE_VERSION } from '../core/version.js';
import { capabilitiesOf, API_VERSION, ENGINE_VERSION } from './capabilities.js';

const timeout = (promise, ms, code = 'RANSCOPE_TIMEOUT') => Promise.race([
  Promise.resolve(promise),
  new Promise((_, reject) => { const t = setTimeout(() => reject(new RanScopeError(code, 'extension timed out')), ms); if (t.unref) t.unref(); }),
]);

/** 纯核心公共接口（v1 冻结）。不 import DSH、不访问宿主全局对象。 */
export function create(options = {}) {
  const logger = options.logger ?? { info() {}, warn() {}, error() {}, debug() {} };
  const clock = createClock(options.clock);
  const storage = options.storage && typeof options.storage === 'object' && typeof options.storage.appendSession === 'function'
    ? options.storage : new FileStore(String(options.storage ?? ''), logger, { dshHome: options.dshHome, homeDir: options.homeDir });
  const emitter = new Emitter(logger);
  const profiles = createProfiles();
  const memory = new Memory({ store: storage, clock, logger });
  const ledger = new UsageLedger({ store: storage, clock, logger, sessionsRoot: options.sessionsRoot, emitter });
  const secretStore = options.secretStore ?? (storage.vault ? createSecretStore({ vault: storage.vault, root: storage.root, logger })
    : (storage.root ? createSecretStore({ root: storage.root, logger }) : null));
  const resolveHostKey = typeof options.resolveHostKey === 'function' ? options.resolveHostKey : async () => '';
  const readManualKey = (provider = 'deepseek') => (secretStore ? secretStore.readKey(provider) : '');
  const balanceManager = createBalanceManager({
    store: storage, config: () => config(), resolveHostKey, readManualKey, logger,
    fetchImpl: options.fetchImpl, emit: (name, payload) => emitter.emit(name, payload),
    now: () => clock.now(),
  });
  const sessionsManager = createSessionsManager({
    dshHome: String(options.dshHome ?? defaultDshHome()), ranscopeRoot: storage.root ?? '',
    deleteSession: options.deleteSession, dshRunning: options.dshRunning,
    isRunning: options.isRunningSession, getConfig: () => config(), now: () => clock.now(),
  });
  const writeLock = (fn) => (typeof storage.withLock === 'function' ? storage.withLock('ranscope-write', fn) : Promise.resolve().then(fn));
  const secretInfo = (provider = config().usage?.balance?.provider ?? 'deepseek') => (secretStore ? secretStore.metadata(provider) : { configured: false, masked: '' });
  const secretAll = () => (secretStore ? (secretStore.metadataAll ? secretStore.metadataAll() : { deepseek: secretStore.metadata() }) : {});
  const defaultSummarizer = new Summarizer({ llm: options.llm, profiles, logger });
  const publisher = new Publisher({ store: storage, memory, emitter, logger, getConfig: () => config() });
  const sources = new Map();
  const summarizers = new Map();
  const embeddings = new Map();
  let surfaceProvider = null;
  const state = { lastCommands: null };

  const config = () => {
    const cfg = storage.loadConfig();
    state.lastCommands = cfg.commands?.canonical;
    return cfg;
  };
  // 空 storage 时也允许 capabilities 调用（不落盘）
  try { storage.loadConfig(); } catch (error) { logger.warn?.(`ranscope config init failed: ${error.message}`); }
  // 启动时同时触发 secrets 迁移/恢复，避免旧路径密钥在首次清理备份前尚未迁移。
  try { if (secretStore) (secretStore.metadataAll ? secretStore.metadataAll() : secretStore.metadata()); } catch (error) { logger.warn?.(`ranscope secrets init failed: ${error?.message ?? error}`); }

  function embeddingsIds() { return [...embeddings.keys()]; }
  function configureProvider(provider, vectorCfg) {
    if (!provider) return;
    provider.configured = true;
    if (typeof provider.configure !== 'function') return;
    try {
      const r = provider.configure(clone(vectorCfg ?? {}));
      if (r && typeof r.catch === 'function') r.catch((error) => { provider.configured = false; logger.warn?.(`ranscope embedding provider ${provider.id} configure failed: ${error?.message ?? error}`); });
    } catch (error) { provider.configured = false; logger.warn?.(`ranscope embedding provider ${provider.id} configure failed: ${error?.message ?? error}`); }
  }
  function configureAllProviders(vectorCfg) { for (const provider of embeddings.values()) configureProvider(provider, vectorCfg); }
  function providerInfo(provider) {
    let status = null;
    try { status = typeof provider.status === 'function' ? provider.status() : null; } catch (error) { status = { error: error?.message ?? String(error) }; }
    return { id: provider.id, configured: typeof provider.configure === 'function' ? provider.configured !== false : true, status: plainJSON(status) };
  }
  function embeddingsStatus() {
    const cfg = config();
    const providers = [...embeddings.values()].map(providerInfo);
    const provider = cfg.vector?.provider || '';
    const enabled = cfg.vector?.enabled === 'auto';
    return {
      enabled, mode: cfg.vector?.enabled ?? 'off', provider, vector: clone(cfg.vector ?? {}), providers,
      available: providers.length > 0, active: enabled && provider !== '' && embeddings.has(provider),
    };
  }
  async function vectorInvoke(method) {
    const cfg = config();
    const id = cfg.vector?.provider;
    const provider = id ? embeddings.get(id) : null;
    if (!provider) throw new RanScopeError('RANSCOPE_VECTOR_UNAVAILABLE', '未配置可用的向量 Provider，请先注册并选择 Provider');
    if (typeof provider[method] !== 'function') throw new RanScopeError('RANSCOPE_VECTOR_UNSUPPORTED', `当前 Provider 不支持${method === 'rebuild' ? '重建索引' : '测试'}`);
    return timeout(Promise.resolve(provider[method](clone(cfg.vector))), 15000, 'RANSCOPE_VECTOR_TIMEOUT');
  }
  function configMetaInfo() {
    const meta = typeof storage.configMeta === 'function' ? storage.configMeta() : {};
    return maintenanceInfo({
      version: options.version ?? PACKAGE_VERSION, dataRoot: storage.root ?? '', lastSavedAt: meta.lastSavedAt ?? '',
      vault: meta.vault ?? {},
    });
  }
  function settingsModelNow(cfg = config()) {
    return settingsModel(cfg, {
      summarizers: [...summarizers.keys()], embeddings: embeddingsIds(),
      maintenance: configMetaInfo(), secret: secretInfo(cfg.usage?.balance?.provider ?? 'deepseek'), secrets: secretAll(),
    });
  }
  function applySecretUpdates(secretUpdates = []) {
    if (!secretStore) return;
    const currentProvider = config().usage?.balance?.provider ?? 'deepseek';
    for (const update of secretUpdates) {
      if (update.path !== 'usage.balance.apiKey') continue;
      const provider = update.provider ?? currentProvider;
      if (update.value === '') secretStore.clearKey(provider);
      else secretStore.setKey(provider, update.value);
    }
  }
  function saveValidatedConfig(next, { secretUpdates = [], touchedBalance = false } = {}) {
    const validationOptions = { summarizers: ['default', ...summarizers.keys()], embeddingProviders: embeddingsIds() };
    storage.saveConfig(next, validationOptions);
    configureAllProviders(next.vector);
    applySecretUpdates(secretUpdates);
    if (touchedBalance) balanceManager.invalidate();
    else for (const update of secretUpdates) balanceManager.invalidate(update.provider);
    emitter.emit('config:changed', { config: plainJSON(next) });
  }
  function balanceErrorOf(balance) {
    if (!balance || balance.ok === false) return { code: 'RANSCOPE_BALANCE_FAILED', message: '余额查询失败' };
    if (balance.keySource === 'off') return { code: 'RANSCOPE_BALANCE_UNSUPPORTED', message: '余额查询已关闭' };
    if (balance.status === 'no-key') return { code: 'RANSCOPE_BALANCE_NO_KEY', message: '未配置 API Key，请到设置手动填写' };
    if (balance.status === 'unsupported') return { code: 'RANSCOPE_BALANCE_UNSUPPORTED', message: '该中转站不支持余额查询' };
    if (balance.status === 'error') {
      const msg = typeof balance.error === 'string' ? balance.error : '';
      if (/429|频繁|限流/.test(msg)) return { code: 'RANSCOPE_BALANCE_RATE_LIMIT', message: '余额查询过于频繁，请稍后再试' };
      return { code: 'RANSCOPE_BALANCE_FAILED', message: `余额查询失败：${redactSecrets(msg || '未知错误')}` };
    }
    return null;
  }

  const summarizerFacade = {
    async summarize(args) {
      const id = args.config?.engine?.summarizer ?? 'default';
      const provider = summarizers.get(id);
      if (provider) {
        try {
          const raw = await timeout(provider.run({ ...args, id, config: args.config }), Math.max(100, args.config.engine.deadlineMs), 'RANSCOPE_SUMMARIZER_TIMEOUT');
          const parsed = typeof raw === 'string' ? (() => { try { const t = raw.trim(); const s = t.indexOf('{'); const e = t.lastIndexOf('}'); return s >= 0 && e > s ? JSON.parse(t.slice(s, e + 1)) : null; } catch { return null; } })() : raw;
          const rawText = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
          const checked = validateSummary(parsed, args.profile, args.config.engine.summaryBudget, args.config.engine.maxOutputTokens);
          if (!checked.ok) throw new Error(checked.errors.join('; '));
          return { ...checked.value, ledger: profiles.normalizeLedger(args.profile, checked.value.ledger), profileDef: profiles.get(args.profile), raw: rawText };
        } catch (error) {
          logger.warn?.(`ranscope custom summarizer ${id} failed: ${error.message}`);
          throw error;
        }
      }
      if (id !== 'default') throw new RanScopeError('RANSCOPE_SUMMARIZER_NOT_FOUND', `summarizer ${id} is not registered`);
      return defaultSummarizer.summarize(args);
    },
  };
  const compressor = new Compressor({ getConfig: config, store: storage, profiles, summarizer: summarizerFacade, publisher, memory, emitter, logger, clock });

  function blocksOf(result, sourceId) {
    if (!result || typeof result !== 'object') return [];
    const out = [];
    const push = (block, fallbackKind) => {
      if (!block) return;
      if (typeof block === 'string') { if (block.trim() !== '') out.push({ source: sourceId, kind: fallbackKind, title: '', text: block.trim().slice(0, 4000) }); return; }
      if (typeof block !== 'object' || typeof block.text !== 'string' || block.text.trim() === '') return;
      out.push({ source: sourceId, id: block.id, kind: block.kind ?? fallbackKind, title: typeof block.title === 'string' ? block.title : '', text: block.text.trim().slice(0, 4000) });
    };
    for (const block of Array.isArray(result.contextBlocks) ? result.contextBlocks : []) push(block, 'context');
    for (const block of Array.isArray(result.blocks) ? result.blocks : []) push(block, 'context');
    if (typeof result.work === 'string' && result.work.trim() !== '') push({ kind: 'work', title: '作品', text: result.work }, 'work');
    if (typeof result.chapter === 'string' && result.chapter.trim() !== '') push({ kind: 'chapter', title: '章节', text: result.chapter }, 'chapter');
    if (Array.isArray(result.hints)) for (const h of result.hints) push(h, 'hint');
    if (typeof result.canonical === 'string' && result.canonical.trim() !== '') push({ kind: 'canonical', title: '规范', text: result.canonical }, 'canonical');
    return out;
  }
  /** 合并多个只读 source：DSH/宿主源提供表层快照，其它源只追加 contextBlocks，绝不伪造会话节点。 */
  async function snapshotOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') throw new RanScopeError('RANSCOPE_BAD_SESSION', 'sessionId is required');
    const list = [...sources.values()].filter((s) => s.scope === 'session' || s.scope === 'all').sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || String(a.id).localeCompare(String(b.id)));
    if (list.length === 0) throw new RanScopeError('RANSCOPE_NO_SOURCE', 'no session source registered');
    const results = await Promise.all(list.map(async (source) => {
      try {
        const result = await timeout(source.read(sessionId), Number(source.timeoutMs) || 5000, 'RANSCOPE_SOURCE_TIMEOUT');
        return { source, result };
      } catch (error) {
        logger.warn?.(`ranscope source ${source.id} failed: ${error?.message ?? error}`);
        return { source, result: null, error };
      }
    }));
    let base = null;
    const blocks = [];
    const seen = new Set();
    for (const { source, result } of results) {
      if (!result || typeof result !== 'object') continue;
      const hasSurface = Array.isArray(result.nodes) || Number.isFinite(result.window) || Array.isArray(result.events) || result.usedTokens !== undefined;
      if (hasSurface && base === null) base = result;
      for (const block of blocksOf(result, source.id)) {
        const key = `${block.source}\u0000${block.id ?? block.title}\u0000${block.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (blocks.length < 50) blocks.push(block);
      }
    }
    if (!base) throw new RanScopeError('RANSCOPE_NO_SNAPSHOT', 'no source returned a surface snapshot');
    return { ...base, contextBlocks: blocks };
  }
  const compartmentCache = new Map();
  function compartmentsOf(sessionId) {
    try {
      const version = typeof storage.sessionVersion === 'function' ? storage.sessionVersion(sessionId) : null;
      const hit = compartmentCache.get(sessionId);
      if (hit && version !== null && hit.version === version) return hit.list;
      const list = loadCompartments(storage, sessionId);
      compartmentCache.set(sessionId, { version, list });
      return list;
    } catch { return []; }
  }
  function findCompartment(id) {
    let dir;
    try { dir = storage.listSessionFiles?.() ?? []; } catch { dir = []; }
    for (const sessionId of dir) {
      const comp = compartmentsOf(sessionId).find((c) => c.id === id);
      if (comp) return { sessionId, compartment: comp };
    }
    return null;
  }

  const api = {
    apiVersion: API_VERSION,
    engineVersion: ENGINE_VERSION,
    capabilities() { return plainJSON(capabilitiesOf({ profiles: profiles.list(), commands: Object.values(config().commands.canonical), tools: ['ctx_expand', 'ctx_reduce', 'ctx_memory'], embedding: config().vector?.enabled })); },
    profiles: {
      register(def) {
        try {
          if (['writing', 'editing', 'coding'].includes(def?.id)) {
            throw new RanScopeError('RANSCOPE_PROFILE_PROTECTED', `built-in profile ${def.id} cannot be replaced`);
          }
          const dispose = profiles.register({ ...def, capabilities: def?.capabilities ?? ['profile:register'] });
          return { ok: true, id: def.id, dispose: typeof dispose === 'function' ? () => { dispose(); return { ok: true }; } : null };
        } catch (error) {
          if (error instanceof RanScopeError) return errorJSON(error);
          return errorJSON(new RanScopeError('RANSCOPE_BAD_PROFILE', error?.message ?? String(error)));
        }
      },
      list() { return plainJSON(profiles.list()); },
    },
    sources: {
      register(def) {
        try {
          if (!def || typeof def.id !== 'string' || typeof def.read !== 'function') throw new RanScopeError('RANSCOPE_BAD_SOURCE', 'source requires id and read()');
          if (def.scope !== 'session' && def.scope !== 'project' && def.scope !== 'all') throw new RanScopeError('RANSCOPE_BAD_SOURCE', 'source scope must be session/project/all');
          const record = { id: def.id, scope: def.scope, read: def.read, capabilities: def.capabilities ?? ['read:session'], timeoutMs: def.timeoutMs, priority: Number.isFinite(def.priority) ? def.priority : 0 };
          sources.set(def.id, record);
          return { ok: true, id: def.id, dispose: () => { sources.delete(def.id); return { ok: true }; } };
        } catch (error) { return errorJSON(error); }
      },
      list() { return [...sources.values()].map((s) => ({ id: s.id, scope: s.scope, capabilities: s.capabilities, priority: s.priority })); },
    },
    summarizers: {
      register(def) {
        try {
          if (!def || typeof def.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(def.id) || typeof def.run !== 'function') throw new RanScopeError('RANSCOPE_BAD_SUMMARIZER', 'summarizer requires id (lowercase) and run()');
          summarizers.set(def.id, { id: def.id, run: def.run, capabilities: def.capabilities ?? ['summarize:write'] });
          return { ok: true, id: def.id, dispose: () => { summarizers.delete(def.id); return { ok: true }; } };
        } catch (error) { return errorJSON(error); }
      },
      list() { return [...summarizers.values()].map((x) => ({ id: x.id, capabilities: x.capabilities })); },
    },
    embeddings: {
      register(provider) {
        try {
          if (!provider || typeof provider.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(provider.id) || typeof provider.run !== 'function') throw new RanScopeError('RANSCOPE_BAD_EMBEDDING', 'embedding provider requires id (lowercase) and run()');
          const record = { ...provider, id: provider.id, capabilities: provider.capabilities ?? ['embed:read'], configured: false };
          embeddings.set(provider.id, record);
          // 注册不受 enabled 限制；配置始终传给 provider，是否使用由 vector.enabled 决定。
          configureProvider(record, config().vector);
          return { ok: true, id: provider.id, dispose: () => { embeddings.delete(provider.id); return { ok: true }; } };
        } catch (error) { return errorJSON(error); }
      },
      list() { return plainJSON([...embeddings.values()].map(providerInfo)); },
      status() { return plainJSON({ ok: true, ...embeddingsStatus() }); },
      async test() { try { return plainJSON({ ok: true, result: await vectorInvoke('test') }); } catch (error) { return { ok: false, ...errorJSON(error) }; } },
      async rebuild() { try { return plainJSON({ ok: true, result: await vectorInvoke('rebuild') }); } catch (error) { return { ok: false, ...errorJSON(error) }; } },
    },
    events: {
      on(name, fn) {
        const allowed = ['compartment:created', 'compartment:expanded', 'memory:promoted', 'compression:failed', 'usage:recorded', 'usage:refreshed', 'emergency:reclaimed', 'config:changed', 'balance:updated', 'session:deleted', 'sessions:residues-cleaned'];
        if (!allowed.includes(name)) throw new RanScopeError('RANSCOPE_BAD_EVENT', `unknown event ${name}`);
        emitter.on(name, fn);
        return () => { emitter.off?.(name, fn); };
      },
    },
    context: {
      async status(sessionId) {
        try {
          const snap = await snapshotOf(sessionId);
          const cfg = config();
          const comps = compartmentsOf(sessionId);
          const used = Number.isFinite(snap.usedTokens) ? snap.usedTokens : 0;
          const window = Number(snap.window) || 0;
          const resolved = compressor.resolveProfile(cfg, { ...snap, sessionId });
          return plainJSON({
            ok: true, sessionId, updatedAt: clock.now(),
            window, usedTokens: used, usageSource: snap.usageSource ?? 'estimate', pressure: window > 0 ? Math.round((used / window) * 1000) / 10 : null,
            enabled: cfg.engine.enabled, profile: resolved.profile, profileBasis: resolved.basis,
            compartments: comps.length, tombstones: comps.filter((c) => c.expanded).length,
            contextBlocks: Array.isArray(snap.contextBlocks) ? snap.contextBlocks.length : 0,
            memory: memory.stats(), ledger: ledger.stats(),
          });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async compartments(sessionId) {
        try { return plainJSON({ ok: true, sessionId, compartments: compartmentsOf(sessionId) }); }
        catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async expand(compartmentId) {
        try {
          return await writeLock(async () => {
          const found = findCompartment(compartmentId);
          if (!found) throw new RanScopeError('RANSCOPE_NOT_FOUND', 'compartment not found');
          const original = storage.readOriginal(found.compartment.originalRef);
          if (!original) throw new RanScopeError('RANSCOPE_ORIGINAL_MISSING', 'compartment original snapshot is missing');
          if (!found.compartment.expanded) {
            markExpanded(storage, found.sessionId, compartmentId, true, clock.now());
            if (surfaceProvider?.expandCompartment) await timeout(surfaceProvider.expandCompartment(found), 5000, 'RANSCOPE_EXPAND_TIMEOUT');
            emitter.emit('compartment:expanded', { sessionId: found.sessionId, compartmentId });
          }
          const compartment = { ...found.compartment, expanded: true };
          return plainJSON({ ok: true, compartment, original });
          });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async original(compartmentId) {
        try {
          const found = findCompartment(compartmentId);
          if (!found) throw new RanScopeError('RANSCOPE_NOT_FOUND', 'compartment not found');
          const original = storage.readOriginal(found.compartment.originalRef);
          if (!original) throw new RanScopeError('RANSCOPE_ORIGINAL_MISSING', 'compartment original snapshot is missing');
          return plainJSON({ ok: true, compartment: found.compartment, original });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async reduce(ref) {
        try {
          return await writeLock(async () => {
            if (!surfaceProvider?.reduceToolResult) throw new RanScopeError('RANSCOPE_NO_SURFACE', 'no surface provider');
            const result = await timeout(surfaceProvider.reduceToolResult(ref), 5000, 'RANSCOPE_REDUCE_TIMEOUT');
            return plainJSON({ ok: true, result });
          });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async compressNow(sessionId, opts = {}) {
        try {
          const snap = await snapshotOf(sessionId);
          if (!surfaceProvider) throw new RanScopeError('RANSCOPE_NO_SURFACE', 'no surface provider');
          const result = await compressor.run(snap, { manual: true, sourceCommandId: opts.sourceCommandId, surface: surfaceProvider, signal: opts.signal });
          return plainJSON({ ok: !result.failed, ...result });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      /** F6：用原文快照按当前档位重新摘要最近有效隔间；只更新存储，不重复压缩表层。 */
      async recompress(sessionId, opts = {}) {
        try {
          return await writeLock(async () => {
          if (typeof sessionId !== 'string' || sessionId === '') throw new RanScopeError('RANSCOPE_BAD_SESSION', 'sessionId is required');
          const cfg = config();
          const comps = compartmentsOf(sessionId);
          const comp = [...comps].reverse().find((c) => c.status === 'committed' && !c.failed);
          if (!comp) throw new RanScopeError('RANSCOPE_NOT_FOUND', 'no committed compartment to recompress');
          const original = storage.readOriginal(comp.originalRef);
          if (!original || !Array.isArray(original.nodes)) throw new RanScopeError('RANSCOPE_ORIGINAL_MISSING', 'compartment original snapshot is missing');
          let snap = null;
          try { snap = await snapshotOf(sessionId); } catch (error) { logger.warn?.(`ranscope recompress snapshot unavailable: ${error?.message ?? error}`); }
          const resolved = snap
            ? compressor.resolveProfile(cfg, { ...snap, sessionId })
            : (cfg.engine.profile !== 'auto' ? { profile: cfg.engine.profile, basis: 'config' } : { profile: comp.profile, basis: 'previous' });
          const profileDef = profiles.get(resolved.profile) ?? profiles.get('writing');
          const prompt = buildSummaryPrompt({
            profileDef,
            nodes: original.nodes.map((n) => ({ seq: n.seq, role: n.role, text: n.text ?? '' })),
            contextBlocks: Array.isArray(snap?.contextBlocks) ? snap.contextBlocks : [],
            budgets: cfg.engine.summaryBudget, maxOutputTokens: cfg.engine.maxOutputTokens,
          });
          let output;
          try {
            output = await summarizerFacade.summarize({ profile: resolved.profile, prompt, config: cfg, route: snap?.route, signal: opts.signal });
          } catch (error) { throw new RanScopeError('RANSCOPE_RECOMP_FAILED', error?.message ?? String(error)); }
          const updated = {
            ...comp,
            profile: resolved.profile,
            summary: { ...output.summary },
            ledger: output.ledger,
            importance: output.importance ?? comp.importance,
            summaryTokens: estimateTokens(summaryTextOf({ id: comp.id, summary: output.summary })),
            revision: comp.revision ?? 0,
            recompiledAt: clock.now(),
            status: 'committed',
          };
          updateCompartment(storage, sessionId, updated, clock.now());
          storage.appendSession(sessionId, { t: 'operation', at: clock.now(), op: 'recomp', compartmentId: comp.id, sourceCommandId: opts.sourceCommandId ?? null, profileBasis: resolved.basis });
          emitter.emit('compartment:created', { sessionId, compartment: updated, recomp: true });
          return plainJSON({ ok: true, compartment: { ...updated, revision: (comp.revision ?? 0) + 1 }, profile: resolved.profile, profileBasis: resolved.basis, updatedSurface: false });
          });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      /** F6：把未完成的压缩任务（compress-pending 无 pending-done）落盘到 pending.json，并刷新用量索引。 */
      async flush(sessionId) {
        try {
          return await writeLock(async () => {
          const ids = sessionId ? [String(sessionId)] : (storage.listSessionFiles?.() ?? []);
          const tasks = [];
          for (const sid of ids) {
            const pending = new Map();
            for (const line of storage.readSessionLines(sid)) {
              if (line.t !== 'operation') continue;
              if (line.op === 'compress-pending' && line.taskId) pending.set(line.taskId, { taskId: line.taskId, sessionId: sid, at: line.at, profile: line.profile, seqStart: line.seqStart, seqEnd: line.seqEnd });
              else if (line.op === 'pending-done' && line.taskId) pending.delete(line.taskId);
            }
            tasks.push(...pending.values());
          }
          const payload = { schemaVersion: 1, updatedAt: clock.now(), tasks };
          storage.writeJSON(storage.path('pending.json'), payload);
          let ledgerResult = null;
          try { ledgerResult = await ledger.refresh(); ledger.flush?.(); } catch (error) { logger.warn?.(`ranscope flush ledger failed: ${error?.message ?? error}`); }
          return plainJSON({ ok: true, flushed: tasks.length, tasks, pendingFile: 'pending.json', ledger: ledgerResult, ledgerStats: ledger.stats() });
          });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
    },
    memory: {
      search(query, opts = {}) { try { const limit = opts.limit ?? config().memory?.searchLimit ?? 10; const result = memory.search(query, { ...opts, limit }); return plainJSON({ ok: true, records: result, limit }); } catch (error) { return { ok: false, ...errorJSON(error) }; } },
      async propose(record) { try { return plainJSON({ ok: true, record: await memory.propose(record, { workspace: record?.workspace }) }); } catch (error) { return { ok: false, ...errorJSON(error) }; } },
    },
    usage: {
      summary(range = 'all', sessionId) { return plainJSON({ ok: true, ...ledger.summary(range, sessionId) }); },
      records(range = 'all', opts = {}) { return plainJSON({ ok: true, ...ledger.records({ range, ...opts }) }); },
      async balance(opts = {}) {
        try {
          return plainJSON(await balanceManager.get({
            force: opts?.refresh === true,
            provider: typeof opts?.provider === 'string' && opts.provider ? opts.provider : undefined,
          }));
        }
        catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async refreshBalance(opts = {}) {
        try {
          const balance = plainJSON(await balanceManager.get({
            force: true,
            provider: typeof opts?.provider === 'string' && opts.provider ? opts.provider : undefined,
          }));
          const problem = balanceErrorOf(balance);
          if (problem) return { ok: false, ...problem, details: { balance } };
          return { ok: true, balance };
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
    },
    sessions: {
      list(opts = {}) {
        try {
          const res = sessionsManager.list({ offset: opts?.offset ?? 0, limit: opts?.limit ?? 20, force: opts?.force === true });
          return plainJSON({ ok: true, schemaVersion: 1, ...res });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async delete(sessionIdOrIds, opts = {}) {
        return writeLock(async () => {
          try {
            const res = await sessionsManager.delete(Array.isArray(sessionIdOrIds) ? sessionIdOrIds : [sessionIdOrIds], { confirm: opts?.confirm === true });
            if (res?.ok) {
              const anySuccess = Array.isArray(res.results) && res.results.some((r) => r.ok);
              if (anySuccess) emitter.emit('session:deleted', { results: res.results.map((r) => ({ sessionId: r.sessionId, ok: r.ok })) });
            }
            return plainJSON(res);
          } catch (error) { return { ok: false, ...errorJSON(error) }; }
        });
      },
      residues() {
        try { return plainJSON(sessionsManager.residues()); }
        catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async cleanResidues(opts = {}) {
        return writeLock(async () => {
          try {
            const res = sessionsManager.cleanResidues(opts ?? {});
            if (res?.ok) emitter.emit('sessions:residues-cleaned', { freedBytes: res.freedBytes ?? 0, logFile: res.logFile ?? '' });
            return plainJSON(res);
          } catch (error) { return { ok: false, ...errorJSON(error) }; }
        });
      },
    },
    settings: {
      get() { const cfg = config(); return plainJSON({ ok: true, schemaVersion: SETTINGS_SCHEMA_VERSION, config: cfg, model: settingsModelNow(cfg) }); },
      update(patch) {
        const res = api.config.update(patch);
        if (!res.ok) return res;
        return plainJSON({ ok: true, schemaVersion: SETTINGS_SCHEMA_VERSION, config: res.config, model: settingsModelNow(res.config) });
      },
      reset(confirm) {
        const res = api.config.reset(confirm);
        if (!res.ok) return res;
        return plainJSON({ ok: true, schemaVersion: SETTINGS_SCHEMA_VERSION, config: res.config, model: settingsModelNow(res.config) });
      },
      vectorStatus() { return plainJSON({ ok: true, ...embeddingsStatus() }); },
      async vectorTest() { try { return plainJSON({ ok: true, result: await vectorInvoke('test') }); } catch (error) { return { ok: false, ...errorJSON(error) }; } },
      async vectorRebuild() { try { return plainJSON({ ok: true, result: await vectorInvoke('rebuild') }); } catch (error) { return { ok: false, ...errorJSON(error) }; } },
      backups() {
        try {
          if (!storage.vault) throw new RanScopeError('RANSCOPE_STORAGE', '设置保险库不可用');
          return plainJSON({ ok: true, ...storage.vault.inventoryBackups() });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
      async backupNow() {
        return writeLock(async () => {
          try {
            if (!storage.vault) throw new RanScopeError('RANSCOPE_STORAGE', '设置保险库不可用');
            return plainJSON({ ok: true, ...storage.vault.backupNow() });
          } catch (error) { return { ok: false, ...errorJSON(error) }; }
        });
      },
      async cleanBackups(opts = {}) {
        return writeLock(async () => {
          try {
            if (!storage.vault) throw new RanScopeError('RANSCOPE_STORAGE', '设置保险库不可用');
            return plainJSON({
              ok: true,
              ...storage.vault.cleanBackups({
                keep: Number.isInteger(opts?.keep) ? opts.keep : undefined,
                apply: opts?.apply === true,
                confirm: opts?.confirm === true,
              }),
            });
          } catch (error) { return { ok: false, ...errorJSON(error) }; }
        });
      },
      async restoreBackup(backupId, opts = {}) {
        return writeLock(async () => {
          try {
            if (!storage.vault) throw new RanScopeError('RANSCOPE_STORAGE', '设置保险库不可用');
            const res = storage.vault.restoreBackup(backupId, { confirm: opts?.confirm === true, includeSecrets: opts?.includeSecrets === true });
            emitter.emit('config:changed', { config: plainJSON(config()) });
            configureAllProviders(config().vector);
            balanceManager.invalidate();
            return plainJSON({ ok: true, ...res });
          } catch (error) { return { ok: false, ...errorJSON(error) }; }
        });
      },
    },
    config: {
      get() { return plainJSON(config()); },
      update(patch) {
        try {
          const current = config();
          const checked = validateSettingsPatch(current, patch, { summarizers: [...summarizers.keys()], embeddings: embeddingsIds() });
          if (!checked.ok) throw new RanScopeError('RANSCOPE_CONFIG_INVALID', checked.errors.join('; '), { errors: checked.errors });
          const touchedBalance = Boolean(patch && typeof patch === 'object' && patch.usage && typeof patch.usage === 'object' && patch.usage.balance !== undefined);
          saveValidatedConfig(checked.config, { secretUpdates: checked.secrets ?? [], touchedBalance });
          return plainJSON({ ok: true, config: checked.config });
        } catch (error) {
          const out = { ok: false, ...errorJSON(error) };
          if (error instanceof RanScopeError && error.details?.errors) out.errors = error.details.errors;
          return out;
        }
      },
      reset(confirm) {
        try {
          if (confirm !== true) throw new RanScopeError('RANSCOPE_CONFIRM_REQUIRED', '恢复默认设置需要 confirm:true');
          if (typeof storage.backupConfig === 'function') storage.backupConfig('config.backup.json');
          const next = defaultConfig();
          saveValidatedConfig(next, { touchedBalance: true });
          return plainJSON({ ok: true, config: next });
        } catch (error) { return { ok: false, ...errorJSON(error) }; }
      },
    },
    // 内部供 DSH 适配器使用的接缝，不在公共类型里承诺
    _internal: {
      storage, clock, emitter, profiles, memory, ledger, compressor, publisher, summarizer: defaultSummarizer, logger,
      setSurfaceProvider(provider) { surfaceProvider = provider; },
      snapshotOf, snapshotHash(snap) { return sha256(JSON.stringify(snap ?? {})); },
      resolveProfile(sessionId, snapshot) { return compressor.resolveProfile(config(), { ...snapshot, sessionId }); },
      refreshUsage: (opts) => ledger.refresh(opts),
      listSources: () => [...sources.values()],
      compartmentsOf,
      embeddingsList: () => embeddingsIds(),
      embeddingsEnabled: () => config().vector?.enabled === 'auto',
      embeddingsStatus,
      summarizersList: () => [...summarizers.values()].map((x) => x.id),
      settingsModel: settingsModelNow,
      configMeta: configMetaInfo,
      balanceManager, sessionsManager, secretStore,
      balanceSnapshot: (provider) => balanceManager.peek(provider),
      vault: storage.vault ?? null,
      secretInfo,
    },
  };
  return api;
}
