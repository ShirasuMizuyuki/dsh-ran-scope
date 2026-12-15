import { GO_CONTEXT_PANEL_ID, GO_EMBEDDING_PANEL_ID, GO_STRIP_ID, goContextData, goContextView, goEmbeddingActionCopy, goEmbeddingData, goEmbeddingErrorText, goEmbeddingStartAction, goEmbeddingView, goModelRows, goStripData, } from "./go-view.js";
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function disposeOf(value) {
    return typeof value === 'function' ? value : undefined;
}
/** 保留的模型列表所属的有效提供商元组。 */
function modelConfigKey(status) {
    return [
        status.provider,
        status.preset,
        status.endpoint,
        status.authHeader,
        status.model,
        status.keyEnv,
        status.keyPresent ? 'key' : 'nokey',
        String(status.dimensions),
    ].join('|');
}
function controlsOf(data) {
    return {
        remote: data.remote === true,
        startAction: typeof data.startAction === 'string' ? data.startAction : null,
        rebuild: data.rebuildEnabled === true,
        hint: data.remote === true,
    };
}
/**
 * 注册状态条和两个面板。返回用于重新挂载的单个 disposer；
 * 桥接在插件卸载时也会销毁注册。
 */
export function registerGoNative(service, deps) {
    const pollMs = Math.max(250, deps.pollMs ?? 4_000);
    const disposers = [];
    const activeFeeds = new Set();
    /**
     * 保留的模型行属于它们加载时的有效提供商元组。
     * 配置变更会使这些行及其复制操作失效；这里不会
     * 自动重载/探测，也不会写入配置。
     */
    let retainedModels = null;
    let controls = { remote: false, startAction: null, rebuild: false, hint: false };
    let controlsKey = '';
    let credentialsRefreshing = false;
    /** 在 feed 路径之外刷新缓存；下一帧会读取新值。 */
    const refreshCredentials = () => {
        if (credentialsRefreshing)
            return;
        const refresh = deps.embedding.refreshCredentials;
        // 测试中较旧/假的 lane 可能不暴露 T24 方法；缺少
        // 凭证缓存等同于凭证存储不可用。
        if (typeof refresh !== 'function')
            return;
        credentialsRefreshing = true;
        void refresh.call(deps.embedding).finally(() => { credentialsRefreshing = false; });
    };
    const feed = (produce, emit) => {
        let stopped = false;
        const push = () => {
            if (stopped)
                return;
            try {
                emit(produce());
            }
            catch (error) {
                deps.logger?.warn(`dsh-go native feed failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        };
        push();
        const timer = setInterval(push, pollMs);
        timer.unref?.();
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    };
    /**
     * 桥接会在订阅者离开时调用数据函数的返回值，
     * 但插件卸载也必须停止仍然打开的 feed。
     * 在这里跟踪它们，让 `registerGoNative` 的 disposer 是真正的清理。
     */
    const trackedFeed = (produce, emit) => {
        const cancel = feed(produce, emit);
        const stop = () => {
            if (!activeFeeds.delete(stop))
                return;
            cancel();
        };
        activeFeeds.add(stop);
        return stop;
    };
    const add = (value) => {
        const dispose = disposeOf(value);
        if (dispose !== undefined)
            disposers.push(dispose);
    };
    const localeOf = (event) => event?.locale;
    const startHandler = async (_scope, event) => {
        const copy = goEmbeddingActionCopy(localeOf(event));
        const value = isRecord(event.value) ? event.value : undefined;
        if (value?.confirmed !== true) {
            return { toast: copy.cancelled };
        }
        const current = deps.embedding.status();
        const expected = goEmbeddingStartAction(current);
        if (expected === null) {
            // 启动已不再适用（local/off、记忆已禁用、已暂停、
            // 未探测……）。让该 lane 的权威拒绝来决定，而不是
            // 编造一个 UI 错误；lane 拒绝就不会开始任何付费工作。
            const result = await deps.embedding.start();
            return { toast: result.ok ? copy.started : goEmbeddingErrorText(result.error, localeOf(event)) };
        }
        // 确认 id 内嵌了目标+缺失数量，由
        // 视图渲染。要求到达的 id 同时等于渲染的控件（旧
        // 视图）和当前目标（中间没有轮询）。
        if (controls.startAction === null || event.action !== controls.startAction || event.action !== expected) {
            return { toast: goEmbeddingErrorText('target-changed', localeOf(event)) };
        }
        const result = await deps.embedding.start();
        return {
            toast: result.ok
                ? copy.started
                : goEmbeddingErrorText(result.error, localeOf(event)),
        };
    };
    const actions = {
        models: (_scope, event) => {
            const copy = goEmbeddingActionCopy(localeOf(event));
            const key = modelConfigKey(deps.embedding.status());
            return {
                pending: { label: copy.working, timeoutMs: 60_000 },
                result: async (signal) => {
                    const result = await deps.embedding.models({ signal });
                    if (!result.ok)
                        return { toast: goEmbeddingErrorText(result.error, localeOf(event)) };
                    if (modelConfigKey(deps.embedding.status()) !== key) {
                        return { toast: copy.modelsStale };
                    }
                    retainedModels = { key, rows: [...(result.models ?? [])] };
                    return [
                        { toast: copy.modelsLoaded },
                        { patch: { models: goModelRows(retainedModels.rows, localeOf(event)) } },
                    ];
                },
            };
        },
        probe: (_scope, event) => {
            const copy = goEmbeddingActionCopy(localeOf(event));
            return {
                pending: { label: copy.working, timeoutMs: 60_000 },
                result: async (signal) => {
                    const result = await deps.embedding.probe({ signal });
                    if (!result.ok)
                        return { toast: goEmbeddingErrorText(result.error, localeOf(event)) };
                    return { toast: copy.probeOk(result.dimensions ?? 0) };
                },
            };
        },
        rebuild: (_scope, event) => {
            const value = isRecord(event.value) && typeof event.value.value === 'string'
                ? event.value.value
                : event.action;
            const copy = goEmbeddingActionCopy(localeOf(event));
            if (value === 'pause') {
                const result = deps.embedding.pause();
                return { toast: result.ok ? copy.paused : goEmbeddingErrorText(result.error, localeOf(event)) };
            }
            if (value === 'resume') {
                const result = deps.embedding.resume();
                return { toast: result.ok ? copy.resumed : goEmbeddingErrorText(result.error, localeOf(event)) };
            }
            return { toast: goEmbeddingErrorText('not-ready', localeOf(event)) };
        },
        'copy-model': (_scope, event) => {
            const copy = goEmbeddingActionCopy(localeOf(event));
            const model = isRecord(event.value) && typeof event.value.model === 'string'
                ? event.value.model
                : '';
            if (model === '')
                return { toast: goEmbeddingErrorText('model-required', localeOf(event)) };
            // 一行可能比它的提供商元组活得更久；复制它会交给用户
            // 一个过期的 ID。只有在当前元组下保留的行才可复制。
            const currentKey = modelConfigKey(deps.embedding.status());
            if (retainedModels === null || retainedModels.key !== currentKey || !retainedModels.rows.includes(model)) {
                return { toast: copy.modelsStale };
            }
            return { copy: model, toast: copy.copied };
        },
    };
    const dispatch = (scope, event) => {
        const action = event.action ?? '';
        if (action.startsWith('start:'))
            return startHandler(scope, event);
        const handler = actions[action];
        if (handler !== undefined)
            return handler(scope, event);
        return { toast: goEmbeddingErrorText('not-ready', localeOf(event)) };
    };
    add(service.strip(GO_STRIP_ID, (scope, emit, caps) => trackedFeed(() => goStripData(deps.telemetry.summary(typeof scope?.sessionId === 'string' ? scope.sessionId : undefined), caps?.locale), emit)));
    add(service.panel(GO_CONTEXT_PANEL_ID, {
        view: (scope, caps) => goContextView(scope, caps?.locale),
        data: (scope, emit, caps) => trackedFeed(() => goContextData(deps.telemetry.summary(typeof scope?.sessionId === 'string' ? scope.sessionId : undefined), caps?.locale), emit),
    }));
    add(service.on(GO_EMBEDDING_PANEL_ID, dispatch));
    add(service.panel(GO_EMBEDDING_PANEL_ID, {
        view: (_scope, caps) => {
            // 视图可能先于首次 feed/订阅者出现。读取当前状态
            // 要在这里读取，而不是依赖一个没人能收到的刷新。
            refreshCredentials();
            controls = controlsOf(goEmbeddingData(deps.embedding.status(), [], caps?.locale));
            return goEmbeddingView(caps?.locale, controls);
        },
        data: (scope, emit, caps) => trackedFeed(() => {
            refreshCredentials();
            const status = deps.embedding.status();
            const key = modelConfigKey(status);
            if (retainedModels !== null && retainedModels.key !== key)
                retainedModels = null;
            const data = goEmbeddingData(status, retainedModels?.rows ?? [], caps?.locale);
            const next = controlsOf(data);
            const nextKey = JSON.stringify(next);
            if (nextKey !== controlsKey) {
                controlsKey = nextKey;
                controls = next;
                service.refresh(GO_EMBEDDING_PANEL_ID, scope);
            }
            return data;
        }, emit),
    }));
    return () => {
        for (const stop of [...activeFeeds])
            stop();
        for (const dispose of disposers.splice(0)) {
            try {
                dispose();
            }
            catch {
                /* 桥接拆卸尽力而为 */
            }
        }
    };
}
/**
 * `['dshGo']`——不是 `['dshGo?']`，也不是顶层 inject（已发布的 v1.1.0
 * 契约）。没有桥接的宿主永远不会调用该回调。
 */
export function attachOptionalGoNative(ctx, deps) {
    ctx.inject(['dshGo'], (scope) => {
        const service = scope?.dshGo;
        if (service === undefined)
            return;
        return registerGoNative(service, deps);
    });
}
/**
 * 父级拥有的 `loader/volatile-update` 监听器。
 *
 * 已发布的 loader 会先提交每个引用，然后在所属 fiber 上
 * 同步发出此事件。因此已提交的 local/off 提供方会
 * 立即解除，即使没有发生原生面板或 Web 状态读取。
 * 只会移除已存在的重建状态：无操作解除会把已经本地的安装
 * 的实时状态翻成 `rollback-local`。
 */
export function installVolatileDisarm(ctx, embedding, logger) {
    return ctx.on('loader/volatile-update', () => {
        if (embedding.providerKind() === 'openai-compatible')
            return;
        if (!embedding.hasRebuildState())
            return;
        const result = embedding.disarm();
        if (!result.ok)
            logger?.warn(`embedding disarm after local/off commit failed: ${result.error ?? 'unknown'}`);
    });
}
