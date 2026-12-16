import { mainView, usageView, contextView, settingsView } from '../../ui/native.js';
import { stripTextOf, turnNoteText, buildModel } from '../../ui/model.js';
import { sha256 } from '../../core/json.js';
import { patchFromFlatValues } from '../../settings/index.js';
import { dashboardPayload, invalidateDashboard } from '../../ui/web.js';
import { compressActionPayload, compressToast, clipToast } from './action-result.js';

/** DSH Go 面板：四个面板 TH-main/TH-usage/TH-context/TH-settings；仅 TH-main 有设置入口按钮。 */
export function registerDshGoPanels(scope, core, hub) {
  const dshGo = scope.dshGo ?? scope.get?.('dshGo');
  if (!dshGo) return;
  const logger = core.internal.logger;

  async function computeModel(sessionId) {
    try {
      const model = await dashboardPayload({ api: core.api, internal: core.internal }, { sessionId: sessionId || '' });
      hub.cache.set(sessionId, { model, version: hub.version(sessionId), at: Date.now() });
      return model;
    } catch (error) {
      logger?.warn?.(`ranscope model failed: ${error?.message ?? error}`);
      return buildModel({ sessionId: sessionId || null, now: Date.now(), config: core.api.config.get() });
    }
  }
  function cachedModel(sessionId) {
    const entry = hub.cache.get(sessionId);
    if (entry && entry.version === hub.version(sessionId)) return entry.model;
    return null;
  }
  function feed(scope, emit, builder) {
    const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : '';
    let stopped = false;
    let lastHash = '';
    let timer;
    const push = async () => {
      if (stopped) return;
      try {
        let model = cachedModel(sessionId);
        if (!model) model = await computeModel(sessionId);
        if (stopped) return;
        const payload = builder(model, sessionId);
        const hash = sha256(JSON.stringify(payload));
        if (hash === lastHash) return;
        lastHash = hash;
        emit(payload);
      } catch (error) { logger?.warn?.(`ranscope feed push failed: ${error?.message ?? error}`); }
    };
    const schedule = () => {
      if (stopped || timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; void push(); }, 250);
      if (typeof timer.unref === 'function') timer.unref();
    };
    const off = hub.subscribe(sessionId, schedule);
    void push();
    return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); off(); };
  }

  /** TH-settings 数据：settings=config（供 data.settings.* 绑定）、maintenance、vectorStatus。 */
  function settingsFeed(scope, emit) {
    const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : '';
    let stopped = false; let lastHash = ''; let timer;
    const push = () => {
      if (stopped) return;
      try {
        const res = core.api.settings.get();
        if (!res?.ok) return;
        const model = res.model;
        const maintenance = {};
        const section = model.sections?.find((s) => s.id === 'maintenance');
        for (const f of section?.fields ?? []) maintenance[f.path.slice('maintenance.'.length)] = f.value;
        const payload = { settings: res.config, vectorStatus: model.status?.vector ?? { text: '未配置 Provider（向量检索不可用）' }, maintenance };
        const hash = sha256(JSON.stringify(payload));
        if (hash === lastHash) return;
        lastHash = hash;
        emit(payload);
      } catch (error) { logger?.warn?.(`ranscope settings feed failed: ${error?.message ?? error}`); }
    };
    const schedule = () => {
      if (stopped || timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; push(); }, 250);
      if (typeof timer.unref === 'function') timer.unref();
    };
    const off = hub.subscribe(sessionId, schedule);
    push();
    return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); off(); };
  }

  function modelPanel(emitView, dataBuilder) {
    return { view: () => emitView(), data: (scope, emit) => feed(scope, emit, dataBuilder) };
  }

  function compressAction(scope) {
    const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : '';
    if (!sessionId) return { toast: clipToast('请先打开会话') };
    return {
      pending: { label: '正在压缩', timeoutMs: 30000 },
      result: async (signal) => {
        try {
          if (signal?.aborted) return { toast: clipToast('已取消压缩') };
          if (typeof core.internal.isSessionLive === 'function' && !(await core.internal.isSessionLive(sessionId))) {
            return { toast: clipToast('会话不在实时状态，请稍后重试') };
          }
          const res = await core.api.context.compressNow(sessionId, { sourceCommandId: 'TH-native-compress', signal });
          const out = compressActionPayload(res, core.api.config.get().engine.enabled);
          invalidateDashboard(core.internal);
          hub.notify?.(sessionId);
          return { toast: compressToast(out), refresh: true };
        } catch (error) { return { toast: clipToast(`压缩失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function recompressAction(scope) {
    const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : '';
    if (!sessionId) return { toast: clipToast('请先打开会话') };
    return {
      pending: { label: '正在重算', timeoutMs: 30000 },
      result: async (signal) => {
        try {
          if (signal?.aborted) return { toast: clipToast('已取消重算') };
          const res = await core.api.context.recompress(sessionId, { sourceCommandId: 'TH-native-recompress', signal });
          invalidateDashboard(core.internal);
          if (!res?.ok) return { toast: clipToast(`重算失败：${res?.message ?? res?.code ?? '未知错误'}`) };
          hub.notify?.(sessionId);
          return { toast: clipToast('已重算最近隔间'), refresh: true };
        } catch (error) { return { toast: clipToast(`重算失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function saveSettings(scope, event) {
    try {
      const patch = patchFromFlatValues(event?.value);
      if (!patch || Object.keys(patch).length === 0) return { toast: clipToast('没有可保存的设置') };
      const res = core.api.settings.update(patch);
      if (!res?.ok) return { toast: clipToast(`保存失败：${res?.errors?.[0] ?? res?.message ?? res?.code ?? '配置无效'}`) };
      invalidateDashboard(core.internal);
      hub.notifyAll?.();
      return { toast: clipToast('设置已保存'), refresh: true };
    } catch (error) { return { toast: clipToast(`保存失败：${error?.message ?? error}`) }; }
  }

  function resetSettings(scope, event) {
    const confirmed = event?.value?.confirmed === true || event?.value?.confirm === true || event?.confirmed === true;
    if (!confirmed) return { toast: clipToast('已取消重置') };
    try {
      const res = core.api.settings.reset(true);
      if (!res?.ok) return { toast: clipToast(`重置失败：${res?.message ?? res?.code ?? '未知错误'}`) };
      invalidateDashboard(core.internal);
      hub.notifyAll?.();
      return { toast: clipToast('已恢复默认设置'), refresh: true };
    } catch (error) { return { toast: clipToast(`重置失败：${error?.message ?? error}`) }; }
  }

  function vectorAction(method) {
    return {
      pending: { label: method === 'rebuild' ? '正在重建' : '正在测试', timeoutMs: 30000 },
      result: async () => {
        try {
          const res = method === 'rebuild' ? await core.api.settings.vectorRebuild() : await core.api.settings.vectorTest();
          if (!res?.ok) return { toast: clipToast(res?.message ?? '未配置可用的向量 Provider') };
          return { toast: clipToast(method === 'rebuild' ? '索引重建完成' : '向量测试通过'), refresh: true };
        } catch (error) { return { toast: clipToast(`向量操作失败：${error?.message ?? error}`) }; }
      },
    };
  }

  const mainActions = {
    'TH-action-compress': (scope) => compressAction(scope),
    'TH-action-recompress': (scope) => recompressAction(scope),
    'TH-action-settings': () => ({ open: 'panel:TH-settings' }),
  };
  const settingsActions = {
    'TH-action-settings-save': (scope, event) => saveSettings(scope, event),
    'TH-action-settings-reset': (scope, event) => resetSettings(scope, event),
    'TH-action-vector-test': () => vectorAction('test'),
    'TH-action-vector-rebuild': () => vectorAction('rebuild'),
  };

  dshGo.panel('TH-main', { ...modelPanel(mainView, (model) => model), actions: mainActions });
  dshGo.panel('TH-usage', modelPanel(usageView, (model) => model));
  dshGo.panel('TH-context', modelPanel(contextView, (model) => model));
  dshGo.panel('TH-settings', {
    view: () => settingsView(core.api.settings.get().model),
    data: (scope, emit) => settingsFeed(scope, emit),
    actions: settingsActions,
  });
  dshGo.strip('TH-strip', (scope, emit) => feed(scope, emit, (model) => ({ text: stripTextOf(model) })));
  dshGo.turnNote('TH-turn', (scope, emit) => {
    const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : '';
    let stopped = false; let lastHash = '';
    const push = () => {
      if (stopped) return;
      try {
        const records = core.internal.ledger.records({ range: 'all', sessionId, limit: 200 }).records;
        const turns = new Map();
        for (const r of [...records].sort((a, b) => a.time - b.time)) {
          const key = String(r.turn ?? '');
          if (!key) continue;
          const acc = turns.get(key) ?? { total: 0, input: 0, cached: 0, cacheWrite: 0 };
          acc.input += Number(r.input) || 0; acc.cached += Number(r.cached) || 0; acc.cacheWrite += Number(r.cacheWrite) || 0;
          acc.total += (Number(r.input) || 0) + (Number(r.cached) || 0) + (Number(r.cacheWrite) || 0) + (Number(r.output) || 0);
          turns.set(key, acc);
        }
        const out = {};
        for (const [turn, acc] of turns) out[turn] = { text: turnNoteText(acc), tone: 'muted' };
        const hash = sha256(JSON.stringify(out));
        if (hash === lastHash) return;
        lastHash = hash;
        emit(out);
      } catch (error) { logger?.warn?.(`ranscope turn note failed: ${error?.message ?? error}`); }
    };
    const schedule = () => { const t = setTimeout(push, 250); if (t.unref) t.unref(); };
    const off = hub.subscribe(sessionId, schedule);
    push();
    return () => { stopped = true; off(); };
  });
}

/** 订阅中心：单 session 单 debounce 定时器，无订阅者自动停止。 */
export function createHub() {
  const subscribers = new Map();
  const versions = new Map();
  const dirty = new Set();
  let timer;
  const cache = new Map();
  const hub = {
    cache,
    version(sessionId) { return versions.get(sessionId || '*') ?? 0; },
    subscribe(sessionId, fn) {
      const key = sessionId || '*';
      const set = subscribers.get(key) ?? new Set();
      set.add(fn);
      subscribers.set(key, set);
      return () => { set.delete(fn); if (set.size === 0) { subscribers.delete(key); if (subscribers.size === 0 && timer !== undefined) { clearTimeout(timer); timer = undefined; } } };
    },
    scheduleFlush() {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const keys = [...dirty]; dirty.clear();
        for (const k of keys) {
          const subs = [...(subscribers.get(k) ?? []), ...(k === '*' ? [] : subscribers.get('*') ?? [])];
          for (const fn of subs) { try { fn(); } catch { /* ignore */ } }
        }
        if (subscribers.size === 0) { clearTimeout(timer); timer = undefined; }
      }, 250);
      if (typeof timer.unref === 'function') timer.unref();
    },
    notify(sessionId) {
      const key = sessionId || '*';
      versions.set(key, (versions.get(key) ?? 0) + 1);
      cache.delete(key);
      dirty.add(key);
      this.scheduleFlush();
    },
    notifyAll() {
      const keys = new Set([...subscribers.keys(), ...versions.keys()]);
      if (keys.size === 0) keys.add('*');
      for (const key of keys) {
        versions.set(key, (versions.get(key) ?? 0) + 1);
        cache.delete(key);
        dirty.add(key);
      }
      this.scheduleFlush();
    },
  };
  return hub;
}
