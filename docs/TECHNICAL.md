# @flashkong/dsh-api-gateway 技术文档

> 本文是技术参考，记录架构约束、协议映射规则、运行时依赖和实测结论。
> 面向想理解实现细节或参与维护的人。日常使用请看 [README](../README.md)。

---

## 1. 架构约束

### 1.1 网关寄生在 DSH 进程内

网关是 DSH 的一个插件，运行在 DSH 的 Cordis 容器里。DSH 退出，网关随之消失。

**实测验证**：关闭 DSH 后

```
gateway down: 无法连接到远程服务器
no listener（8791 端口无监听）
```

这不是实现缺陷，而是设计前提。网关的模型来源是连接器插件注册的路由，而这些路由只在 DSH 运行时存在：

```
DSH 运行时
  └─ 连接器插件（trae / workbuddy / qoder / …）
       └─ 已登录凭据
            └─ ctx.llm 注册表中的 provider 路由
                 └─ 网关读到的模型目录
                      └─ 编码代理可用的模型
```

**推论**：如果连接器的凭据本身是标准 API Key，那不需要这个网关 —— 直接把编码代理指向该上游更简单。网关的价值在于把「只在 DSH 内部可用」的供应商变成「对外可用」。

### 1.2 不注册 adapter

DSH 的 `LlmRuntime.registerAdapter(providers, adapter)` 对重名路由是 **all-or-nothing** 抛错的（`DUPLICATE_ADAPTER`）。两个插件声明同一个 provider 名，后注册的整个注册失败。

因此网关只做只读消费：

```js
ctx.llm.listProviders()                    // 路由清单
ctx.llm.listModels(provider)               // 某路由的模型目录
ctx.llm.resolveModelInfo(provider, model)  // 单模型的上下文/推理元数据
ctx.llm.stream({ provider, model, … })     // 发起调用
```

不写任何注册表状态，所以可以与任意数量的连接器共存，且不需要它们的任何配合。

### 1.3 独立监听端口

网关用自己的 `http.createServer`，不挂 DSH 的 `webServer` 路由。

原因：编码代理配置里写死的 `baseURL` 属于用户资产。DSH 的 web 端口会变（`--port`、端口冲突回退），而代理配置不会跟着变。独立端口让网关地址稳定。

代价：需要自己处理 CORS、鉴权、错误信封、优雅关闭 —— 这些都在 `lib/wire.js` 里。

### 1.4 目录失效时机

```js
ctx.on('llm/adapters-updated', () => catalog.invalidate())
ctx.on('llm/models-updated', () => catalog.invalidate())
```

连接器插件登录完成、切换账号、启用新模型，都会触发这两个事件。网关立即丢弃缓存，下次 `/v1/models` 或调用时重新读取 —— 不需要等 TTL 过期。

TTL（`catalogTtlMs`，默认 30 秒）只用于抑制高频重复读取。

---

## 2. 请求处理管线

### 2.1 统一入口

三套协议在端点层各自解析，然后收敛到 `lib/runner.js` 的 `runModel()`：

```
POST /v1/messages        → fromAnthropicRequest()  ─┐
POST /v1/chat/completions → fromChatRequest()       ─┼→ runModel() → ctx.llm.stream()
POST /v1/responses        → fromResponsesRequest()  ─┘
```

收敛点只有一处，所以「哪个 provider 跑」这个决定只在一个地方做。

### 2.2 `runModel()` 的职责

1. **解析路由**：`catalog.resolve(requested)` 把调用方的模型名映射到 `{provider, model}`
2. **提交图片**：`commitImages()` 把 pending 的 base64 图片写进 DSH 附件服务
3. **构造消息**：`toHarnessMessages()` 把 wire 行转成 DSH 的冻结消息对象
4. **修复工具配对**：`repairToolPairing()` 丢弃未应答的调用和无调用的结果
5. **驱动流**：`ctx.llm.stream(options)`，每个 chunk 交给调用方的 sink 并同时折叠进 outcome

### 2.3 中止与超时

```js
const ceiling = new AbortController()
const timer = setTimeout(() => ceiling.abort(), requestTimeoutMs)
const combined = signal === undefined ? ceiling.signal : AbortSignal.any([signal, ceiling.signal])
```

调用方断开（`req.aborted` / `socket.close` / `res.close` 三路信号）和网关侧超时合并成一个 signal，adapter 只看到一个。

---

