# 蓝镜（dsh-ran-scope）

蓝镜：为你提供详细的上下文占用、每轮缓存命中、压缩、历史摘要、项目记忆、向量检索、Token 用量与费用明细

dsh-go 手机原生插件：把 `@elvisw/dsh-magic-context@0.18.15` 的完整宿主功能移植进本项目，并保留上下文费用明细与 `dsh-go-token-usage` 风格的用量统计。

## 移植自 dsh-magic-context

源码位于 `lib/magic/`，本地向量运行时位于 `vendor/onnx/`，许可证与 NOTICE 位于 `lib/magic/`。

移植内容包括：

- 上下文压力状态条、上下文面板、向量检索面板。
- `ctx_reduce` / `ctx_expand` / `ctx_memory` 工具。
- 历史摘要任务（historian）与摘要发布。
- 工具结果回收、可逆恢复、压力阈值强制回收、上下文溢出应急回收。
- 项目记忆、用户画像、域名记忆与向量检索。
- `/ctx-status`、`/ctx-flush`、`/ctx-recomp`、`/ctx-wrapup`、`/ctx-profile`、`/ctx-global` 命令。
- telemetry 与原生 `ctx-strip` / `ctx-context` / `ctx-embedding` 注册。

独立的 `@elvisw/dsh-magic-context` 已从 web profile 移除，避免与移植版本重复注册工具、面板和数据。移植版仍使用原有的数据目录 `~/.local/share/cortexkit/magic-context-dsh-poc`，已有记忆和标签数据可以继续使用。

已在隔离的 DSH 0.3.0-rc.1 headless profile 中实际验证：插件成功加载，`ctx_expand` / `ctx_memory` / `ctx_reduce` 完成注册，魔法上下文系统提示成功注入。

## 面板

- **上下文**（`ctx-context`）：由移植的魔法上下文提供完整压力、构成、历史摘要、记忆与最近操作。
- **向量检索**（`ctx-embedding`）：由移植的魔法上下文提供嵌入配置与重建入口。
- **蓝镜**（`cc-main`）：费用与 Token 明细、每轮上下文占用、上下文构成估算、压缩统计和手动压缩按钮。
- **蓝镜用量**（`cc-usage`）：累计 / 本对话 / 今日 / 近 7 天 / 近 30 天、每轮上下文与缓存命中/未命中、命中率、调用次数、7 天柱状图、今日模型、用量图片、核对、复制。

状态条由移植的魔法上下文提供，显示压力百分比与待回收数量。回合脚注由本插件提供，显示本轮 Token 与缓存命中率。

插件图标来自包根 `icon.png`（256×256，由 `package.json.icon` 指向，供 DSH / dsh-go 插件页读取）；面板顶部不再放大图。

## DSH 网页端看板

- `client.js` 注册 `sidebar.panellist` 与 `main`：左侧栏出现「蓝镜」入口，打开全页看板。
- 宿主插件通过 `connection.fetch` 提供只读 `/api/dsh-ran-scope/dashboard`，复用账本和上下文分析，展示累计/今日/近 7 天/近 30 天 Token、缓存命中、7 日柱状图、今日模型用量、最近会话，以及选中会话的上下文占用、构成、Token 明细、费用估算、历史压缩和每轮缓存命中表。
- 页面每 60 秒自动刷新，支持手动刷新和切换「回到当前会话」。

## 手动压缩

- 「蓝镜」面板新增压缩模式选项，可在 `/ctx-wrapup`（默认）与官方模式（`/compact`）之间切换。
- `/ctx-wrapup` 模式执行移植的上下文手动压缩；官方模式调用 DSH 内置 `/compact`。
- 模式保存到 `$DSH_HOME/cache/dsh-ran-scope/settings.json`，重启后保持，首次默认 `/ctx-wrapup`；首次启动会沿用旧的 `local-context-cost` 设置。
- 上下文宿主的自动摘要、工具结果回收与强制回收由移植的 `lib/magic` 真实执行。

## 统计口径

- Token 用量来自会话日志中模型上报的 usage，账本缓存目录为 `$DSH_HOME/cache/dsh-ran-scope-usage`；首次启动会复制旧的 `local-context-cost-usage` 缓存以保留历史。
- 上下文构成、思考、工具调用为估算值（约 4 字符/Token，含消息结构开销）；上下文总量优先显示模型最近上报的 prompt 大小。
- 费用按人民币、每百万 Token 的峰谷价估算：Flash 谷/峰为输入 `1/2`、缓存命中 `0.02/0.04`、输出 `4/8`；Pro 为 `4.5/9`、`0.15/0.30`、`13.5/27`。缓存写入按未命中输入价；思考与工具调用费用含在输出中。实际扣费以账单为准。
- 费用按来源分为 **官方账号** 与 **中转站账号**：`deepseek-account` / `deepseek-official` / 官方 API Key 路由计入官方账号，其余中转与第三方路由计入中转站账号；中转站也按相同官方价目估算。
- 图片导出使用 `scripts/render.py` 与 Pillow（已安装）。

## 安装 / 卸载

从 npm 安装（DSH Go 插件市场、dsh.so、dshfind 收录的同一个包）：

```sh
dsh plugin --profile web add dsh-ran-scope
dsh plugin --profile web remove dsh-ran-scope
```

本机开发时也可以直接链接源码目录：

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-ran-scope
```

修改 `lib/` 后需要在 App 的「引擎」页重启引擎一次。

安装后到 App 的 `设置 › 插件` 启用，输入框上方会出现「蓝镜上下文」胶囊，面板在对话详情的**插件**页签与「全部功能」的插件分组里（蓝镜 / 蓝镜用量 / 蓝镜上下文 / 蓝镜向量）。

## 来源

- 魔法上下文宿主代码来自 MIT 许可的 `@elvisw/dsh-magic-context@0.18.15`（`lib/magic/`）。
- Token 用量账本、回合脚注、峰谷价与图片卡渲染来自 MIT 许可的 `dsh-go-token-usage`（`lib/usage/`）。

## 许可证

MIT。完整文本见 `LICENSE`；移植自 magic-context 的部分另见 `lib/magic/LICENSE` 与 `lib/magic/NOTICE`，随包附带的 ONNX Runtime Web 文件见 `vendor/onnx/LICENSE`。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 投稿

- DSH Go 官方插件市场条目：`plugins/dsh-ran-scope.json`（提交 PR 到 `ccch1mneyyy/dsh-go-market`）。
- DSH 社区目录：`dsh.so`（粘贴 npm 包名或仓库地址）、`dsh-plugin.org` 与 `dshfind`（公开仓库 + `dsh-plugin` topic）。
