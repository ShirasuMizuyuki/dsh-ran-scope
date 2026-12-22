import { mainView, usageView, contextView, settingsView } from '../../ui/native.js';
import { stripTextOf, turnNoteText, buildModel, buildSessionManageModel, buildResidueModel, formatBytes } from '../../ui/model.js';
import { sha256 } from '../../core/json.js';
import { patchFromFlatValues } from '../../settings/index.js';
import { dashboardPayload, invalidateDashboard } from '../../ui/web.js';
import { compressActionPayload, compressToast, clipToast } from './action-result.js';

const extractSelection = (event) => {
  const v = event?.value;
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string');
  if (typeof v === 'string') return [v];
  if (v && typeof v === 'object') {
    for (const key of ['value', 'selected', 'values', 'selection']) {
      const inner = v[key];
      if (Array.isArray(inner)) return inner.filter((x) => typeof x === 'string');
      if (typeof inner === 'string') return [inner];
    }
  }
  return [];
};
const isConfirmed = (event) => event?.value?.confirmed === true || event?.value?.confirm === true || event?.confirmed === true;

/** DSH Go 面板：四个面板 TH-main/TH-usage/TH-context/TH-settings；会话管理在 TH-settings 内。 */
export function registerDshGoPanels(scope, core, hub) {
  const dshGo = scope.dshGo ?? scope.get?.('dshGo');
  if (!dshGo) return;
  const logger = core.internal.logger;
  const manageState = {
    page: 0, limit: 20,
    selectedSessions: new Set(),
    residueSelected: new Set(),
    residueTouched: false,
    residuePage: 0,
    residueLimit: 20,
    lastDeleteResult: [],
    lastResidueResult: null,
    sessionMessage: '',
  };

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

  /** TH-settings 数据：settings=config（含全部可编辑项，不含密钥明文）、vectorStatus、maintenance、sessions、residues。 */
  function settingsFeed(scope, emit) {
    const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : '';
    let stopped = false; let lastHash = ''; let timer;
    const push = async () => {
      if (stopped) return;
      try {
        const res = core.api.settings.get();
        if (!res?.ok) return;
        let deleteAvailable = true;
        try {
          if (typeof core.internal.hostSessionDeleter?.supported === 'function') deleteAvailable = await core.internal.hostSessionDeleter.supported();
        } catch { deleteAvailable = false; }
        if (stopped) return;
        const model = res.model;
        const cfg = res.config;
        const maintenance = {};
        const section = model.sections?.find((s) => s.id === 'maintenance');
        for (const f of section?.fields ?? []) maintenance[f.path.slice('maintenance.'.length)] = f.value;
        let sessionsModel;
        let residuesModel;
        const manager = core.internal.sessionsManager;
        if (cfg.sessions?.manage === false) {
          sessionsModel = buildSessionManageModel({ sessions: [], total: 0, unavailable: false, message: '会话管理已关闭，可在设置中开启' });
          residuesModel = buildResidueModel({ plan: null, selected: [] });
        } else {
          let list = manager.list({ offset: manageState.page * manageState.limit, limit: manageState.limit });
          const totalPages = Math.max(1, Math.ceil((list.total || 0) / manageState.limit));
          if (manageState.page >= totalPages) {
            manageState.page = totalPages - 1;
            list = manager.list({ offset: manageState.page * manageState.limit, limit: manageState.limit });
          }
          const plan = manager.residues();
          const allResidues = plan.items.filter((i) => i && i.safe !== false);
          const residuePages = Math.max(1, Math.ceil(allResidues.length / manageState.residueLimit));
          if (manageState.residuePage >= residuePages) manageState.residuePage = residuePages - 1;
          if (manageState.residuePage < 0) manageState.residuePage = 0;
          const pageStart = manageState.residuePage * manageState.residueLimit;
          const pagePlan = { ...plan, items: allResidues.slice(pageStart, pageStart + manageState.residueLimit) };
          const selectable = new Set(pagePlan.items.map((i) => i.id));
          if (!manageState.residueTouched) {
            manageState.residueSelected = new Set(pagePlan.items.filter((i) => i.level === 'L1' && i.kind !== 'ranscope-cache' && i.safe !== false).map((i) => i.id));
          } else {
            manageState.residueSelected = new Set([...manageState.residueSelected].filter((id) => selectable.has(id)));
          }
          sessionsModel = buildSessionManageModel({
            sessions: list.sessions, total: list.total, offset: list.offset, limit: list.limit,
            selected: [...manageState.selectedSessions], results: manageState.lastDeleteResult,
            unavailable: deleteAvailable === false, message: manageState.sessionMessage,
          });
          residuesModel = buildResidueModel({
            plan: pagePlan, selected: [...manageState.residueSelected], result: manageState.lastResidueResult,
            page: manageState.residuePage, limit: manageState.residueLimit, total: allResidues.length,
          });
        }
        const payload = {
          settings: cfg, vectorStatus: model.status?.vector ?? { text: '未配置 Provider（向量检索不可用）' },
          maintenance, sessions: sessionsModel, residues: residuesModel,
          backups: backupSummaryModel(core),
        };
        const hash = sha256(JSON.stringify(payload));
        if (hash === lastHash) return;
        lastHash = hash;
        emit(payload);
      } catch (error) { logger?.warn?.(`ranscope settings feed failed: ${error?.message ?? error}`); }
    };
    const schedule = () => {
      if (stopped || timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; void push(); }, 250);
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
          return { toast: compressToast(out) };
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
          return { toast: clipToast('已重算最近隔间') };
        } catch (error) { return { toast: clipToast(`重算失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function balanceRefreshAction() {
    return {
      pending: { label: '正在查询余额', timeoutMs: 15000 },
      result: async () => {
        try {
          const res = await core.api.usage.refreshBalance();
          invalidateDashboard(core.internal);
          hub.notifyAll?.();
          if (!res?.ok) return { toast: clipToast(res?.message ?? '余额查询失败') };
          return { toast: clipToast(res?.balance?.status === 'ok' ? '余额已更新' : '余额未更新') };
        } catch (error) { return { toast: clipToast(`余额查询失败：${error?.message ?? error}`) }; }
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
    if (!isConfirmed(event)) return { toast: clipToast('已取消重置') };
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
          return { toast: clipToast(method === 'rebuild' ? '索引重建完成' : '向量测试通过') };
        } catch (error) { return { toast: clipToast(`向量操作失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function backupSummaryModel(core) {
    try {
      const inv = core.api.settings.backups();
      if (!inv || inv.ok === false) return { summaryText: '备份盘点不可用', rows: [] };
      const totals = inv.totals ?? {};
      return {
        summaryText: `保留最近 ${inv.keep} 份 · 可清理 ${totals.deletableCount ?? 0} 项（${formatBytes(totals.deletableBytes ?? 0)}）`,
        rows: [
          ['轮换备份', `${totals.backupCount ?? 0} 份`],
          ['占用空间', formatBytes(totals.backupBytes ?? 0)],
          ['旧路径遗留', String(totals.legacyCount ?? 0)],
          ['可清理项', `${totals.deletableCount ?? 0} 项 · ${formatBytes(totals.deletableBytes ?? 0)}`],
          ['需人工核对', `${(inv.risky ?? []).length} 项`],
        ],
      };
    } catch (error) {
      core.internal.logger?.warn?.(`ranscope backup summary failed: ${error?.message ?? error}`);
      return { summaryText: '备份盘点失败', rows: [] };
    }
  }

  function backupNowAction() {
    return {
      pending: { label: '正在备份设置', timeoutMs: 15000 },
      result: async () => {
        try {
          const res = await core.api.settings.backupNow();
          if (!res?.ok) return { toast: clipToast(res?.message ?? '备份失败') };
          invalidateDashboard(core.internal);
          hub.notifyAll?.();
          return { toast: clipToast(res.createdCount > 0 ? `已生成 ${res.createdCount} 份备份` : '没有可备份的文件') };
        } catch (error) { return { toast: clipToast(`备份失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function backupCleanAction(scope, event) {
    if (!isConfirmed(event)) return { toast: clipToast('已取消清理旧备份') };
    return {
      pending: { label: '正在清理旧备份', timeoutMs: 15000 },
      result: async () => {
        try {
          const res = await core.api.settings.cleanBackups({ apply: true, confirm: true });
          if (!res?.ok) return { toast: clipToast(res?.message ?? '清理失败') };
          invalidateDashboard(core.internal);
          hub.notifyAll?.();
          return { toast: clipToast(`已清理 ${res.removed?.length ?? 0} 个旧备份`) };
        } catch (error) { return { toast: clipToast(`清理失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function backupRestoreAction(scope, event) {
    if (!isConfirmed(event)) return { toast: clipToast('已取消恢复备份') };
    return {
      pending: { label: '正在恢复配置', timeoutMs: 15000 },
      result: async () => {
        try {
          const inv = core.api.settings.backups();
          const candidates = (inv?.items ?? []).filter((item) => item && !item.symlink
            && /^config.*\.json$/.test(String(item.name ?? ''))
            && ['config-backup', 'migration-backup', 'legacy-backup', 'legacy-active'].includes(item.kind));
          const item = candidates.find((x) => x.scope === 'vault' && x.kind === 'config-backup')
            ?? candidates.find((x) => x.scope === 'vault') ?? candidates[0];
          if (!item) return { toast: clipToast('没有可恢复的配置备份') };
          const res = await core.api.settings.restoreBackup(item.id, { confirm: true });
          if (!res?.ok) return { toast: clipToast(res?.message ?? '恢复失败') };
          invalidateDashboard(core.internal);
          hub.notifyAll?.();
          return { toast: clipToast('已恢复最近配置备份') };
        } catch (error) { return { toast: clipToast(`恢复失败：${error?.message ?? error}`) }; }
      },
    };
  }

  function sessionAction(kind) {
    return (scope, event) => {
      if (kind === 'select') {
        manageState.selectedSessions = new Set(extractSelection(event));
        hub.notifyAll?.();
        return { refresh: true };
      }
      if (kind === 'prev' || kind === 'next') {
        manageState.page = Math.max(0, manageState.page + (kind === 'next' ? 1 : -1));
        hub.notifyAll?.();
        return { refresh: true };
      }
      if (kind === 'scan') {
        core.internal.sessionsManager.invalidate();
        hub.notifyAll?.();
        return { toast: clipToast('会话列表已刷新'), refresh: true };
      }
      if (kind === 'delete') {
        if (!isConfirmed(event)) return { toast: clipToast('已取消删除') };
        const ids = [...manageState.selectedSessions];
        if (ids.length === 0) return { toast: clipToast('请先选择要删除的会话'), refresh: true };
        return {
          pending: { label: '正在删除会话', timeoutMs: 30000 },
          result: async () => {
            try {
              const res = await core.api.sessions.delete(ids, { confirm: true });
              if (!res?.ok) return { toast: clipToast(res?.message ?? '删除失败') };
              manageState.lastDeleteResult = res.results ?? [];
              const okIds = new Set((res.results ?? []).filter((r) => r.ok).map((r) => r.sessionId));
              for (const id of okIds) manageState.selectedSessions.delete(id);
              const okCount = okIds.size;
              const failCount = (res.results ?? []).length - okCount;
              manageState.sessionMessage = okCount > 0 ? `已删除 ${okCount} 个会话${failCount > 0 ? `，${failCount} 个失败` : ''}` : '删除未成功';
              invalidateDashboard(core.internal);
              hub.notifyAll?.();
              return { toast: clipToast(okCount > 0 ? `已删除 ${okCount} 个会话` : (res.results?.[0]?.message ?? '删除失败')) };
            } catch (error) { return { toast: clipToast(`删除失败：${error?.message ?? error}`) }; }
          },
        };
      }
      return { toast: clipToast('未知会话操作') };
    };
  }

  function residueAction(kind) {
    return (scope, event) => {
      if (kind === 'select') {
        manageState.residueTouched = true;
        manageState.residueSelected = new Set(extractSelection(event));
        hub.notifyAll?.();
        return { refresh: true };
      }
      if (kind === 'scan') {
        core.internal.sessionsManager.invalidate();
        manageState.lastResidueResult = null;
        manageState.residuePage = 0;
        manageState.residueTouched = false;
        manageState.residueSelected = new Set();
        hub.notifyAll?.();
        return { toast: clipToast('已重新体检（未改动文件）'), refresh: true };
      }
      if (kind === 'prev' || kind === 'next') {
        manageState.residuePage = Math.max(0, manageState.residuePage + (kind === 'next' ? 1 : -1));
        manageState.residueTouched = false;
        manageState.residueSelected = new Set();
        hub.notifyAll?.();
        return { refresh: true };
      }
      if (kind === 'clean') {
        if (!isConfirmed(event)) return { toast: clipToast('已取消清理') };
        return {
          pending: { label: '正在清理残留', timeoutMs: 30000 },
          result: async () => {
            try {
              const plan = core.internal.sessionsManager.residues({ force: true });
              const selectable = new Set(plan.items.filter((i) => i.safe !== false).map((i) => i.id));
              const ids = [...manageState.residueSelected].filter((id) => selectable.has(id));
              if (ids.length === 0) return { toast: clipToast('没有可清理的选项') };
              const chosen = plan.items.filter((i) => ids.includes(i.id));
              const hasL2 = chosen.some((i) => i.level === 'L2');
              const hasL3 = chosen.some((i) => i.level === 'L3');
              const cfg = core.api.config.get();
              if (hasL2 && cfg.sessions?.allowTombstonePurge !== true) return { toast: clipToast('未开启墓碑清理授权，请先保存设置') };
              if (hasL3 && cfg.sessions?.allowWorkspaceFix !== true) return { toast: clipToast('未开启 workspace 修复授权，请先保存设置') };
              const force = Boolean((hasL2 || hasL3) && plan.dshRunning && (
                (hasL2 && cfg.sessions?.allowTombstonePurge === true) || (hasL3 && cfg.sessions?.allowWorkspaceFix === true)));
              const res = await core.api.sessions.cleanResidues({ itemIds: ids, apply: true, confirm: true, force });
              manageState.lastResidueResult = res;
              if (res?.ok) {
                manageState.residueSelected = new Set();
                manageState.residueTouched = false;
                manageState.residuePage = 0;
                invalidateDashboard(core.internal);
                hub.notifyAll?.();
                return { toast: clipToast(`清理完成，释放 ${formatBytes(res.freedBytes)}`) };
              }
              return { toast: clipToast(res?.message ?? res?.code ?? '清理失败') };
            } catch (error) { return { toast: clipToast(`清理失败：${error?.message ?? error}`) }; }
          },
        };
      }
      return { toast: clipToast('未知残留操作') };
    };
  }

  const mainActions = {
    'TH-action-compress': (scope) => compressAction(scope),
    'TH-action-recompress': (scope) => recompressAction(scope),
    'TH-action-settings': () => ({ open: 'panel:TH-settings' }),
  };
  const usageActions = {
    'TH-action-balance-refresh': () => balanceRefreshAction(),
    'TH-action-settings': () => ({ open: 'panel:TH-settings' }),
  };
  const settingsActions = {
    'TH-action-settings-save': (scope, event) => saveSettings(scope, event),
    'TH-action-settings-reset': (scope, event) => resetSettings(scope, event),
    'TH-action-vector-test': () => vectorAction('test'),
    'TH-action-vector-rebuild': () => vectorAction('rebuild'),
    'TH-action-session-select': sessionAction('select'),
    'TH-action-session-page-prev': sessionAction('prev'),
    'TH-action-session-page-next': sessionAction('next'),
    'TH-action-session-scan': sessionAction('scan'),
    'TH-action-session-delete': sessionAction('delete'),
    'TH-action-settings-backup-now': () => backupNowAction(),
    'TH-action-settings-backup-clean': (scope, event) => backupCleanAction(scope, event),
    'TH-action-settings-backup-restore': (scope, event) => backupRestoreAction(scope, event),
    'TH-action-session-residue-select': residueAction('select'),
    'TH-action-session-residue-scan': residueAction('scan'),
    'TH-action-session-residue-page-prev': residueAction('prev'),
    'TH-action-session-residue-page-next': residueAction('next'),
    'TH-action-session-residue-clean': residueAction('clean'),
  };

  dshGo.panel('TH-main', { ...modelPanel(mainView, (model) => ({ ok: true, sessionId: model.sessionId, updatedAt: model.updatedAt, main: model.main })), actions: mainActions });
  dshGo.panel('TH-usage', { ...modelPanel(usageView, (model) => ({ ok: true, sessionId: model.sessionId, updatedAt: model.updatedAt, usage: model.usage })), actions: usageActions });
  dshGo.panel('TH-context', modelPanel(contextView, (model) => ({ ok: true, sessionId: model.sessionId, updatedAt: model.updatedAt, context: model.context })));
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