## 3. 协议映射

### 3.1 消息投影

DSH 的消息词汇是 `{role, content: ContentBlock[], source}`，其中 `role` 可为 `system` / `developer` / `user` / `assistant` / `tool`。

三套 wire 的投影在 `lib/messages.js`：

| 函数 | 目标 |
|---|---|
| `toChatMessages()` | OpenAI Chat Completions |
| `toClaudeMessages()` | Anthropic Messages |
| `toResponseInput()` | OpenAI Responses |

关键差异：

- **system 位置**：Anthropic 把 system 提到顶层 `system` 字段；Chat 保留 `role:'system'` 行；Responses 转成 `{type:'message', role:'system'}`
- **工具结果**：Anthropic 用 `tool_result` 块并合并到前一个 user turn；Chat 用独立的 `role:'tool'` 行；Responses 用 `function_call_output` item
- **图片**：Chat 用 `image_url`，Anthropic 用 `base64` source，Responses 用 `input_image`

### 3.2 工具配对修复

`repairToolPairing()` 处理两种破损历史：

- assistant 有 `tool-call` 但后续没有对应的 `tool` 结果 → 丢弃该调用
- `tool` 结果但前面没有对应调用 → 丢弃该结果
- `tool-call` 无名字 → 丢弃（供应商会拒绝无名调用）

不修复的后果：供应商会拒绝**整个会话**的后续所有请求，不只是出错的那一轮。

### 3.3 Anthropic 流式帧纪律

`lib/anthropic.js` 的 `anthropicFrames()` 是纯函数：一个 chunk 进，零到多个 SSE 帧出。

块规则：

- `message_start` 只发一次，在第一个 chunk 的帧之前
- 同一时刻只开一个 text 或 thinking 块；另一种的 delta 到达时先关掉当前的
- **工具块例外**：每个块由自己的 `block-end` 关闭，所以并行调用可以同时流式。若改成「开新块前关旧块」，同一调用的 JSON 会被拆进两个同 id 的块，客户端会执行两次
- 工具名到达前，参数片段暂存在 `slot.held`。Anthropic 的 `tool_use` 块不能在无名状态下宣告，否则客户端拿到一个无法执行的调用
- `usage` 没有独立帧：Anthropic 在 `message_start` 报输入，在 `message_delta` 报两者

停止原因映射：

| DSH finish | Anthropic |
|---|---|
| `stop` | `end_turn` |
| `max-tokens` | `max_tokens` |
| `tool-calls` 或有工具块 | `tool_use` |
| `error` | `error` 事件 + `message_stop`，无 `message_delta` |
| `aborted` | 同上 |

### 3.4 OpenAI tool_calls 索引重编号

`lib/endpoints/chat.js` 的 `createToolWire()`：

上游的 `chunk.index` 是 DSH 的块索引，与 reasoning / text 块共享编号空间。一个思考型模型的第一轮常常是：

```
index 0: reasoning
index 1: text
index 2: tool-call  ← 第一个工具调用
```

按 OpenAI 规范，`tool_calls[].index` 必须从 0 连续编号。客户端按索引累积时，如果直接用上游索引，会得到 `[undefined, undefined, {...}]` 这样的稀疏数组，参数被丢弃或合并错。

所以网关维护 `blockIndex → openAiIndex` 映射，每个请求独立从 0 开始。

同时，工具名到达前参数暂存（`held`），避免把片段泄露到一个客户端无法关联的索引上。

### 3.5 Responses 的 output_index

`lib/endpoints/responses.js` 用 `nextOutputIndex` 顺序分配。

不能把 message 硬编码为 0：一轮里既有文本又有工具调用时，message 和第一个 `function_call` 会撞号，且都不匹配它们在最终 `output` 数组里的位置。

分配顺序就是宣告顺序，最终 `output` 数组按同一顺序重放。

### 3.6 截断处理

`max-tokens` 结束时，被切断的 JSON 参数无法解析。`executableCalls()` 过滤掉这类调用：

```js
if (outcome.truncated === true) {
  calls = calls.filter(call => { try { JSON.parse(call.arguments); return true } catch { return false } })
}
```

`finish_reason` 跟随存活下来的调用，而不是声称有工具调用。

---

## 4. 图片处理

### 4.1 DSH 的附件引用约束

