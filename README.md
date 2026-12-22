# 蓝镜 Ran Scope 2.4.2

![蓝镜 Ran Scope](docs/assets/banner.png)

给 DSH 与 DSH Go 的对话装一面镜子：**看得见上下文，压得准，找得回**。

蓝镜是面向 DeepSeek Harness（DSH）与 DSH Go 的上下文与用量看板插件：实时展示上下文压力、构成百分比与饼图、缓存命中与每轮 Token / 费用；按写作、编辑、编程三档自动整理旧对话；提供可逆的工具结果回收、项目记忆与向量检索接口；查询 DeepSeek 与 Kimi 官方余额、安全删除会话与清理残留；并用一个统一设置中心管理全部参数。

**v0.2.3 · engine 2.4.2** · DSH Go + DSH Web · MIT

## 功能亮点

- **上下文透视**：上下文压力、系统/工具/对话/摘要/记忆五项构成及整数百分比、donut 饼图、缓存命中、每轮 Token 与费用；状态条（`TH-strip`）和回合尾注（`TH-turn`）随时可见。
- **三档压缩**：`writing` / `editing` / `coding` 各自一套摘要台账与保护窗口；旧对话变成分级摘要，可按需展开原文；手动压缩与重算摘要同处一个功能区，位于档位行与状态行下方。
- **可逆回收**：`ctx_reduce` 回收大工具结果，`ctx_expand` 按隔间找回原文，`ctx_memory` 检索 / 写入记忆。
- **记忆与检索**：会话 / 项目记忆自动沉淀；向量检索提供 Provider 接口，默认关闭，可在设置中配置 Provider、TopK、阈值等。
- **用量余额**：仅查询 DeepSeek 与 Kimi（Moonshot）官方余额（失败保留上次值、不支持安全降级、绝不伪造）；中转站余额查询已移除；来源仍显示为中文（官方账号 / 未知来源 / 中转站 · 名称），`custom-siliconflow` 等历史用量来源显示映射保留。
- **设置保险库**：配置与密钥持久保存在 `$DSH_HOME/storages/dsh-ran-scope/settings/`，并镜像到 `$HOME/.dsh-ran-scope-backup/settings/`；清理 `$DSH_HOME/cache` 不丢设置；支持轮换备份、损坏回退、旧路径迁移和旧备份盘点/确认清理/恢复。
- **会话管理**：在 `TH-settings`「会话管理」区选择并删除活会话（只走宿主 `dshGoDeletion` 安全接缝，不可用时不降级手删）；已删除会话残留默认 dry-run，高风险项只报告；改写 JSON 前备份为 `*.pre-cleanup`，temp + rename 原子写并写清单日志。
- **统一设置中心**：面板最底部的「设置」按钮打开总体设置（`TH-settings` / 网页 `TH-web-settings`），覆盖压缩、记忆、向量、命令、界面、用量与余额、会话管理与维护。
- **双端同屏**：DSH Go 原生面板与 DSH 网页看板共用同一份数据模型；支持用量 PNG 导出与会话切换。
- **稳妥可控**：`shadow` 模式只计划不写会话；配置 v3/v4→v5 自动备份迁移；摘要失败不影响会话继续。

![功能亮点](docs/assets/features.png)

![统一设置中心](docs/assets/settings.png)

![用量余额与会话管理](docs/assets/sessions.png)

## 安装

DSH Go：设置 › 插件 › 插件市场 › 搜索「蓝镜」；或命令行：

```sh
dsh plugin --profile web add dsh-ran-scope
```

DSH Web 自定义插件市场（格式 1 索引）：在「插件 › 发现」中添加下面的索引地址，再安装 `dsh-ran-scope@0.2.3`：

```text
https://raw.githubusercontent.com/ShirasuMizuyuki/dsh-ran-scope/main/market/index.json
```

安装后按提示重启引擎。面板：`TH-main`（蓝镜）、`TH-usage`（蓝镜用量）、`TH-context`（蓝镜上下文）、`TH-settings`（蓝镜设置）；状态条 `TH-strip`；回合尾注 `TH-turn`；网页侧栏入口 `TH-web-nav`。

