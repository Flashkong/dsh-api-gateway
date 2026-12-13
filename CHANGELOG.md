# 更新日志

本项目的所有重要变更都会记录在此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.4] - 2026-12-14

### 兼容

- **支持 DSH 0.3.0 系列**。放宽 `engines.dsh` 到 `>=0.2.0-0 <0.4.0-0`、`@deepseek-ai/dsh-llm` 到 `>=0.1.7-rc.1 <0.4.0-0`，使插件能在 DSH `0.3.0-rc.1` 上安装。逐一核对了 `listModels` / `listProviders` / `resolveModelInfo` / `stream` 四个方法及 `LlmModelInfo` / `LlmResolvedModelInfo` / `GenerateOptions` 相关字段，0.3.0-rc.1 均保持兼容；0.2.x 仍照常支持。

### 变更

- **`/v1/models` 同时返回真实 ID 与 `claude-gw-*` 别名**，主页模型列表和网关导出配置共用同一套列表逻辑。此前 Claude Desktop 的「Test model discovery」会报别名「not in the list」，因为发现接口只返回真实 ID。现在每个模型输出两行（真实 `provider/model` + 哈希别名），别名仍只由一处生成，三处不会算歪。
- **`/v1/models` 移除 `context_window` / `max_output_tokens` 两个非标准字段**，输出回归贴近 OpenAI 标准（id / object / created / owned_by / name / rate）。实测这两个字段对客户端没有作用。
- **Claude Desktop 导出配置默认开启 `supports1m`**（每个模型提供 1M 变体，按需选择），不设 `prefer1m`（不强制默认 1M），`modelDiscoveryEnabled` 保持关闭。
- **修复 Claude Code 新版 `output_config.effort`**：Claude Code 2.1.x 改用 `output_config.effort` 传递思考强度，网关此前只读旧的 `thinking.budget_tokens`，导致 `/effort` 选择被丢弃。现在两种写法都支持，显式 effort 优先。

## [1.0.3] - 2026-12-08

### 新增

- **网关主页可直接导出 Claude Desktop 配置**。新增「导出 Claude Desktop 配置」模块：网关地址自动填入，用户只需输入密钥，点按钮即下载 `claude-desktop.json`，不用再找脚本文件。对应新增 `POST /export/claude-desktop` 端点：密钥在请求体里提交并与当前网关密钥校验（错误返回 401），通过后写入导出文件；网关地址取自当前配置，不落盘、不进日志。生成逻辑抽成共享模块 `lib/claude-desktop.js`。

### 变更

- **命令行导出脚本 `scripts/claude-desktop-config.mjs` 已删除**（导出功能完全搬到网关主页，用户不再需要找脚本；它内置的默认密钥 `123456` 也随之消失）。导出的文件仍会明文包含密钥（Claude Desktop 需要它连接网关），请妥善保管。
- **测试脚本移到 `dev/` 目录**。`scripts/` 现在只保留运行时/发布时必需的脚本（`refresh-rates.mjs`、`prepublish.mjs`、`install.mjs`、`verify.mjs`），它们照常提交并随 npm 包发布；纯开发用的 `test-*.mjs` 移到 `dev/`，不提交、不发布，本地仍可用（npm script 已改指向 `dev/`）。

## [1.0.2] - 2026-12-08

### 变更

