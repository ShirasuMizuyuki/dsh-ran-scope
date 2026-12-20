# 蓝镜 Ran Scope 2.4.1

![蓝镜 Ran Scope](docs/assets/banner.png)

给 DSH 与 DSH Go 的对话装一面镜子：**看得见上下文，压得准，找得回**。

蓝镜是面向 DeepSeek Harness（DSH）与 DSH Go 的上下文与用量看板插件：实时展示上下文压力、构成百分比与饼图、缓存命中与每轮 Token / 费用；按写作、编辑、编程三档自动整理旧对话；提供可逆的工具结果回收、项目记忆与向量检索接口；查询 DeepSeek 余额、安全删除会话与清理残留；并用一个统一设置中心管理全部参数。

**v0.2.2 · engine 2.4.1** · DSH Go + DSH Web · MIT

## 功能亮点

- **上下文透视**：上下文压力、系统/工具/对话/摘要/记忆五项构成及整数百分比、donut 饼图、缓存命中、每轮 Token 与费用；状态条（`TH-strip`）和回合尾注（`TH-turn`）随时可见。
- **三档压缩**：`writing` / `editing` / `coding` 各自一套摘要台账与保护窗口；旧对话变成分级摘要，可按需展开原文；手动压缩与重算摘要同处一个功能区，位于档位行与状态行下方。
- **可逆回收**：`ctx_reduce` 回收大工具结果，`ctx_expand` 按隔间找回原文，`ctx_memory` 检索 / 写入记忆。
- **记忆与检索**：会话 / 项目记忆自动沉淀；向量检索提供 Provider 接口，默认关闭，可在设置中配置 Provider、TopK、阈值等。
- **用量余额**：查询 DeepSeek 官方账号余额；来源显示为中文（官方账号 / 中转账号 / 未知来源）；密钥可自动读取宿主凭据或手动填写，`secrets.json`（0600）只写不回显。
- **会话管理**：在 `TH-settings`「会话管理」区选择并删除活会话（只走宿主 `dshGoDeletion` 安全接缝，不可用时不降级手删）；已删除会话残留默认 dry-run，高风险项只报告；改写 JSON 前备份为 `*.pre-cleanup`，temp + rename 原子写并写清单日志。
- **统一设置中心**：面板最底部的「设置」按钮打开总体设置（`TH-settings` / 网页 `TH-web-settings`），覆盖压缩、记忆、向量、命令、界面、用量与余额、会话管理与维护。
- **双端同屏**：DSH Go 原生面板与 DSH 网页看板共用同一份数据模型；支持用量 PNG 导出与会话切换。
- **稳妥可控**：`shadow` 模式只计划不写会话；配置 v3→v4 自动备份迁移；摘要失败不影响会话继续。

![功能亮点](docs/assets/features.png)

![统一设置中心](docs/assets/settings.png)

![用量余额与会话管理](docs/assets/sessions.png)

## 安装

DSH Go：设置 › 插件 › 插件市场 › 搜索「蓝镜」；或命令行：

```sh
dsh plugin --profile web add dsh-ran-scope
```

DSH Web 自定义插件市场（格式 1 索引）：在「插件 › 发现」中添加下面的索引地址，再安装 `dsh-ran-scope@0.2.2`：

```text
https://raw.githubusercontent.com/ShirasuMizuyuki/dsh-ran-scope/main/market/index.json
```

安装后按提示重启引擎。面板：`TH-main`（蓝镜）、`TH-usage`（蓝镜用量）、`TH-context`（蓝镜上下文）、`TH-settings`（蓝镜设置）；状态条 `TH-strip`；回合尾注 `TH-turn`；网页侧栏入口 `TH-web-nav`。

> 费用按可配置价目估算，实际扣费以账单为准；向量检索需已注册的 Provider，未配置时会明确提示不可用。

## 模块（开发参考）