> 费用按可配置价目估算，实际扣费以账单为准；向量检索需已注册的 Provider，未配置时会明确提示不可用。

## 模块（开发参考）

- `lib/core` token 估算、ID、JSON/哈希、时钟、事件、校验、错误
- `lib/stores` 配置 v5、设置保险库 `settings-vault.js`（持久目录 + 镜像 + 轮换备份）、密钥存储 `secret-store.js`（secrets v2，0600）与运行缓存文件存储（`$DSH_HOME/cache/dsh-ran-scope/v2/`）
- `lib/settings` **唯一设置字段目录**：`settingsModel()`、严格 patch 校验、表单转换
- `lib/profiles` writing / editing / coding 三档
- `lib/engine` 触发策略、选段、提示词、摘要、发布、恢复、压缩编排
- `lib/ledger` 会话日志（jsonl/zstd）增量扫描、聚合、价目、用量账本、统一来源分类 `classify.js`、多 Provider 余额 `balance.js`
- `lib/memory` 会话/项目记忆与检索
- `lib/ui` Go/网页/导出共用数据模型与原生视图（构成百分比/donut、余额、会话管理）
- `lib/sessions` 活会话列表、墓碑校验、删除编排（只调宿主接缝）、残留体检/清理
- `lib/api` 公共 API（`dsh-ran-scope/api`，apiVersion 1 / engineVersion 2.4.2）
- `lib/adapters/dsh` DSH 适配器（pre-step、post-execute 打标、request-error 应急、工具、命令、4 面板、HTTP 路由）
- `client.js` 网页看板（`TH-web-*`，动态渲染设置中心）
- `scripts/import-legacy.mjs` 仅离线手动执行，不随运行时加载，不在发布 files 中
- `scripts/test-v2.mjs`、`scripts/bench-v2.mjs`、`scripts/render-promo.py`（纯代码宣传图）、`scripts/build-market-index.mjs`（格式 1 市场索引）
- `tests/*.test.mjs` 0.2.3 隔离回归测试（`node --test tests/*.test.mjs`，不随 npm 包发布）

## 统一设置中心（v2.4）

- **唯一入口**：DSH Go 只在 `TH-main` 动作条保留一个「设置」按钮（`TH-action-settings`），点击返回 `{open:'panel:TH-settings'}`；`TH-context` 无动作/无设置控件；`TH-main` 不再内嵌设置表单/`settingsOpen`。DSH Go 四个面板为 `TH-main` / `TH-usage` / `TH-context` / `TH-settings`（移除 `TH-embedding`），状态条 `TH-strip` 指向 `TH-context`，回合尾注 `TH-turn`。
- **网页唯一入口**：页头 `TH-web-settings-btn` 打开 `TH-web-settings` 统一设置层，字段完全由 `/api/dsh-ran-scope/v2/settings` 返回的 model 动态渲染（不在客户端硬编码重复字段）。
- **双端同源**：`lib/settings/index.js` 定义唯一字段目录（path/label/description/type/options/min/max/step/default/advanced/secret/readOnly）；原生 `settingsView(model)` 与网页都消费 `settingsModel(config)`；保存校验共用同一字段定义 + `validateConfig()`。
- **栏目**：
  1. 压缩设置：enabled、profile、executeThreshold、forceThreshold、cooldownSec、protectTail.writing/editing/coding、maxInputTokens、maxOutputTokens、deadlineMs、summaryBudget.p1..p4、summarizer
  2. 记忆设置：autoPromote、promoteThreshold、searchLimit
  3. 向量检索：enabled、provider、model、dimensions、topK、minScore、batchSize、apiKeyEnv、Provider 状态、测试/重建索引
  4. 命令与界面：commands.canonical.status/wrapup/flush/recomp、ui.exportImage
  5. 用量与余额：enabled、keySource（auto/manual/off）、provider（deepseek/kimi）、relayName、refreshSec、当前 Provider 的手动 API Key（secret，只写不回显，保存空值清除）、密钥掩码状态、刷新余额
  6. 会话管理：manage、allowTombstonePurge、allowWorkspaceFix、活会话选择/分页/删除确认、残留 dry-run 扫描/选择/清理确认
  7. 备份与存储：storage.backupKeep（1..20）、storage.mirrorBackup（boolean）
  8. 维护：版本、API 版本、引擎版本、配置 schema、运行缓存目录、设置保险库、镜像状态、备份数量/体积、旧路径遗留、备份提示、上次保存时间、恢复默认（需确认并先备份）
