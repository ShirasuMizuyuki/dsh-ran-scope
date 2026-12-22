import { create } from '../../api/v1.js';
import { join } from 'node:path';
import { FileStore } from '../../stores/file-store.js';
import { defaultRoot, defaultDshHome } from '../../stores/schema.js';
import { createClock } from '../../core/clock.js';
import { createLlm } from './llm.js';
import { snapshotOfSession, readSessionSnapshot, safeGet, applyUsageSource, resolveHostBalanceKey, createHostSessionDeleter, probeDshRunning } from './host.js';
import { createSurface } from './surface.js';
import { registerDshGoPanels, createHub } from './panels.js';
import { registerTools, createTagRegistry, registerToolTagging } from './tools.js';
import { registerCommands } from './commands.js';
import { dashboardPayload, contextPayload, usagePayload, etagOf, notModified, sseFrame, invalidateDashboard } from '../../ui/web.js';
import { renderUsagePNG } from '../../ui/export.js';
import { createEmergency, registerEmergency } from './emergency.js';
import { compressActionPayload } from './action-result.js';

/** DSH 适配器：接 pre-step、事件、工具、命令、dshGo 面板与网页 HTTP 路由。 */
export async function applyDsh(ctx, options = {}) {
  const logger = ctx.logger ?? { info() {}, warn() {}, error() {}, debug() {} };
  const dshHome = options.dshHome ?? defaultDshHome();
  const store = options.store ?? new FileStore(options.dataRoot ?? defaultRoot(dshHome), logger, { dshHome, homeDir: options.homeDir });
  store.ensure();
  const clock = createClock(options.clock);
  const llm = createLlm(ctx, logger);
  const activeSessions = new Map();
  const hostDeleter = createHostSessionDeleter(ctx, logger);
  const api = create({
    storage: store, clock, llm, logger,
    dshHome, homeDir: options.homeDir,
    sessionsRoot: options.sessionsRoot ?? join(dshHome, 'sessions'),
    resolveHostKey: (provider) => resolveHostBalanceKey(ctx, provider),
    deleteSession: (id) => hostDeleter.deleteSession(id),
    dshRunning: () => probeDshRunning().length > 0,
    isRunningSession: (id) => activeSessions.has(id) || Boolean(safeGet(ctx, 'sessions')?.get?.(id)),
  });
  const core = { api, internal: api._internal };
  core.internal.hostSessionDeleter = hostDeleter;
  // 公开 API 供同宿主插件通过 ctx.get('ranScope') / inject 使用
  try { if (typeof ctx.provide === 'function') ctx.provide('ranScope', api); } catch (error) { logger.warn?.(`ranscope provide failed: ${error?.message ?? error}`); }
  const resolveSession = async (sessionId) => activeSessions.get(sessionId) ?? safeGet(ctx, 'sessions')?.get?.(sessionId);
  core.internal.resolveSession = resolveSession;
  core.internal.isSessionLive = async (sessionId) => {
    try { const s = await resolveSession(sessionId); return Boolean(s && typeof s.append === 'function'); } catch { return false; }
  };
  const surface = createSurface({ resolveSession, logger });
  core.internal.setSurfaceProvider(surface);
  const tags = createTagRegistry(store, logger);
  const hub = createHub();
  core.api.sources.register({ id: 'dsh-session', scope: 'session', priority: 100, capabilities: ['read:session'], async read(sessionId) { return applyUsageSource(await readSessionSnapshot(ctx, sessionId), core.internal.ledger, sessionId); } });
  const emergency = createEmergency({ core, surface, activeSessions, logger, hub });
  let disposed = false;
  let scanTimer;

  // 预检：由 pre-step 计划压缩（shadow 只记日志）。不接管宿主压缩引擎。
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      if (decision?.kind !== 'enter' || disposed) return decision;
      try {
        const session = payload?.agent?.session;
        if (!session?.id) return decision;
        activeSessions.set(session.id, session);
        const config = core.api.config.get();
        if (config.engine.enabled === 'off') return decision;
        const snapshot = applyUsageSource(snapshotOfSession(session), core.internal.ledger, session.id);
        const timer = setTimeout(() => {
          if (disposed) return;
          core.internal.compressor.run(snapshot, { manual: false, surface })
            .catch((error) => logger.warn?.(`ranscope compress failed: ${error?.message ?? error}`));
        }, 0);
        if (typeof timer.unref === 'function') timer.unref();
      } catch (error) { logger.warn?.(`ranscope pre-step failed: ${error?.message ?? error}`); }
      return decision;
    });
    ctx.on('session/event', (session, event) => {
      if (disposed || !session?.id) return;
      activeSessions.set(session.id, session);
      try { core.internal.ledger.noteLive(session.id, event); } catch (error) { logger.warn?.(`ranscope ledger live failed: ${error?.message ?? error}`); }
      try {
        if (event?.type === 'tool/result') {
          const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId;
          if (callId) tags.bind(session.id, callId, event.seq);
        }
      } catch { /* tagging is best-effort */ }
      invalidateDashboard(core.internal);
      hub.notify(session.id);
      if (scanTimer === undefined) {
        scanTimer = setTimeout(() => { scanTimer = undefined; if (!disposed) core.internal.ledger.refresh().catch(() => {}); }, 5000);
        if (typeof scanTimer.unref === 'function') scanTimer.unref();
      }
    });
    registerToolTagging(ctx, core, tags, logger);
    registerEmergency(ctx, emergency, logger);
  }

  // 工具与命令：只在宿主提供对应服务时注册。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => { void registerTools(scope, core, activeSessions, surface, tags).catch((error) => logger.warn?.(`ranscope tools failed: ${error?.message ?? error}`)); });
    ctx.inject(['commands'], (scope) => { registerCommands(scope, core, ctx, activeSessions, surface, hub); });
    ctx.inject(['dshGo'], (scope) => { try { registerDshGoPanels(scope, core, hub); } catch (error) { logger.warn?.(`ranscope panels failed: ${error?.message ?? error}`); } });
  } else {
    const dshGo = safeGet(ctx, 'dshGo');
    if (dshGo) { try { registerDshGoPanels({ dshGo }, core, hub); } catch (error) { logger.warn?.(`ranscope panels failed: ${error?.message ?? error}`); } }
  }

  // 网页端 HTTP 路由（与 Go 面板共用同一 core/store/model）。
  const registerRoute = (scope) => {
    const stableBody = (payload) => JSON.stringify(payload, (key, value) => key === 'updatedAt' ? undefined : value);
    const connection = scope.connection ?? (typeof scope.get === 'function' ? scope.get('connection') : undefined);
    if (!connection?.fetch?.register) return;
    const handler = async (request) => {
      try {
        const url = new URL(request.url, 'http://localhost');
        const path = url.pathname;
        const sessionId = (url.searchParams.get('sessionId') || '').trim().slice(0, 256);
        const range = url.searchParams.get('range') || 'all';
        const now = clock.now();
        let payload; let contentType = 'application/json; charset=utf-8';
        const BASE = '/api/dsh-ran-scope/v2';
        const readJsonBody = async () => {
          try { return await request.json(); } catch { return null; }
        };
        const jsonError = (code, message, status = 400) => Response.json({ ok: false, code, message, details: null }, { status, headers: { 'cache-control': 'no-store' } });
        const sendGetJson = (value) => {
          const body = JSON.stringify(value);
          const etag = etagOf(body);
          if (notModified(request.headers?.get?.('if-none-match') ?? request.headers?.['if-none-match'], etag)) {
            return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } });
          }
          return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', etag, 'cache-control': 'no-cache' } });
        };
        if (path === `${BASE}/usage/balance`) {
          if (request.method !== 'GET') return jsonError('RANSCOPE_METHOD', 'GET required', 405);
          const res = await core.api.usage.balance({ refresh: false });
          if (res?.ok === false) return Response.json(res, { status: 400, headers: { 'cache-control': 'no-store' } });
          return sendGetJson(res);
        }
        if (path === `${BASE}/usage/balance/refresh`) {
          if (request.method !== 'POST') return jsonError('RANSCOPE_METHOD', 'POST required', 405);
          const res = await core.api.usage.refreshBalance();
          if (res?.ok) { invalidateDashboard(core.internal); hub.notifyAll?.(); }
          const status = res?.ok ? 200 : (res?.code === 'RANSCOPE_BALANCE_RATE_LIMIT' ? 429 : 400);
          return Response.json(res, { status, headers: { 'cache-control': 'no-store' } });
        }
        if (path === `${BASE}/sessions`) {
          if (request.method !== 'GET') return jsonError('RANSCOPE_METHOD', 'GET required', 405);
          const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
          const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') || 20) || 20));
          const res = core.api.sessions.list({ offset, limit });
          if (!res?.ok) return Response.json(res, { status: 400, headers: { 'cache-control': 'no-store' } });
          try { res.deleteAvailable = await hostDeleter.supported(); } catch { res.deleteAvailable = false; }
          return sendGetJson(res);
        }
        if (path === `${BASE}/sessions/delete`) {
          if (request.method !== 'POST') return jsonError('RANSCOPE_METHOD', 'POST required', 405);
          const body = await readJsonBody();
          if (!body || typeof body !== 'object') return jsonError('RANSCOPE_BAD_JSON', 'invalid JSON body');
          const ids = Array.isArray(body.sessionIds) ? body.sessionIds : (typeof body.sessionId === 'string' ? [body.sessionId] : []);
          const res = await core.api.sessions.delete(ids, { confirm: body.confirm === true });
          if (res?.ok) { invalidateDashboard(core.internal); hub.notifyAll?.(); }
          const code = res?.code;
          const status = res?.ok ? 200
            : code === 'RANSCOPE_SESSION_NOT_FOUND' ? 404
            : (code === 'RANSCOPE_SESSION_ACTIVE' || code === 'RANSCOPE_SESSION_RELATED' || code === 'RANSCOPE_SESSION_WRITER_HELD') ? 409
            : code === 'RANSCOPE_SESSION_DELETE_UNAVAILABLE' ? 503 : 400;
          return Response.json(res, { status, headers: { 'cache-control': 'no-store' } });
        }
        if (path === `${BASE}/sessions/residues`) {
          if (request.method !== 'GET') return jsonError('RANSCOPE_METHOD', 'GET required', 405);
          const res = core.api.sessions.residues();
          if (res?.ok === false) return Response.json(res, { status: 400, headers: { 'cache-control': 'no-store' } });
          return sendGetJson(res);
        }
        if (path === `${BASE}/sessions/residues/clean`) {
          if (request.method !== 'POST') return jsonError('RANSCOPE_METHOD', 'POST required', 405);
          const body = await readJsonBody();
          if (!body || typeof body !== 'object') return jsonError('RANSCOPE_BAD_JSON', 'invalid JSON body');
          const res = await core.api.sessions.cleanResidues({
            itemIds: Array.isArray(body.itemIds) ? body.itemIds : undefined,
            kinds: Array.isArray(body.kinds) ? body.kinds : undefined,
            level: typeof body.level === 'string' ? body.level : undefined,
            apply: body.apply === true, confirm: body.confirm === true, force: body.force === true,
          });
          if (res?.ok) { invalidateDashboard(core.internal); hub.notifyAll?.(); }
          const status = res?.ok ? 200 : (res?.code === 'RANSCOPE_FORCE_REQUIRED' ? 409 : 400);
          return Response.json(res, { status, headers: { 'cache-control': 'no-store' } });
        }
        if (path.endsWith('/action')) {
          if (request.method !== 'POST') return Response.json({ ok: false, code: 'RANSCOPE_METHOD', message: 'POST required', details: null }, { status: 405 });
          let body;
          try { body = await request.json(); } catch { return Response.json({ ok: false, code: 'RANSCOPE_BAD_JSON', message: 'invalid JSON body', details: null }, { status: 400 }); }
          const action = body?.action;
          const sid = String(body?.sessionId ?? '').trim().slice(0, 256);
          if (action === 'compress') {
            const config = core.api.config.get();
            let out;
            if (!sid) {
              out = { ok: false, mode: config.engine.enabled, published: false, status: 'error', code: 'RANSCOPE_BAD_SESSION', message: '请先选择会话', reason: 'no-session', plan: null, result: null };
            } else {
              const live = await resolveSession(sid);
              if (!live) out = { ok: false, mode: config.engine.enabled, published: false, status: 'error', code: 'RANSCOPE_SESSION_NOT_LIVE', message: '会话不在实时状态，请打开会话后重试', reason: 'session-not-live', plan: null, result: null };
              else if (typeof live.append !== 'function') out = { ok: false, mode: config.engine.enabled, published: false, status: 'error', code: 'RANSCOPE_SESSION_NOT_WRITABLE', message: '当前会话不可写', reason: 'session-not-writable', plan: null, result: null };
              else {
                const res = await core.api.context.compressNow(sid, { sourceCommandId: 'TH-web-compress' });
                out = compressActionPayload(res, core.api.config.get().engine.enabled);
              }
            }
            if (out.status === 'compressed') { invalidateDashboard(core.internal); hub.notify(sid); }
            const status = out.ok ? 200 : (out.code === 'RANSCOPE_NOT_FOUND' ? 404 : ((out.code === 'RANSCOPE_SESSION_NOT_LIVE' || out.code === 'RANSCOPE_SESSION_NOT_WRITABLE') ? 409 : 400));
            return Response.json(out, { status, headers: { 'cache-control': 'no-store' } });
          }
          let res;
          if (action === 'expand') res = await core.api.context.expand(String(body?.compartmentId ?? ''));
          else if (action === 'recompress') res = sid ? await core.api.context.recompress(sid, { sourceCommandId: 'TH-web-recompress' }) : { ok: false, code: 'RANSCOPE_BAD_SESSION', message: 'sessionId is required' };
          else if (action === 'flush') res = await core.api.context.flush(sid || undefined);
          else return Response.json({ ok: false, code: 'RANSCOPE_BAD_ACTION', message: 'unknown action', details: null }, { status: 400 });
          if (res?.ok || res?.published) { invalidateDashboard(core.internal); if (sid) hub.notify(sid); }
          const status = res?.ok ? 200 : (res?.code === 'RANSCOPE_NOT_FOUND' ? 404 : 400);
          return Response.json(res, { status, headers: { 'cache-control': 'no-store' } });
        }
        if (path === `${BASE}/settings/backups`) {
          if (request.method !== 'GET') return jsonError('RANSCOPE_METHOD', 'GET required', 405);
          const res = core.api.settings.backups();
          if (res?.ok === false) return Response.json(res, { status: 400, headers: { 'cache-control': 'no-store' } });
          return sendGetJson(res);
        }
        if (path === `${BASE}/settings/backups/create`) {
          if (request.method !== 'POST') return jsonError('RANSCOPE_METHOD', 'POST required', 405);
          const res = await core.api.settings.backupNow();
          if (res?.ok) { invalidateDashboard(core.internal); hub.notifyAll?.(); }
          return Response.json(res, { status: res?.ok ? 200 : 400, headers: { 'cache-control': 'no-store' } });
        }
        if (path === `${BASE}/settings/backups/clean`) {
          if (request.method !== 'POST') return jsonError('RANSCOPE_METHOD', 'POST required', 405);
          const body = await readJsonBody();
          if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError('RANSCOPE_BAD_JSON', 'invalid JSON body');
          const res = await core.api.settings.cleanBackups({
            keep: Number.isInteger(body.keep) ? body.keep : undefined,
            apply: body.apply === true, confirm: body.confirm === true,
          });
          if (res?.ok && res.applied === true) { invalidateDashboard(core.internal); hub.notifyAll?.(); }
          return Response.json(res, { status: res?.ok ? 200 : (res?.code === 'RANSCOPE_CONFIRM_REQUIRED' ? 409 : 400), headers: { 'cache-control': 'no-store' } });
        }
        if (path === `${BASE}/settings/backups/restore`) {
          if (request.method !== 'POST') return jsonError('RANSCOPE_METHOD', 'POST required', 405);
          const body = await readJsonBody();
          if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError('RANSCOPE_BAD_JSON', 'invalid JSON body');
          const res = await core.api.settings.restoreBackup(String(body.backupId ?? ''), {
            confirm: body.confirm === true, includeSecrets: body.includeSecrets === true,
          });
          if (res?.ok) { invalidateDashboard(core.internal); hub.notifyAll?.(); }
          return Response.json(res, { status: res?.ok ? 200 : (res?.code === 'RANSCOPE_CONFIRM_REQUIRED' ? 409 : 400), headers: { 'cache-control': 'no-store' } });
        }
        if (path.endsWith('/settings/reset')) {
          if (request.method !== 'POST') return Response.json({ ok: false, code: 'RANSCOPE_METHOD', message: 'POST required', details: null }, { status: 405 });
          let body = {};
          try { body = await request.json(); } catch { return Response.json({ ok: false, code: 'RANSCOPE_BAD_JSON', message: 'invalid JSON body', details: null }, { status: 400 }); }
          const res = core.api.settings.reset(body?.confirm === true);
          if (!res?.ok) return Response.json(res, { status: 400, headers: { 'cache-control': 'no-store' } });
          invalidateDashboard(core.internal);
          hub.notifyAll?.();
          return Response.json(res, { status: 200, headers: { 'cache-control': 'no-store' } });
        }
        if (path.endsWith('/settings/test') || path.endsWith('/settings/rebuild')) {
          if (request.method !== 'POST') return Response.json({ ok: false, code: 'RANSCOPE_METHOD', message: 'POST required', details: null }, { status: 405 });
          const res = path.endsWith('/rebuild') ? await core.api.settings.vectorRebuild() : await core.api.settings.vectorTest();
          return Response.json(res, { status: res?.ok ? 200 : 400, headers: { 'cache-control': 'no-store' } });
        }
        if (path.endsWith('/settings')) {
          if (request.method === 'GET') {
            const payload = core.api.settings.get();
            const body = JSON.stringify(payload);
            const etag = etagOf(body);
            if (notModified(request.headers?.get?.('if-none-match') ?? request.headers?.['if-none-match'], etag)) {
              return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } });
            }
            return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', etag, 'cache-control': 'no-cache' } });
          }
          if (request.method === 'POST') {
            let body;
            try { body = await request.json(); } catch { return Response.json({ ok: false, code: 'RANSCOPE_BAD_JSON', message: 'invalid JSON body', details: null }, { status: 400 }); }
            const patch = body && typeof body === 'object' && !Array.isArray(body) && body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : body;
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
              return Response.json({ ok: false, code: 'RANSCOPE_CONFIG_INVALID', message: 'settings patch must be an object', errors: ['settings patch must be an object'], details: null }, { status: 400 });
            }
            const res = core.api.settings.update(patch);
            if (!res?.ok) return Response.json(res, { status: 400, headers: { 'cache-control': 'no-store' } });
            invalidateDashboard(core.internal);
            hub.notifyAll?.();
            return Response.json(res, { status: 200, headers: { 'cache-control': 'no-store' } });
          }
          return Response.json({ ok: false, code: 'RANSCOPE_METHOD', message: 'GET or POST required', details: null }, { status: 405 });
        }
        if (path.endsWith('/dashboard')) payload = await dashboardPayload(core, { sessionId, range, now });
        else if (path.endsWith('/context')) payload = await contextPayload(core, { sessionId, range, now });
        else if (path.endsWith('/usage') || path.endsWith('/export')) {
          if (path.endsWith('/export') || url.searchParams.get('image') === '1') {
            if (core.api.config.get().ui?.exportImage === false) return jsonError('RANSCOPE_EXPORT_DISABLED', '导出 PNG 已在设置中关闭', 403);
            const summary = core.api.usage.summary(range);
            const png = renderUsagePNG(summary);
            const pngEtag = etagOf(Buffer.from(png).toString('base64'));
            if (notModified(request.headers?.get?.('if-none-match') ?? request.headers?.['if-none-match'], pngEtag)) return new Response(null, { status: 304, headers: { etag: pngEtag, 'cache-control': 'no-cache' } });
            return new Response(png, { status: 200, headers: { 'content-type': 'image/png', etag: pngEtag, 'cache-control': 'no-cache' } });
          }
          payload = usagePayload(core, { range, sessionId, now });
        } else if (path.endsWith('/events')) {
          const headers = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' };
          const stream = new ReadableStream({
            start(controller) {
              let closed = false; let lastEtag = ''; let off = null;
              const enc = new TextEncoder();
              const send = async () => {
                if (closed) return;
                try {
                  const data = await dashboardPayload(core, { sessionId, range, now: clock.now() });
                  const etag = etagOf(stableBody(data));
                  if (etag !== lastEtag) { lastEtag = etag; controller.enqueue(enc.encode(sseFrame('dashboard', data))); }
                } catch { /* SSE 失败由客户端回退轮询 */ }
              };
              const stop = () => {
                if (closed) return; closed = true;
                if (typeof off === 'function') off();
                clearInterval(hb); try { controller.close(); } catch { /* ignore */ }
              };
              const hb = setInterval(() => { if (!closed) { try { controller.enqueue(enc.encode(': ping\n\n')); } catch { stop(); } } }, 15000);
              if (hb.unref) hb.unref();
              void send();
              // 只在 hub 有变化通知时重算，不再每 2 秒全量重算
              off = hub.subscribe(sessionId, () => { void send(); });
              request.signal?.addEventListener?.('abort', stop, { once: true });
              setTimeout(stop, 600000).unref?.();
            },
          });
          return new Response(stream, { status: 200, headers });
        } else return Response.json({ ok: false, code: 'RANSCOPE_NOT_FOUND', message: 'unknown route', details: null }, { status: 404 });
        const body = JSON.stringify(payload);
        const etag = etagOf(stableBody(payload));
        if (notModified(request.headers?.get?.('if-none-match') ?? request.headers?.['if-none-match'], etag)) {
          return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } });
        }
        return new Response(body, { status: 200, headers: { 'content-type': contentType, etag, 'cache-control': 'no-cache' } });
      } catch (error) {
        return Response.json({ ok: false, code: 'RANSCOPE_INTERNAL', message: error?.message ?? String(error), details: null }, { status: 500 });
      }
    };
    const routes = ['dashboard', 'context', 'usage', 'events', 'export', 'action', 'settings', 'settings/reset', 'settings/test', 'settings/rebuild', 'settings/backups', 'settings/backups/create', 'settings/backups/clean', 'settings/backups/restore', 'sessions', 'sessions/delete', 'sessions/residues', 'sessions/residues/clean', 'usage/balance', 'usage/balance/refresh'];
    const disposers = [];
    for (const name of routes) {
      try {
        const dispose = connection.fetch.register({
          path: `/api/dsh-ran-scope/v2/${name}`,
          methods: ['action', 'settings/reset', 'settings/test', 'settings/rebuild', 'settings/backups/create', 'settings/backups/clean', 'settings/backups/restore', 'sessions/delete', 'sessions/residues/clean', 'usage/balance/refresh'].includes(name) ? ['POST'] : (name === 'settings' ? ['GET', 'POST'] : ['GET']),
          requestBody: 'buffered',
          fetch: handler,
        });
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) { logger.warn?.(`ranscope route ${name} register failed: ${error?.message ?? error}`); }
    }
    return () => { for (const d of disposers) { try { Promise.resolve(d()).catch(() => {}); } catch { /* ignore */ } } };
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (scope) => {
      const d = registerRoute(scope);
      if (typeof d === 'function' && typeof scope.effect === 'function') scope.effect(() => d, 'dsh-ran-scope: v2 routes');
    });
  } else {
    registerRoute(ctx);
  }

  ctx.effect?.(() => () => {
    disposed = true;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    core.internal.balanceManager?.dispose?.();
    core.internal.ledger.dispose();
  });
  const warm = setTimeout(() => { if (!disposed) core.internal.ledger.refresh().catch(() => {}); }, 5000);
  if (typeof warm.unref === 'function') warm.unref();
  return core;
}