- `lib/core` token 估算、ID、JSON/哈希、时钟、事件、校验、错误
- `lib/stores` 配置 v4、密钥存储 `secret-store.js`（0600）与文件存储（`$DSH_HOME/cache/dsh-ran-scope/v2/`）
- `lib/settings` **唯一设置字段目录**：`settingsModel()`、严格 patch 校验、表单转换
- `lib/profiles` writing / editing / coding 三档
- `lib/engine` 触发策略、选段、提示词、摘要、发布、恢复、压缩编排
- `lib/ledger` 会话日志（jsonl/zstd）增量扫描、聚合、价目、用量账本、DeepSeek 余额 `balance.js`
- `lib/memory` 会话/项目记忆与检索
- `lib/ui` Go/网页/导出共用数据模型与原生视图（构成百分比/donut、余额、会话管理）
- `lib/sessions` 活会话列表、墓碑校验、删除编排（只调宿主接缝）、残留体检/清理
- `lib/api` 公共 API（`dsh-ran-scope/api`，apiVersion 1 / engineVersion 2.4.1）
- `lib/adapters/dsh` DSH 适配器（pre-step、post-execute 打标、request-error 应急、工具、命令、4 面板、HTTP 路由）
- `client.js` 网页看板（`TH-web-*`，动态渲染设置中心）
- `scripts/import-legacy.mjs` 仅离线手动执行，不随运行时加载，不在发布 files 中
- `scripts/test-v2.mjs`、`scripts/bench-v2.mjs`、`scripts/render-promo.py`（纯代码宣传图）、`scripts/build-market-index.mjs`（格式 1 市场索引）
- `test/verify-0.2.1.mjs` 0.2.1 七组回归验收（不随 npm 包发布）

## 统一设置中心（v2.4）

- **唯一入口**：DSH Go 只在 `TH-main` 动作条保留一个「设置」按钮（`TH-action-settings`），点击返回 `{open:'panel:TH-settings'}`；`TH-context` 无动作/无设置控件；`TH-main` 不再内嵌设置表单/`settingsOpen`。DSH Go 四个面板为 `TH-main` / `TH-usage` / `TH-context` / `TH-settings`（移除 `TH-embedding`），状态条 `TH-strip` 指向 `TH-context`，回合尾注 `TH-turn`。
- **网页唯一入口**：页头 `TH-web-settings-btn` 打开 `TH-web-settings` 统一设置层，字段完全由 `/api/dsh-ran-scope/v2/settings` 返回的 model 动态渲染（不在客户端硬编码重复字段）。
- **双端同源**：`lib/settings/index.js` 定义唯一字段目录（path/label/description/type/options/min/max/step/default/advanced/secret/readOnly）；原生 `settingsView(model)` 与网页都消费 `settingsModel(config)`；保存校验共用同一字段定义 + `validateConfig()`。
- **栏目**：
  1. 压缩设置：enabled、profile、executeThreshold、forceThreshold、cooldownSec、protectTail.writing/editing/coding、maxInputTokens、maxOutputTokens、deadlineMs、summaryBudget.p1..p4、summarizer
  2. 记忆设置：autoPromote、promoteThreshold、searchLimit
  3. 向量检索：enabled、provider、model、dimensions、topK、minScore、batchSize、apiKeyEnv、Provider 状态、测试/重建索引
  4. 命令与界面：commands.canonical.status/wrapup/flush/recomp、ui.exportImage
  5. 用量与余额：enabled、keySource（auto/manual/off）、refreshSec、手动 API Key（secret，只写不回显，保存空值清除）、密钥掩码状态、刷新余额
  6. 会话管理：manage、allowTombstonePurge、allowWorkspaceFix、活会话选择/分页/删除确认、残留 dry-run 扫描/选择/清理确认
  7. 维护：版本、API 版本、引擎版本、配置 schema、数据目录、上次保存时间、恢复默认（需确认并先备份）