- 保存：`POST /settings` 严格 patch（未知路径/只读路径/类型或范围错误整体拒绝，返回 400 `RANSCOPE_CONFIG_INVALID` + `errors`），成功持久化、触发 `config:changed`、清 dashboard 缓存、通知面板并重注册命令（若命令名变化）。
- 恢复默认：`POST /settings/reset {confirm:true}`，先把当前配置写入保险库备份，再写入 v5 默认并触发同样的刷新链路。
- 向量 Provider：`api.embeddings.register(provider)` 不受 `vector.enabled` 限制；注册和每次保存时调用可选 `configure(vectorConfig)`；`list()/status()` 返回 Provider 详情与启用状态；`test()`/`rebuild()` 调用 Provider 可选接口。`provider` 未注册或为空时，设置页与接口返回可读提示（`RANSCOPE_VECTOR_UNAVAILABLE`），不假装可用。核心不实现真实向量库。

## 0.2.2 修复（engine 2.4.1）

- 修复 DSH Go 延后动作结果带 `refresh: true` 造成的 `/runtime/effects/1` `bad-effect` 与 violation 记录：手动压缩、重算摘要、刷新余额、向量测试/重建、删除会话、清理残留的 `result` 现在只返回 `toast`（延后结果只允许 `insert` / `copy` / `toast` / `patch`）。
- 面板数据仍通过 `hub.notifyAll()` 驱动的 data feed 刷新，不受影响。
- `ENGINE_VERSION` 2.4.0 → 2.4.1；包版本 0.2.2；config v4 / settings 4 / dashboard 3 不变。

## 0.2.1 更新（U1–U4）

- **U1 `TH-main` 重排**：上下文压力 → 档位行 → 状态行 → 压缩功能区（`TH-action-compress` 主按钮 + `TH-action-recompress` 重算摘要）→ 构成/隔间/记忆/档位要点 → 最底部单独 `actions` 仅含设置按钮（`TH-action-settings`）。
- **U2 构成百分比与 donut**：`main.breakdown.items` 每项含整数 `percent`（分母为五项合计，最大余数法保证合计 100，全 0 时为 0），`rows` 为「token · 百分比」，`chart` 为 donut 数据；`TH-main` / `TH-context` 与网页（`TH-web-donut`）共用同一模型。
- **U3 用量余额**：`lib/ledger/balance.js` 用 Node 内置 `fetch` 查询 `https://api.deepseek.com/user/balance`，10s 超时、单飞、TTL（`usage.balance.refreshSec`，最小 60s）、失败保留上次结果。密钥来源 `auto`（经 DSH `credentials` 公开服务）/ `manual`（`secrets.json` 0600，仅回显 `sk-…abcd` 掩码）/ `off`。来源列统一中文「官方账号 / 中转账号 / 未知来源」。`TH-usage` 与网页均有余额卡与「刷新余额」。
- **U4 会话删除与残留清理**：`lib/sessions/*` 以 `cleanup-session-residue.py` 行为规则重构（不 spawn python）。活会话删除只走宿主 `sessionPersistence.dshGoDeletion` 安全接缝（版本标记、hooks、错误映射与 DSH Go 桥一致），不可用返回 `RANSCOPE_SESSION_DELETE_UNAVAILABLE`；残留清理默认 dry-run，L1 可清（空残留目录、token 缓存过期键、projcache 孤儿、可选蓝镜缓存），L2 墓碑槽 / L3 workspace 孤儿需显式授权 + force，risky 只报告；改写 JSON 前 `*.pre-cleanup` 备份、temp+rename 原子写、写清单日志。UI 位于 `TH-settings`「会话管理」区与网页设置层，不新增面板。
- **版本与契约**：package 0.2.1 / `ENGINE_VERSION` 2.4.0 / config v4（v3→v4 备份 `config.v3.backup.json` 迁移）/ settings schema 4 / dashboard schema 3；新增 schema `usageBalance:1`、`secrets:1`、`sessionSummary:1`、`residuePlan:1`、`deleteResult:1`、`cleanResult:1`。
- **新增 HTTP 路由**：`GET /api/dsh-ran-scope/v2/usage/balance`、`POST .../usage/balance/refresh`、`GET .../sessions?offset=&limit=`、`POST .../sessions/delete`、`GET .../sessions/residues`、`POST .../sessions/residues/clean`。
- **新增动作 ID**：`TH-action-balance-refresh`、`TH-action-session-delete`、`TH-action-session-select`、`TH-action-session-scan`、`TH-action-session-page-prev`、`TH-action-session-page-next`、`TH-action-session-residue-select`、`TH-action-session-residue-scan`、`TH-action-session-residue-clean`。

