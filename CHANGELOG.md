# Changelog

## 0.2.3 — engine 2.4.2

- U1：正式收编 2026-12-21 hotfix F1–F11（zstd/projcache 会话标题、残留清理 confirm 节点、原生嵌套表单解析、空 vector provider、密钥字段隔离与清除、package.json 版本读取、exportImage/sessions.manage 开关、ctx_reduce ref 优先级、长会话 latestRecord、TH-settings 32KiB 残留分页、网页数字空值校验）。
- U2：新增设置保险库 `$DSH_HOME/storages/dsh-ran-scope/settings/` 与镜像 `$HOME/.dsh-ran-scope-backup/settings/`；config v5、secrets v2、原子写 + fsync、轮换备份、旧路径迁移、损坏文件留证与回退；新增备份盘点/立即备份/清理/恢复 API、HTTP 路由与 Go/Web UI（清理 dry-run + confirm，保留最新备份）。
- U3：用量 totals 新增「本对话缓存命中」；统一来源分类 `official|relay|unknown` 与中转站显示名（`custom-siliconflow` → 「中转站 · 硅基流动」），usage index 升 3 强制重扫；余额查询仅保留官方 `deepseek|kimi` 两个 Provider，TTL/单飞/失败保留/不支持安全降级，绝不伪造；siliconflow 与全部中转站余额查询已移除（旧配置自动回落 deepseek），历史用量来源显示映射保留。
- U4：清理无引用死代码 `turnNoteOf`、`emptyDeleteResult`、`validateUsageRecord`、`safeStringify`、`hashJSON`、`patchFromConfig`、`nativeActions`、`vectorSection`，合并 ledger/scan 重复用量解析与来源分类；保留公开 API v1 承诺。
- 修复 `TH-settings` 会话/残留列表「上一页/下一页」只显示 toast/refresh 而不推送新分页数据的问题：分页、选择、重新体检动作后补 `hub.notifyAll()` 数据 feed 刷新；适配器向核心透传 `dshHome/homeDir/sessionsRoot`。
- 健壮性修复：启动时主动触发 secrets 迁移，备份盘点/清理在旧路径 secrets 尚未迁移到保险库时保留文件避免误删；余额字段解析严格校验缺失/自洽；备份轮换对异常 keep 值兜底；镜像关闭时不写迁移镜像备份；保存/重置设置后刷新备份盘点。
- schema：config 5 / settings 5 / dashboard 4 / usage 2 / usageBalance 2 / secrets 2 / settingsVault 1。

## 0.2.2 · 蓝镜 v2.4.1（2026-12-21）

- 修复 DSH Go 延后动作结果中的 `refresh: true` 不符合协议（延后结果只允许 `insert` / `copy` / `toast` / `patch`）导致的 `/runtime/effects/1` `bad-effect` 与 violation 记录；涉及手动压缩、重算摘要、刷新余额、向量测试/重建、删除会话、清理残留。
- `ENGINE_VERSION` 2.4.0 → 2.4.1；包版本 0.2.2（npm 0.2.1 已发布版本不可复用）。
- 测试补充：所有延后 `result` 块不得出现 `refresh` 字段；余额刷新延后结果断言。

## 0.2.1 · 蓝镜 v2.4（2026-12-20）

- **U1 `TH-main` 重排**：上下文压力 → 档位行 → 状态行 → 压缩功能区（手动压缩 primary + 重算摘要同一 `actions`）→ 构成/隔间/记忆/要点 → 面板最底部单独 `actions` 仅含设置按钮。
- **U2 上下文构成百分比 + 饼图**：五项整数百分比（最大余数法合计 100，全 0 为 0）与 donut 图表数据；Go 与 Web 共用 `lib/ui/model.js`；网页端 `TH-web-donut` SVG 按数据哈希重绘。
- **U3 用量余额**：`lib/ledger/balance.js` 查询 DeepSeek 官方余额（10s 超时、单飞、TTL、失败保留）；来源中文显示；密钥 `auto`（宿主 `credentials`）/ `manual`（`secrets.json` 0600、掩码回显）/ `off`；`TH-usage` 与网页余额卡与刷新按钮。
- **U4 会话删除与残留清理**：`lib/sessions/*` 重构 `cleanup-session-residue.py` 规则（不 spawn python）；活会话删除只走宿主 `dshGoDeletion` 安全接缝；残留默认 dry-run，L1/L2/L3 分级、risky 只报告、`*.pre-cleanup` 备份、temp+rename 原子写、清单日志；入口在 `TH-settings`「会话管理」区。
- **契约**：config v4（v3→v4 备份 `config.v3.backup.json`）、settings schema 4、dashboard schema 3；新增 6 条 HTTP 路由与 9 个 `TH-action-*` 动作 ID；`ENGINE_VERSION` 2.4.0。
- **文档与代码生图**：README 更新 0.2.1 说明与 v4 配置；`scripts/render-promo.py` 重绘 banner / features / settings / sessions；`scripts/build-market-index.mjs` 生成 DSH 格式 1 市场索引。