- 保存：`POST /settings` 严格 patch（未知路径/只读路径/类型或范围错误整体拒绝，返回 400 `RANSCOPE_CONFIG_INVALID` + `errors`），成功持久化、触发 `config:changed`、清 dashboard 缓存、通知面板并重注册命令（若命令名变化）。
- 恢复默认：`POST /settings/reset {confirm:true}`，先把当前 `config.json` 备份为 `config.backup.json`，再写入 v4 默认并触发同样的刷新链路。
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

## 配置 schema v4 与迁移

`$DSH_HOME/cache/dsh-ran-scope/v2/config.json`

```json
{
  "version": 4,
  "engine": {
    "enabled": "shadow",
    "profile": "auto",
    "executeThreshold": 65,
    "forceThreshold": 85,
    "protectTail": {"writing": 16, "editing": 12, "coding": 8},
    "cooldownSec": 180,
    "maxInputTokens": 24000,
    "maxOutputTokens": 1024,
    "deadlineMs": 15000,
    "summaryBudget": {"p1": 500, "p2": 200, "p3": 80, "p4": 30},
    "summarizer": "default"
  },
  "memory": {"autoPromote": true, "promoteThreshold": 60, "searchLimit": 10},
  "vector": {"enabled": "off", "provider": "", "model": "", "dimensions": 0, "topK": 5, "minScore": 0.2, "batchSize": 16, "apiKeyEnv": ""},
  "commands": {"canonical": {"status": "ctx-status", "wrapup": "ctx-wrapup", "flush": "ctx-flush", "recomp": "ctx-recomp"}},
  "ui": {"exportImage": true},
  "usage": {"balance": {"enabled": true, "keySource": "auto", "provider": "deepseek", "refreshSec": 300}},
  "sessions": {"manage": true, "allowTombstonePurge": false, "allowWorkspaceFix": false}
}
```

- 读到 `version:3`：先把原文件原子备份为 `config.v3.backup.json`，保留 `engine` / `memory` / `vector` / `commands` / `ui`，补齐 `usage.balance` 与 `sessions` 默认值，立即原子写回 v4；未知旧键忽略。
- 无配置生成 v4 默认；读到其它版本会重新生成 v4 默认（原文件丢失即按默认处理，不再保留旧别名）。
- 校验约束：`0 ≤ executeThreshold ≤ forceThreshold ≤ 100`；`cooldownSec ≥ 0`；`maxInputTokens` 1..200000；`maxOutputTokens` 128..8192；`deadlineMs` 100..120000；protectTail 非负整数；summaryBudget 正整数；summarizer 必须是 `default` 或已注册 id；memory 布尔/整数范围；vector 枚举/已注册 provider/整数与 minScore 范围/apiKeyEnv 仅环境变量名（禁止明文密钥）；commands 四项合法且互不相同；ui.exportImage boolean；`usage.balance.enabled` boolean、`keySource` 为 `auto`/`manual`/`off`、`refreshSec` 60..86400，`apiKey` 不允许写入 `config.json`；`sessions.manage` / `allowTombstonePurge` / `allowWorkspaceFix` boolean。patch 出现未定义路径或类型错误整体不保存。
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
- `GET /api/dsh-ran-scope/v2/settings` → `{ok:true,schemaVersion:4,config,model}`（ETag/304）
- `POST /api/dsh-ran-scope/v2/settings` body 为严格 patch（或 `{patch:{...}}`）→ `{ok:true,schemaVersion:4,config,model}`；非法 400 `RANSCOPE_CONFIG_INVALID` + `errors`
- `POST /api/dsh-ran-scope/v2/settings/reset` body `{confirm:true}` → 备份后恢复默认
- `POST /api/dsh-ran-scope/v2/settings/test` / `POST /api/dsh-ran-scope/v2/settings/rebuild` → 调用已选 Provider 的可选接口；无 Provider 返回 400 `RANSCOPE_VECTOR_UNAVAILABLE`
- `POST /api/dsh-ran-scope/v2/action` body `{action:'expand|compress|recompress|flush',sessionId?,compartmentId?}`；compress 返回 `{ok,mode,published,status:'compressed'|'shadow'|'skipped'|'error',reason,message,plan,result}`，非实时会话 409 `RANSCOPE_SESSION_NOT_LIVE`
- `GET /api/dsh-ran-scope/v2/usage/balance` / `POST /api/dsh-ran-scope/v2/usage/balance/refresh` 余额查询与强制刷新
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
- 触发、冷却、选段保护、摘要校验、发布 pending/committed/failed、模型原始输出 rawOutput、工具打标 `[rc#N]`、应急回收、ctx-reduce/expand/memory、记忆提升、`TH-turn` 命中/未命中尾注等行为保持。
- 账本按 mtime+size 增量扫描、400ms debounce 写入、时区统一 `Asia/Shanghai`（可配）；PNG 导出纯 Node 内置实现。