## 配置 schema v5 与设置保险库

配置与密钥不再只放缓存目录（缓存可能被 DSH 清理）：

```text
$DSH_HOME/storages/dsh-ran-scope/settings/   (0700)
  config.json                                (0600，config v5)
  secrets.json                               (0600，secrets v2 {schemaVersion:2, keys:{deepseek,kimi}})
  manifest.json                              (schemaVersion 1, revision, configHash, secretsHash, lastSavedAt)
  backups/config-<YYYYMMDD-HHmmss>-<rev>.json
  backups/secrets-<YYYYMMDD-HHmmss>-<rev>.json
$HOME/.dsh-ran-scope-backup/settings/        (0700，外部镜像，storage.mirrorBackup=false 时停用)
$DSH_HOME/cache/dsh-ran-scope/v2/            (运行缓存：usage/memory/sessions/originals/pricing/balance)
```

```json
{
  "version": 5,
  "usage": {
    "balance": {
      "enabled": true, "keySource": "auto", "provider": "deepseek",
      "relayName": "", "refreshSec": 300
    }
  },
  "storage": { "backupKeep": 5, "mirrorBackup": true }
}
```

- 读到 `version:3/4`：保留既有 `engine/memory/vector/commands/ui/usage/sessions`，补默认 `storage` 与 `usage.balance.relayName`，原文件备份为 `config.v4.backup.json`（写入保险库备份目录）后原子写回 v5。
- 启动顺序：保险库 manifest+hash 校验 → 最近合法备份 → 外部镜像 → 旧缓存路径（`config.json`、`config.backup.json`、`config.v4.backup.json`、`config.v3.backup.json`，按合法版本迁移）→ 默认配置（带警告，不静默覆盖）。损坏文件重命名留证 `config.corrupt-<时间戳>.json`。
- 写入：校验 → 同目录 temp（0600）→ fsync → rename → 旧版本写入 `backups/` → 更新 manifest → 镜像；任一步失败保留旧文件与旧 manifest。`storage.backupKeep` 1..20 控制每类轮换数量；镜像失败只警告不影响主保存。
- `usage.balance.provider` 枚举仅 `deepseek | kimi`（官方余额）；旧配置中的 `siliconflow`、`302ai`、`ohmygpt`、`codaapi`、`aihubmix`、`openrouter` 等已删除值自动回落 `deepseek` 并保留其它设置；`relayName` ≤64 字符，留空用默认显示名；`usage.balance.apiKey` 仍是 write-only secret，永不进 `config.json`。
- 备份 API：`api.settings.backups()`、`backupNow()`、`cleanBackups({keep,apply,confirm})`、`restoreBackup(backupId,{confirm,includeSecrets})`。清理默认 dry-run；执行必须 `apply:true && confirm:true`；永不删 `config.json/secrets.json/manifest.json` 与最近 `max(1,keep)` 份备份；只删白名单目录内普通文件，符号链接跳过并列入 risky；日志 `$DSH_HOME/cache/dsh-ran-scope-backup-cleanup-<timestamp>.log`（JSON，无密钥明文）。
- 校验约束：沿用 v4 全部约束，新增 `usage.balance.provider` 枚举、`relayName` 长度、`storage.backupKeep` 1..20 与 `storage.mirrorBackup` boolean；`apiKey` 仍不允许写入 `config.json`。patch 出现未定义路径或类型错误整体不保存。
- 运行时生效：`memory.autoPromote/promoteThreshold` 控制发布器自动记忆提升；`memory.searchLimit` 控制 `api.memory.search` 与 `ctx_memory` 默认返回条数；`engine.enabled` 实时切换 shadow/on；`protectTail` 影响选段；`vector.*` 传给 Provider。

