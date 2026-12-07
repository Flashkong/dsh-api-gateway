# 更新日志

本项目的所有重要变更都会记录在此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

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