- **对外模型 ID 改为可读名称**。连接器注册的是不透明内部键（豆包 `5`、`person-deepseek-v4-1-flash-261017`，Qoder `qfmodel`、`qmodel_latest`），这些代号对使用者没有任何意义。现在 `/v1/models` 的 `id` 从连接器提供的 `name` 派生，例如：
  - `doubao/5` → `doubao/豆包-2.1-Pro`
  - `doubao/person-deepseek-v4-1-flash-261017` → `doubao/DeepSeek-V4.1-Flash`
  - `qoder/qmodel_latest` → `qoder/Qwen4-Max`（末尾 `· x0.40` 是用量倍率，不作为名字的一部分）
  - `qoder/qfmodel` → `qoder/Qwen3.8-Flash`
  - 名称里空格转连字符，中文与点号保留，`person-` 前缀和 `261017` 这类日期尾巴随之消失。
  - 同一供应商下去掉倍率后重名的（如 workbuddy 两个 `Hy4 flash`），第一个保留可读名，其余加数字后缀：`Hy4-flash`、`Hy4-flash-2`、`Hy4-flash-3`……保持可读且唯一。
  - **旧 ID 不再接受**：`doubao/5`、`qoder/qfmodel` 等内部键不能作为 `model` 参数调用，必须使用新的可读 ID。Claude Desktop 的别名随新 ID 重新生成，需要重新导入一次配置。

### 新增

- **倍率显示在所有模型名里**。此前 Trae/Qoder/WorkBuddy 把倍率拼进 `name`（`GLM-5.3 · x0.78`），豆包却没有 —— 它的倍率存在连接器 catalog 路由的 `rate.text` 里（`0.65x`、`限时优惠 0.01x`），没有进 `name`。现在网关从 `DSH_WEB_URL` 读取豆包的 catalog 路由，把倍率规范化成统一的 ` · x<倍率>` 追加到模型名。因此所有显示点一致：`/v1/models` 的 `name` 与 `rate` 字段、网关主页、Claude Desktop 配置标签。`限时优惠 0.01x` / `新上线 0.80x` 统一显示成 `x0.01` / `x0.80`；无数字的促销标签（如「小额免费」）不加倍率。可读 ID 不受影响（slug 在 `·` 处截断）。倍率是运行时数据：网关启动时自动在独立进程里跑 `scripts/refresh-rates.mjs`（从连接器 live catalog 读取并带邻近端口探测，失败重试几次），生成 `model-rates.json`，网关读该文件并缓存 5 分钟。因此 `model-rates.json` 不入库（已加入 `.gitignore`），每次启动按当前倍率重建，调价后重启即自动生效，无需手动跑脚本。之所以用独立进程 + 文件，是因为网关与 DSH web 在同一进程，进程内自请求 web 路由会撞上端口晚分配和 loopback-origin 校验。Claude Desktop 配置生成器也会独立补倍率。

---

## [Unreleased]

### 计划中

- 供应商健康状态汇总（`/api-gateway` 中按供应商列出最近一次调用结果）
- 可选的请求日志（默认关闭，含脱敏）
- 多 profile 共享一个网关实例

---

## [1.0.1] - 2026-12-07

### 修复

- **`/v1/models` 丢失模型显示名**。供应商注册的 `name` 字段（可读名称）在输出时被丢弃，只剩不透明的 id。受影响最明显的是 Qoder —— 它注册的是 `qoder/qfmodel`、`qoder/dfmodel` 这类内部代号，真实名称 `Qwen3.8-Flash`、`DeepSeek-Flash` 只存在于 `name` 里，客户端因此只能显示代号。现在输出会带上 `name`；当它与 id 相同时省略，不产生冗余。

- **Claude Desktop 配置生成器优先使用显示名**。此前从 id 推导标签，`qoder/qfmodel` 会变成 `Qoder · Qfmodel`，不指向任何东西。

---

## [1.0.0] - 2026-12-07

首个可用版本。

### 新增

**图形化配置页**

插件详情页内置配置表单，可直接修改端口、密钥、监听地址与启用开关，无需手写 YAML。表单通过 Host 提供的 `ConfigPageForm` 写入，校验、revision 冲突处理与默认值回退都由 Host 负责。

浏览器端为手写模块（`lib/client.js`），不引入构建链：宿主通过 `require` 提供 React，打包只会多一份副本。

**开箱即用**

`cordis.patch.yml` 自带默认配置（端口 8787、密钥 `123456`、仅本机监听），安装后无需任何手工配置即可提供服务。