## 公共 API（语义化版本，v1 冻结）

```js
import { create } from 'dsh-ran-scope/api'
const api = create({ storage, clock, llm, sessionsRoot, logger })
api.capabilities()
api.profiles.register(def) / list()
api.sources.register({ id, scope, read(sessionId), priority?, timeoutMs?, capabilities? })
api.summarizers.register({ id, run(req) }) / list()
api.embeddings.register(provider) / list() / status() / test() / rebuild()
api.settings.get() / update(patch) / reset(true) / vectorStatus() / vectorTest() / vectorRebuild()
api.events.on('compartment:created'|'compartment:expanded'|'memory:promoted'|'compression:failed'|'usage:recorded'|'emergency:reclaimed'|'config:changed', fn)
api.context.status(sessionId) / compartments(sessionId) / expand(compartmentId) / original(compartmentId)
api.context.reduce({ sessionId, seq, tag? })
api.context.compressNow(sessionId, opts) / recompress(sessionId, opts) / flush(sessionId?)
api.memory.search(query, opts) / propose(record)
api.usage.summary(range, sessionId?) / records(range, opts)
api.usage.balance(opts?) / refreshBalance()
api.sessions.list({ offset, limit }) / delete(ids, opts) / residues() / cleanResidues(opts)
api.config.get() / update(patch) / reset(confirm)
```

- 返回值纯 JSON；统一错误 `{ ok:false, code:'RANSCOPE_*', message, details, errors? }`。
- 常见错误码：`RANSCOPE_NOT_FOUND`、`RANSCOPE_ORIGINAL_MISSING`、`RANSCOPE_TAG_NOT_FOUND`、`RANSCOPE_TAG_UNBOUND`、`RANSCOPE_BAD_REF`、`RANSCOPE_BAD_SESSION`、`RANSCOPE_NO_SOURCE`、`RANSCOPE_NO_SNAPSHOT`、`RANSCOPE_SOURCE_TIMEOUT`、`RANSCOPE_SUMMARIZER_NOT_FOUND`、`RANSCOPE_CONFIG_INVALID`、`RANSCOPE_PROFILE_PROTECTED`、`RANSCOPE_BAD_JSON`、`RANSCOPE_BAD_ACTION`、`RANSCOPE_SESSION_NOT_LIVE`、`RANSCOPE_SESSION_NOT_WRITABLE`、`RANSCOPE_CONFIRM_REQUIRED`、`RANSCOPE_VECTOR_UNAVAILABLE`、`RANSCOPE_VECTOR_UNSUPPORTED`、`RANSCOPE_VECTOR_TIMEOUT`、`RANSCOPE_BALANCE_FAILED`、`RANSCOPE_BALANCE_NO_KEY`、`RANSCOPE_BALANCE_RATE_LIMIT`、`RANSCOPE_BALANCE_UNSUPPORTED`、`RANSCOPE_SESSION_NOT_FOUND`、`RANSCOPE_SESSION_ACTIVE`、`RANSCOPE_SESSION_RELATED`、`RANSCOPE_SESSION_WRITER_HELD`、`RANSCOPE_SESSION_DELETE_FAILED`、`RANSCOPE_SESSION_DELETE_UNAVAILABLE`、`RANSCOPE_RESIDUE_UNSAFE`、`RANSCOPE_FORCE_REQUIRED`、`RANSCOPE_INTERNAL`。
- 事件 payload：`compartment:created {sessionId,compartment,recomp?}`；`compartment:expanded {sessionId,compartmentId}`；`memory:promoted {sessionId,compartmentId,records}`；`compression:failed {sessionId,stage,code,message}`；`usage:recorded UsageRecord`；`usage:refreshed`；`balance:updated`；`session:deleted`；`sessions:residues-cleaned {freedBytes,logFile}`；`emergency:reclaimed {sessionId,seqs,turn,step}`；`config:changed {config}`。
- source 合并契约：提供表层快照的源作为主体，其它源返回只读 `contextBlocks`（`{id?,kind?,title?,text}` 或 `work/chapter/hints/canonical`）合并进 `snapshot.contextBlocks` 与摘要提示词，不伪造会话节点。
- EmbeddingProvider 可选接口：`run(input)` 必填；可选 `configure(vectorConfig)`、`status()`、`test(vectorConfig)`、`rebuild(vectorConfig)`；配置始终通过 `configure` 传入（即使 `vector.enabled=off`），是否使用由 `vector.enabled` 决定。