DSH 的 `ImageAttachmentRef.attachmentId` 必须匹配 `/^sha256:([a-f0-9]{64})$/`（见 `dsh-attachment-local/src/store.ts`）。伪造的 data URL 会在 adapter 层被 `INVALID_ATTACHMENT_REF` 拒绝。

**实测踩坑**：直接构造 `{attachmentId: 'data:image/png;base64,...'}` 的实现在 DSH 里必然失败：

```
{"type":"error","error":{"type":"api_error","message":"Attachment reference is invalid."}}
```

### 4.2 正确做法

wire 解析层产出 **pending 图片**，不构造引用：

```js
{ type: 'image', pending: { mediaType: 'image/png', data: '<base64>' } }
```

`runModel()` 在派发前调用 `commitImages()`，通过附件服务真实落盘：

```js
const ref = await attachments.saveImage({ data: bytes, mediaType: pending.mediaType })
content.push({ type: 'image', attachment: ref })
```

落盘后拿到合法的 `sha256:` 引用，才能进 DSH 的请求。

附件服务未挂载时图片被丢弃而非整轮失败 —— 纯文本回答仍然有价值。远程 URL 也丢弃：网关不代调用方抓取第三方 URL。

---

## 5. 错误处理

### 5.1 状态码映射

`lib/wire.js` 的 `statusForFailure()`，优先级：

1. 稳定错误码（`INVALID_CREDENTIAL` → 401，`RATE_LIMIT` → 429，`MODEL_NOT_FOUND` → 404 …）
2. 结构化 `status` 字段
3. **从消息文本里提取**：连接器 adapter 常把上游 HTTP 状态包在错误消息里（`"401: {...}"`），不提取就会一律变成 502，调用方无法判断是凭据问题还是网关问题
4. 兜底 502

### 5.2 流式失败

SSE 头一旦发出，状态行就固定为 200。此时失败必须在流内表达：

| 协议 | 失败表达 |
|---|---|
| Anthropic | `event: error` + `message_stop`，不发 `message_delta` |
| Chat | `data: {error: {...}}` + `data: [DONE]` |
| Responses | `event: response.failed` |

用 `state.finished` 标记避免重复发 `message_stop` —— 严格客户端会把它当成协议错误。

### 5.3 静默失败防护

如果一轮里唯一的输出是被过滤掉的工具调用（参数被截断、或工具名未知），直接返回空文本 + `finish_reason: stop` 会让用户以为模型什么都没说。这种情况网关会明确报错说明原因。

---

## 6. 运行时自检

### 6.1 `engines.dsh`

```json
"engines": { "dsh": ">=0.2.0-0 <0.3.0-0" }
```

DSH 的 `evaluatePluginCompatibility()` 会校验这个范围，不满足时拒绝安装并给出 `dsh plugin allow-version` 的补救指引。

**实测**：`0.2.2-rc.5` 满足，`0.3.0` 不满足（正确拒绝）。

注意：`engines.dsh` 存在时，peerDependencies 里的 `@deepseek-ai/dsh-*` 检查会被跳过 —— 这个范围独自决定兼容性。

### 6.2 接口形状自检

版本范围不能证明接口形状。`missingLlmMethods()` 在挂载时检查：

```js
const required = ['stream', 'listProviders', 'listModels', 'resolveModelInfo']
```

缺失时直接抛错并指明缺哪个，而不是挂上一个每个请求都返回 500 的监听器。

---

## 7. 安装路径与 pnpm 策略

### 7.1 供应链新鲜度检查

pnpm 默认拒绝安装 24 小时内发布的版本：

```
ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION
  dsh-connect-workbuddy@5.38.3 was published at 2026-12-06T06:05:15.059Z,
  within the minimumReleaseAge cutoff (2026-12-06T05:20:39.186Z)
```

这是刻意的供应链防护（避免被短暂投毒的包），不是缺陷。

**实测确认**：DSH 调用 pnpm 时会读取 profile 目录下的 `pnpm-workspace.yaml`，所以 profile 级的 `minimumReleaseAgeExclude` 生效。

### 7.2 排除项格式

```yaml
minimumReleaseAgeExclude:
  - '@flashkong/dsh-api-gateway@1.0.0'
  - 'pkg@1.0.0 || 1.0.1'
```

值是一个版本策略规则，精确到版本。同一包的多个版本用 `||` 合并 —— 这是 pnpm 自己规范化后的写法。

`scripts/install.mjs` 的 `withExclusion()` 处理五种情形（实测通过）：