## 验证命令

```sh
find lib -name "*.js" -exec node --check {} \;
node --check client.js
node test/verify-0.2.1.mjs
node scripts/test-v2.mjs
node scripts/bench-v2.mjs
node scripts/build-market-index.mjs
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --lang zh --budget panel
```

测试覆盖：0.2.1 七组回归（TH-main 顺序与同组压缩/设置、百分比合计 100 与 donut、v3→v4 备份迁移、密钥 0600/掩码/不泄漏、余额解析/单飞/TTL/失败保留、残留 dry-run/L1/risky/授权、删除错误映射与安全接缝、适配器 4 面板 + 6 新路由）以及配置迁移、严格校验、settings、memory、vector、原生视图、网页动态设置层、用量区间等旧回归。

## 宿主依赖与降级

- 核心/engine/profiles/ledger/memory/stores/settings/api/ui/sessions 只 import Node 内置与包内相对模块。
- 唯一宿主包动态 import 是 `lib/adapters/dsh/tools.js` 的 `@deepseek-ai/dsh-tools`（`defineTool`）；加载失败自动使用内置 JSON Schema fallback。要求 DSH 0.3.x 提供 `ctx.tools`、`ctx.commands`、`ctx.llm`、`ctx.connection.fetch`、`ctx.credentials`（余额 auto 密钥，缺失时状态 `no-key`）与 `sessionPersistence.dshGoDeletion`（会话安全删除，缺失时显示不可用）；`dshGo` 不存在时只跳过 Go 面板。
- 会话删除失败、余额失败、残留清理失败都不会破坏会话或半截写文件；只记日志并返回中文错误码。

## 回滚

- 0.2.1 更新前备份：`/root/backup/dsh-ran-scope-0.2.0-<时间戳>/`（完整插件目录）与 `/root/backup/ran-scope-data-v2-<时间戳>/`（数据目录）。
- 回滚步骤：恢复 0.2.0 插件目录，并用 `config.v3.backup.json` 覆盖 `config.json`（0.2.0 不读 v4 配置），然后重启引擎；也可重装 npm 0.2.0。
- 配置恢复默认可用设置中心或 `POST /settings/reset {confirm:true}`（自动备份为 `config.backup.json`）。
- 新数据文件 `secrets.json`（0600）与 `balance.json` 在 `$DSH_HOME/cache/dsh-ran-scope/v2/`；回滚前可单独删除。

## CHANGELOG

见 [CHANGELOG.md](CHANGELOG.md)。

## 市场收录

- **DSH Go 市场**：[`ccch1mneyyy/dsh-go-market`](https://github.com/ccch1mneyyy/dsh-go-market) 的 `plugins/dsh-ran-scope.json`，锁定 npm 精确版本。
- **DSH Web 自定义插件市场**：本仓库 [`market/index.json`](market/index.json)（格式 1 索引），安装地址见上文「安装」。
- **dsh.so**：[dsh-ran-scope](https://www.dsh.so/plugins/dsh-ran-scope/)（社区登记，提交后按站内审核状态为准）。