## HTTP API（DSH Web 与 Go 共用同一份 core/store/model）

- `GET /api/dsh-ran-scope/v2/dashboard?sessionId=` 总览
- `GET /api/dsh-ran-scope/v2/context?sessionId=` 上下文/隔间
- `GET /api/dsh-ran-scope/v2/usage?range=all|today|7d|30d&sessionId=`
- `GET /api/dsh-ran-scope/v2/events?sessionId=` SSE（hub 脏通知；失败回退 2s→退避轮询）
- `GET /api/dsh-ran-scope/v2/export?range=all` PNG 用量卡片
- `GET /api/dsh-ran-scope/v2/settings` → `{ok:true,schemaVersion:5,config,model}`（ETag/304）
- `POST /api/dsh-ran-scope/v2/settings` body 为严格 patch（或 `{patch:{...}}`）→ `{ok:true,schemaVersion:5,config,model}`；非法 400 `RANSCOPE_CONFIG_INVALID` + `errors`
- `POST /api/dsh-ran-scope/v2/settings/reset` body `{confirm:true}` → 备份后恢复默认
- `GET /api/dsh-ran-scope/v2/settings/backups` 备份盘点（只读，ETag/304）
- `POST /api/dsh-ran-scope/v2/settings/backups/create` 立即备份；`POST .../backups/clean` 清理（`apply:true, confirm:true`）；`POST .../backups/restore` 恢复（`backupId, confirm:true, includeSecrets?`）
- `POST /api/dsh-ran-scope/v2/settings/test` / `POST /api/dsh-ran-scope/v2/settings/rebuild` → 调用已选 Provider 的可选接口；无 Provider 返回 400 `RANSCOPE_VECTOR_UNAVAILABLE`
- `POST /api/dsh-ran-scope/v2/action` body `{action:'expand|compress|recompress|flush',sessionId?,compartmentId?}`；compress 返回 `{ok,mode,published,status:'compressed'|'shadow'|'skipped'|'error',reason,message,plan,result}`，非实时会话 409 `RANSCOPE_SESSION_NOT_LIVE`
- `GET /api/dsh-ran-scope/v2/usage/balance` / `POST /api/dsh-ran-scope/v2/usage/balance/refresh` 余额查询与强制刷新（`api.usage.balance({provider?})` 可按 Provider 查询）
- `GET /api/dsh-ran-scope/v2/sessions?offset=&limit=` 活会话分页；`POST /api/dsh-ran-scope/v2/sessions/delete` 删除（确认门槛 + 安全接缝）
- `GET /api/dsh-ran-scope/v2/sessions/residues` 残留体检（dry-run）；`POST /api/dsh-ran-scope/v2/sessions/residues/clean` 清理（确认 + 授权）
- 旧 `/api/dsh-ran-scope/v2/config` 路由已移除，无兼容别名。