| 输入 | 结果 |
|---|---|
| 无 `minimumReleaseAgeExclude` 键 | 追加整个键 |
| 有键、无本包 | 追加到列表末尾 |
| 有本包旧版本 | 合并为 `pkg@0.9.0 \|\| 1.0.0` |
| 已有本版本 | 不修改（幂等） |
| 文件带 BOM | 剥离 BOM 后写入 |

BOM 是真实坑：某些编辑器写入的 UTF-8 BOM 会让 pnpm 的 YAML 读取直接失败。

### 7.3 插件自动注册

`package.json` 的 `dsh.bundle.patch` 指向自带的 `cordis.patch.yml`：

```json
"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
```

有这个字段，`dsh plugin add` 装完会把插件自动加进 profile 的 `bundles` 列表。没有的话只会装成普通依赖，需要用户手改配置。

`cordis.patch.yml` 必须列在 `files[]` 里，否则不会随包发布。

### 7.4 依赖分类

| 包 | 位置 | 原因 |
|---|---|---|
| `@deepseek-ai/schemastery` | `dependencies` | 运行时校验器，必须真实安装 |
| `@deepseek-ai/cordis` | `peerDependencies` | 由 DSH 宿主提供 |
| `@deepseek-ai/dsh-llm` | `peerDependencies` | 由 DSH 宿主提供 |

`schemastery` 放 peer 会导致用户装完插件后 `ERR_MODULE_NOT_FOUND`（实测踩过）。

---

## 8. 实测记录

### 8.1 环境

- DSH `0.2.2-rc.5`（Windows x64，Electron 内嵌 Node 24.21.0）
- 连接器：`dsh-connect-trae@4.19.10`、`dsh-connect-workbuddy@5.38.3`、`@dmh2002/dsh-connect-qoder@1.27.1`
- 编码代理：Claude Code `2.1.337`、Codex `0.174.0`、OpenCode `1.19.6`

### 8.2 模型发现

只装 Trae + WorkBuddy 时：

```
providers: ["deepseek-official","deepseek-account","trae","workbuddy","workbuddy-global"]
models: 4（trae 3 个 + workbuddy 1 个）
```

加上 Qoder 后：

```
providers: ["deepseek-official","deepseek-account","trae","qoder","qoder-global","workbuddy","workbuddy-global"]
models: 18（trae 3 + qoder 3 + qoder-global 11 + workbuddy 1）
```

`deepseek-official` / `deepseek-account` 无模型：未配置 API Key 或未登录。

**这个对比说明网关的自动发现是有效的**：新增一个连接器插件，模型数从 4 涨到 18，网关代码一行没改。

### 8.3 自检结果

`node scripts/verify.mjs` —— 14 项全部通过，详见 README。

用 `qoder/qmodel_latest` 作为测试模型重跑一次，同样 14 项全绿：

```
PASS  GET /api-gateway  providers=7
PASS  GET /v1/models  18 model(s)
model: qoder/qmodel_latest
...（其余 12 项同）
all checks passed
```

### 8.4 三代理工具循环

三者都完成了「读文件 → 执行 → 回传 → 作答」的完整往返：

| 代理 | 协议 | 结果 |
|---|---|---|
| Claude Code | `/v1/messages` | `gateway-tool-test-42` |
| Codex | `/v1/responses` | `gateway-tool-test-42` |
| OpenCode | `/v1/chat/completions` | `gateway-tool-test-42` |

### 8.5 Qoder 三协议验证

用 `qoder/qmodel_latest` 逐协议验证：

| 协议 | 测试 | 结果 |
|---|---|---|
| Anthropic 非流式 | `Reply with exactly: QODER_OK` | `stop=end_turn text=QODER_OK` |
| Anthropic 流式 + 工具 | `tool_choice: any` | 6 类事件齐全，`tool_use` 块 + 3 段 `input_json_delta` 拼出 `{"city":"Beijing"}` |
| Chat 流式 + 工具 | `tool_choice: required` | `finish=tool_calls index=0 name=get_weather args={"city": "Shanghai"}` |
| Responses 流式 + function call | `tool_choice: required` | `response.completed`，`fc_0` 携带 `{"city":"Shenzhen"}` |

### 8.6 已知的上游限制

- **WorkBuddy 401**：登录态在 `2026-10-14` 过期。网关如实透传 401，不是网关拒绝。重新登录桌面端即可。