**三套协议**

- `POST /v1/messages` —— Anthropic Messages，含流式与 `count_tokens`
- `POST /v1/chat/completions` —— OpenAI Chat Completions，含流式
- `POST /v1/responses` —— OpenAI Responses，含流式与 item 事件序列
- `GET /v1/models` —— OpenAI 格式的模型列表
- `GET /api-gateway` —— 健康检查与自述

**模型能力**

- 从 DSH `llm` 注册表读取全部已注册供应商，不注册任何 adapter
- 模型目录随 `llm/adapters-updated` / `llm/models-updated` 事件自动失效
- 支持 `provider/model` 全名与裸模型名两种寻址方式
- 裸名命中多个供应商时可配置 `defaultProvider`，否则明确报错而不猜测

**调用能力**

- 流式输出（SSE），带心跳注释帧防止长思考期间连接被掐断
- 工具调用：Anthropic `tool_use`、OpenAI `tool_calls`、Responses `function_call`
- 多轮对话：三套协议都支持工具结果回传
- 推理内容：映射为 Anthropic `thinking` 块或 `reasoning_content` 字段
- 图片输入：base64 经 DSH 附件服务落盘后转发
- 调用超时与调用方断开的中止传播

**协议细节**

- `tool_calls[].index` 按请求从 0 重新编号，修复思考型模型的稀疏数组问题
- 工具名到达前暂存参数，避免宣告无法执行的空名调用
- Responses 的 `output_index` 按宣告顺序分配，文本与工具调用不撞号
- 被长度截断切坏 JSON 的调用不上报为可执行
- 上游 HTTP 状态码透传（从结构化字段或错误消息中提取）

**配置**

- Schemastery 配置 schema，全部字段可选
- `portFallback`：端口被占用时自动换空闲端口
- `apiKey` 鉴权，常量时间比较；默认值 `123456` 是公开占位符，便于开箱即用
- 启动时告警两种危险配置：密钥为空（完全不校验）、非 loopback 监听配默认密钥
- `exposeProviders` / `hideProviders` 控制暴露范围
- `modelNaming` 控制模型名输出格式

**运维**

- 启动时自检 `ctx.llm` 接口形状，缺失时明确报错而非静默 500
- `scripts/verify.mjs`：14 项真实调用自检
- `scripts/install.mjs`：处理 pnpm 供应链新鲜度检查的安装器
- `market-index.json`：可直接发布的插件市场索引

### 已知限制

- 网关随 DSH 进程生命周期，DSH 退出即停止服务
- 无速率限制、无请求审计、无多租户隔离
- `count_tokens` 是估算（每 4 字符 1 token），非真实分词
- 远程 URL 图片被丢弃，网关不代调用方抓取第三方资源
- 图片输入依赖模型在 `resolveModel()` 中声明 `inputModalities`；Qoder 插件只声明在 `listModels()`，导致部分 Qoder 模型的图片被 DSH 降级为文本（需用 `qoder/gfmodel` 或 `qoder/dfmodel`）

### 实测验证

- DSH `0.2.2-rc.5` / Windows x64
- 连接器：`dsh-connect-trae@4.19.10`、`dsh-connect-workbuddy@5.38.3`、`@dmh2002/dsh-connect-qoder@1.27.1`
- 模型发现：加入 Qoder 后从 4 个模型增至 18 个，网关代码零改动
- Claude Code `2.1.337` —— 完整工具循环通过
- Codex `0.174.0` —— 完整工具循环通过
- OpenCode `1.19.6` —— 完整工具循环通过
- Qoder 三协议验证通过：Anthropic 非流式/流式/工具、Chat 流式/工具、Responses 流式/function call

---

[Unreleased]: https://github.com/Flashkong/dsh-api-gateway/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/Flashkong/dsh-api-gateway/releases/tag/v1.0.0