```sh
TOKEN=$(grep -o 'token=[A-Za-z0-9_-]*' /tmp/rs-dsh.log | head -1 | cut -d= -f2)
curl -i -c /tmp/rs.cookie "http://127.0.0.1:3999/?token=$TOKEN"
curl -s -b /tmp/rs.cookie "http://127.0.0.1:3999/api/dsh-ran-scope/v2/settings"
curl -s -b /tmp/rs.cookie -H 'content-type: application/json' -d '{"engine":{"enabled":"on"},"memory":{"searchLimit":8}}' "http://127.0.0.1:3999/api/dsh-ran-scope/v2/settings"
curl -s -b /tmp/rs.cookie -H 'content-type: application/json' -d '{"confirm":true}' "http://127.0.0.1:3999/api/dsh-ran-scope/v2/settings/reset"
curl -s -b /tmp/rs.cookie -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:3999/api/dsh-ran-scope/v2/settings/rebuild"
```

## 用量与压缩（v2.2 保持）

- 用量五区间（累计/本会话/今日/近7天/近30天）由 `lib/ui/model.js` 的 `usageTotalNumber` 统一取值，兼容数字与聚合对象；空数据展示 `0`。
- 本对话缓存命中：`cacheHitRate = cached / (input + cached + cacheWrite) * 100`，保留 1 位小数；prompt 为 0 显示 `—`；只统计当前 `sessionId`，与全库缓存命中率分开。
- 来源统一由 `lib/ledger/classify.js` 分类：`official` 官方账号 / `relay` 中转站（含 `custom-siliconflow` → 「中转站 · 硅基流动」）/ `unknown` 未知来源；聚合新增 `byStation`。
- usage index 升 3，升级后强制重扫一次旧缓存以纠正来源分类。
- 触发、冷却、选段保护、摘要校验、发布 pending/committed/failed、模型原始输出 rawOutput、工具打标 `[rc#N]`、应急回收、ctx-reduce/expand/memory、记忆提升、`TH-turn` 命中/未命中尾注等行为保持。
- 账本按 mtime+size 增量扫描、400ms debounce 写入、时区统一 `Asia/Shanghai`（可配）；PNG 导出纯 Node 内置实现。

## 验证命令

```sh
find lib -name "*.js" -exec node --check {} \;
node --check client.js
node --test tests/*.test.mjs
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --lang zh --budget panel
```

测试覆盖：0.2.3 的 F1–F11、设置保险库迁移/损坏恢复/原子写失败/备份清理/恢复、本对话缓存命中、统一分类与中转站显示、usage index 3 重扫、多 Provider 余额（ok/no-key/error/unsupported/TTL/单飞/失败保留/隔离）、死代码引用与依赖边界。

## 宿主依赖与降级

- 核心/engine/profiles/ledger/memory/stores/settings/api/ui/sessions 只 import Node 内置与包内相对模块。
- 唯一宿主包动态 import 是 `lib/adapters/dsh/tools.js` 的 `@deepseek-ai/dsh-tools`（`defineTool`）；加载失败自动使用内置 JSON Schema fallback。要求 DSH 0.3.x 提供 `ctx.tools`、`ctx.commands`、`ctx.llm`、`ctx.connection.fetch`、`ctx.credentials`（余额 auto 密钥按 Provider 查询公开凭据 id，缺失时状态 `no-key`）与 `sessionPersistence.dshGoDeletion`（会话安全删除，缺失时显示不可用）；`dshGo` 不存在时只跳过 Go 面板。中转站余额只走公开凭据/公开 Provider 基址或手动 secrets，绝不读取宿主配置文件/进程环境。
- 会话删除失败、余额失败、残留清理失败都不会破坏会话或半截写文件；只记日志并返回中文错误码。

## 回滚