- **Qoder 国际版需独立 PAT**：`qoder`（国内版）与 `qoder-global`（国际版）是两套独立凭据池。只填国内版 PAT 时，`qoder-global` 的 11 个模型能列出但调不通：

  ```
  401: {"message":"未配置 Qoder PAT：请在插件设置里填写，或设置环境变量","code":"invalid_api_key","type":"qoder_error"}
  ```

  网关透传了 401，这验证了 §5.1 的状态码提取逻辑（从错误消息文本里取 `401`）是必要的。

- **Qoder 图片声明不全**：qoder 的 `lib/index.js` 只在 `listModels()` 里构造 `inputModalities`（第 6216 行），`resolveModel()` 直接 `super.resolveModel()`（第 2231 行）没有补。

  DSH 的图片降级判断在 `LlmRuntime.stream()`（`dsh-llm/src/index.ts` 第 1120 行）：

  ```ts
  if (modelInfo.inputModalities !== undefined
    && !modelInfo.inputModalities.includes('image')
    && projectedMessages.some(message => contentHasImage(message.content))) {
    projectedMessages = projectImagesForTextModel(projectedMessages)
  }
  ```

  `modelInfo` 来自 `resolveModel()`，所以声明在 `listModels()` 里的模态对降级判断无效。实测结果：

  | 模型 | 图片 | 结果 |
  |---|---|---|
  | `qoder/gfmodel` | ✅ 正确识别 | `**Magenta**` / `**Cyan**` |
  | `qoder/dfmodel` | ✅ | 同上 |
  | `qoder/qmodel_latest` | ❌ | 「I can't see the image — I only received text」 |

  这是 qoder 插件侧的声明问题，网关无法绕过 —— 除非直接构造 `ImageAttachmentRef` 硬塞，但那会破坏 §1.2 的只读原则。

- **Codex 沙箱**：本机 Codex 的 `read-only` 沙箱策略会拒绝所有 shell 命令，需要 `--dangerously-bypass-approvals-and-sandbox` 才能测工具循环。这是 Codex 侧的策略，与网关无关。

- **Claude Code 未知模型告警**：对非 Anthropic 模型名会提示假设 1M 上下文。本地告警，不影响调用。

---

## 9. 发布检查清单

发布前逐项确认：

- [ ] `package.json` 的 `name` 唯一（必要时加 scope）
- [ ] `dsh.bundle.patch` 指向 `./cordis.patch.yml`
- [ ] `cordis.patch.yml` 在 `files[]` 里
- [ ] `scripts/verify.mjs`、`scripts/install.mjs` 在 `files[]` 里
- [ ] `schemastery` 在 `dependencies`，不在 `peerDependencies`
- [ ] `engines.dsh` 范围与实际验证的 DSH 版本匹配
- [ ] `locale/en.json` 有 `meta.title` 和 `meta.description`
- [ ] `market-index.json` 通过 `parseMarketIndex()` 校验
- [ ] `node scripts/verify.mjs` 全绿
- [ ] `pnpm pack` 后 `tar -tzf` 确认文件齐全
- [ ] 在干净 profile 里 `dsh plugin add` 安装并启动成功

---

## 10. 文件清单

```
dsh-api-gateway/
├── lib/
│   ├── index.js              插件入口、监听器、鉴权、llm 接口自检
│   ├── config.js             Schemastery 配置 schema
│   ├── catalog.js            注册表读取、目录缓存、模型名解析
│   ├── runner.js             唯一的 llm.stream 调用点、outcome 折叠
│   ├── messages.js           三套 wire 的消息投影、工具配对修复
│   ├── anthropic.js          Anthropic 请求解析、SSE 渲染、token 估算
│   ├── openai.js             Chat / Responses 请求解析、用量换算
│   ├── wire.js               HTTP、SSE、鉴权、错误信封、状态码映射
│   └── endpoints/
│       ├── anthropic.js      /v1/messages、/v1/messages/count_tokens
│       ├── chat.js           /v1/chat/completions
│       └── responses.js      /v1/responses
├── locale/{en,zh}.json       插件市场显示元数据
├── scripts/
│   ├── verify.mjs            真实调用自检（14 项）
│   └── install.mjs           带 pnpm 策略处理的安装器
├── cordis.patch.yml          bundle 声明
├── market-index.json         插件市场索引
├── package.json
├── README.md                 用户向文档
└── LICENSE
```