## 0.2.0 · 蓝镜 v2.3（2026-12-16）

- 发布统一设置中心、用量区间显示修复、压缩按钮反馈与三档压缩的稳定版。

## 2.3.0 (package 0.2.0, released 2026-12-16)
- 统一设置中心：新增 `lib/settings/index.js` 单一字段目录与 `settingsModel()`；配置升到 v3，新增 memory/vector 设置。
- v2→v3 迁移：`embedding` 映射为 `vector.enabled`，补齐默认值、删除旧字段、原子备份 `config.v2.backup.json` 并写回 v3。
- 原生入口统一：TH-main 只留一个「设置」按钮打开 `panel:TH-settings`；移除内嵌设置表单/`settingsOpen` 与 TH-context 动作；manifest 用 `TH-settings` 替换 `TH-embedding`。
- 网页设置层改为从 `GET /settings` 的 model 动态渲染压缩/记忆/向量/命令/界面/维护分区，支持保存、错误列表、恢复默认确认、向量测试/重建。
- 路由改为 `GET/POST /settings`、`POST /settings/reset`、`/settings/test`、`/settings/rebuild`，移除 `/config`。
- 向量 Provider：注册不受 enabled 限制，配置传给 `configure()`，`list()/status()` 返回详情，支持可选 `status/test/rebuild`；无 Provider 返回可读 `RANSCOPE_VECTOR_UNAVAILABLE`。
- 运行时生效：记忆 autoPromote/promoteThreshold/searchLimit；严格 patch 校验拒绝未知路径/只读路径/类型与范围错误。

## 2.2.0 (package 0.2.0)
- B1 修复 `usage.session/today/week/month` 聚合对象 `.total` 取值：新增 `usageTotalNumber` / `usageStatsOf`，空数据统一显示 `0`；同步 export/PNG 形状兼容。
- B2 原生 TH 面板加入 v2 `actions`（压缩/重算/设置）与处理器，所有分支 ≤40 字 toast，慢活 pending；网页端压缩四态提示与 `TH-web-notice`；`/action` 统一结构并校验实时可写会话（`RANSCOPE_SESSION_NOT_LIVE`）。
- B3 新增 `/api/dsh-ran-scope/v2/config` GET/POST；网页 `TH-web-settings-btn` / `TH-web-settings` 表单；原生 TH 面板 v2 设置表单（enabled/profile/阈值/冷却）；配置校验、持久化、`config:changed`、缓存失效与命令热重注册。

## 2.1.0 (package 0.2.0)
- F1 cooldown 先行：自动与 force 均受冷却，manual 忽略。
- F2 `engine.protectTail` 配置覆盖三档默认尾部保护。
- F3 `tools/post-execute` 给大工具结果加 `[rc#N]` 标签并持久化 tag→callId→seq；`ctx_reduce` 支持 tag/seq/ref。
- F4 `agent/request-error` 的 `CONTEXT_WINDOW_EXCEEDED` 应急回收最旧可回收工具结果，不动保护尾部，一次重试。
- F5 隔间 pending/committed/failed 状态，失败隐藏可重试；`compaction/summary.rawOutput` 使用模型原始输出。
- F6 `ctx-recomp` 基于原文快照重算最近隔间（不重复压缩表层）；`ctx-flush` 落盘 pending 任务与账本索引。
- F7 `context.expand` 返回 `{ok, compartment, original}`，工具与 API 同一契约，重启仍可展开。
- F8 `usedTokens` 优先账本记录 → 宿主 usage → 节点估算，带 `usageSource`。
- F9 session 级档位单一解析器，压缩/status/dashboard 一致并持久化。
- F10 多 source 合并只读 `contextBlocks` 进入摘要提示词，不伪造会话节点。
- F11 summarizer 配置路由、embeddings 注册表可见、capabilities 去 provenance、移除公共 `events.emit`、禁止覆盖内置 profile、命令配置热重注册、统一错误码。
- F12 网页端会话切换、手动压缩、重算、隔间展开原文、PNG 导出、错误重试与退避轮询。
- F13 `TH-turn` 尾注显示每轮缓存命中/未命中百分比（≤16 字）。
- F14 pre-step 增量快照、dashboard/汇总缓存与失效、SSE hub 推送、ledger 写盘 debounce、扫描节流、隔间版本缓存。
- F17 日键/“今天”统一按配置时区；未知模型不计入已计价。
- F18 README/API 契约/types.d.ts/CHANGELOG 完成。
- F16 清理未引用 locale 与 placeholder 资源，发布 files 收窄到 lib/client/cordis/icon。