- 0.2.3 更新前备份：`/root/backup/dsh-ran-scope-0.2.2-20261221-221358/`（`plugin/` 完整插件目录、`cache-v2/` 旧缓存数据、`baseline.sha256`）。
- 回滚插件：把 `plugin/` 内容覆盖回 `/root/.dsh/profiles/web/node_modules/dsh-ran-scope/` 后重启引擎（或重装 npm 0.2.2）。
- 回滚配置/密钥：0.2.2 只读 `$DSH_HOME/cache/dsh-ran-scope/v2/config.json`（v4）与 `secrets.json`（v1）。可用 0.2.3 迁移时生成的保险库备份 `backups/config.v4.backup.json`、`backups/secrets.v1.backup.json` 覆盖回旧缓存路径；或直接保留旧缓存文件（迁移不会删除旧路径文件）。保险库文件可保留，旧版会忽略。
- 配置恢复默认可用设置中心或 `POST /settings/reset {confirm:true}`（自动先生成保险库备份）。
- 设置保险库位于 `$DSH_HOME/storages/dsh-ran-scope/settings/`，镜像位于 `$HOME/.dsh-ran-scope-backup/settings/`；运行缓存 `balance.json` 仍在 `$DSH_HOME/cache/dsh-ran-scope/v2/`。

## CHANGELOG

见 [CHANGELOG.md](CHANGELOG.md)。

## 市场收录

- **DSH Go 市场**：[`ccch1mneyyy/dsh-go-market`](https://github.com/ccch1mneyyy/dsh-go-market) 的 `plugins/dsh-ran-scope.json`，锁定 npm 精确版本。
- **DSH Web 自定义插件市场**：本仓库 [`market/index.json`](market/index.json)（格式 1 索引），安装地址见上文「安装」。
- **dsh.so**：[dsh-ran-scope](https://www.dsh.so/plugins/dsh-ran-scope/)（社区登记，提交后按站内审核状态为准）。
## 0.2.3 更新（engine 2.4.2）

- **U1 历史修复正式收编（F1–F11）**：会话标题优先宿主 projcache、回退 `.jsonl.zstd` 全量扫描并带 mtime+size 缓存；残留清理使用原生 `confirm` 节点；原生表单支持嵌套/扁平/包装/JSON 字符串；空向量 Provider 可保存；密钥字段独立表单，不再被其它设置保存误清；维护版本读取 `package.json`；`ui.exportImage` / `sessions.manage` 开关接入；`ctx_reduce` 的 `ref` sessionId 优先级修正；长会话使用 `latestRecord`；`TH-settings` 残留分页与 32KiB 预算；移除未使用的 `vectorSection`。
- **U2 设置保险库**：`$DSH_HOME/storages/dsh-ran-scope/settings/{config.json,secrets.json,manifest.json,backups/}`（0700/0600）+ `$HOME/.dsh-ran-scope-backup/settings/` 镜像；temp+fsync+rename 原子写；保存前备份旧版本并轮换 `storage.backupKeep` 份；启动按「保险库 → 最近备份 → 镜像 → 旧 cache 路径 → 默认」恢复；损坏文件留证 `config.corrupt-*.json`；失败不覆盖旧文件。新增 `settings.backups/backupNow/cleanBackups/restoreBackup` API、4 条 HTTP 路由与 Go/Web UI；清理默认 dry-run，必须 `apply+confirm`，永不删活跃文件与最新保留备份，符号链接跳过，写清单日志且不含密钥明文。
- **U3 用量增强**：`usage.totals` 新增「本对话缓存命中」（公式 `cached/(input+cached+cacheWrite)*100`，一位小数，空为 `—`）；新增 `lib/ledger/classify.js` 统一 `official|relay|unknown` 分类与 `providerDisplayName/sourceLabel`，`custom-siliconflow` 显示「中转站 · 硅基流动」，聚合新增 `byStation`；usage index 升 3 强制重扫旧缓存；余额仅保留官方 `deepseek|kimi` 查询（`balance.json` v2 分 Provider 条目、TTL/单飞/失败保留/不支持降级），中转站余额查询已移除，密钥只走公开凭据服务或手动 `secrets.json` v2。
- **U4 死代码清理**：删除 `turnNoteOf`、`emptyDeleteResult`、`validateUsageRecord`、`safeStringify`、`hashJSON`、`patchFromConfig`、`nativeActions`、`vectorSection`，合并 ledger/scan 的重复用量解析与来源分类；保留公开 API v1 承诺。
- **版本与 schema**：package 0.2.3 / engine 2.4.2 / config 5 / settings 5 / dashboard 4 / usage 2 / usageBalance 2 / secrets 2 / settingsVault 1。
