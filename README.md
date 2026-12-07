# @flashkong/dsh-api-gateway

**把你的 DSH 模型变成标准 API，让 Claude Code、Codex、OpenCode 直接用上。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.2.x-4B6BFB)](https://github.com/deepseek-ai/deepseek-harness)

---

## 这是什么

DeepSeek Harness（DSH）里装了连接器插件（`dsh-connect-trae`、`dsh-connect-workbuddy`、`@dmh2002/dsh-connect-qoder` 等）之后，你能在 DSH 界面里用上 Trae、WorkBuddy、Qoder、DeepSeek 官方的模型 —— 免登录、免 API Key、免充值。

但**这些模型只在 DSH 内部可用**。想用 Claude Code 写代码、用 Codex 跑任务、用 OpenCode 做重构，它们只认 Anthropic 或 OpenAI 的标准 API，拿不到 DSH 里的模型。

这个插件补上那一环：把 DSH 已注册的**全部**模型供应商，翻译成三套标准协议暴露出来。

```
Claude Code ─┐
Codex ───────┼─→ @flashkong/dsh-api-gateway ─→ DSH llm 注册表 ─→ trae / workbuddy / qoder / …
OpenCode ────┘     (本插件)            (连接器插件注册的)
```

## 支持的模型供应商

**装什么连接器，就有什么模型。** 网关不挑供应商，只读 DSH 的注册表。

| 连接器插件 | 供应商路由 | 状态 |
|---|---|---|
| [dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae) | `trae` / `trae-enterprise` / `trae-global` | ✅ 实测通过 |
| [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) | `workbuddy` / `workbuddy-global` | ✅ 实测通过 |
| [@dmh2002/dsh-connect-qoder](https://github.com/dingminhua/dsh-connect-qoder) | `qoder` / `qoder-global` | ✅ 实测通过 |
| `dsh-connect-doubao` | `doubao` | ✅ 接口兼容 |
| `dsh-llm-deepseek-api-key` | `deepseek-official` | ✅ 接口兼容 |
| `dsh-llm-deepseek-account` | `deepseek-account` | ✅ 接口兼容 |
| 你自己写的连接器 | 任意 | ✅ 只要注册进 `ctx.llm` |

只要连接器通过 DSH 的 `llm` 服务注册了路由，网关就会自动发现它 —— 不需要改网关代码，也不需要改连接器代码。

<details>
<summary><b>各供应商的实测细节与已知限制</b></summary>

**Trae** — 三个区域并行（国内版 / 企业版 / 国际版）。国内版与国际版凭据独立，企业版共享 CN 凭据但独立计费。实测 `trae/deepseek-v4.1-flash` 的文本、流式、工具调用、多轮、图片全部正常。

**WorkBuddy** — 国内版与国际版独立。实测 `workbuddy/glm-5.3` 可用；登录态过期时网关如实透传 401，重新登录桌面端即可。

**Qoder** — 国内版与国际版是**两套独立 PAT**。

- `qoder`（国内版）：实测 `qmodel_latest` / `gfmodel` / `dfmodel` 的文本、流式、工具调用全部正常
- `qoder-global`（国际版）：模型能列出，但需要单独填国际版 PAT，否则返回 `401 未配置 Qoder PAT`
- ⚠️ **图片输入有已知限制**：qoder 插件只在 `listModels()` 里声明 `inputModalities`，没在 `resolveModel()` 里声明。而 DSH 的图片降级判断读的是后者，所以部分模型（如 `qmodel_latest`）的图片会在进入 adapter 前被换成文本占位符。需要图片时请用 `qoder/gfmodel` 或 `qoder/dfmodel`，它们声明完整，实测能正确识别图片。这是 qoder 插件侧的声明问题，网关无法绕过。

**DeepSeek 官方** — 需要 API Key 或账号登录。未配置时路由存在但模型列表为空。

</details>


## 为什么用它

**🔌 零配置接模型**
不用申请 API Key，不用充值。DSH 里能用的模型，接上就能用。

**🧩 不碰你的连接器**
不注册任何 adapter，只读 DSH 的模型注册表。不会跟 `dsh-connect-*` 抢路由，不改它们一行代码，不重复实现登录和认证。连接器更新、换账号、加模型，网关自动跟上。

**🔄 三套协议，一套模型**
Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 同时提供。三个编码代理各用各的协议，共用同一批模型。

**⚡ 完整能力**
流式输出、工具调用、多轮对话、推理内容、图片输入全部支持。工具调用的 `index` 编号、`stop_reason`、并行调用都按各协议规范处理。

图片输入取决于具体模型是否声明支持 —— 声明了的模型（如 `trae/deepseek-v4.1-flash`、`qoder/gfmodel`）实测能正确识别，未声明的会被 DSH 降级为文本。

**🛡️ 独立端口**
不占用 DSH 的 web 端口。编码代理指向的地址不会因为 DSH 重启或改端口而失效。

## 支持的编码代理

| 工具 | 协议 | 状态 |
|---|---|---|
| [Claude Code](https://claude.com/claude-code) | `/v1/messages` | ✅ 实测通过 |
| [Claude Desktop](https://claude.com/download)（桌面版） | `/v1/messages` | ✅ 需生成配置，见[下方](#claude-desktop桌面版) |
| [Codex](https://github.com/openai/codex) | `/v1/responses` | ✅ 实测通过 |
| [OpenCode](https://opencode.ai) | `/v1/chat/completions` | ✅ 实测通过 |
| 任意 Anthropic SDK | `/v1/messages` | ✅ |
| 任意 OpenAI SDK | `/v1/chat/completions` | ✅ |

## 一个必须知道的前提

**网关跑在 DSH 进程里。DSH 关掉，网关就消失。**

因为它借用的正是 DSH 里已登录的模型供应商，而那些供应商只存在于 DSH 运行时。所以：

```
DSH 开着 → 连接器已登录 → 网关可用 → 编码代理可用
```

任何一环断了，编码代理那边就会看到连接被拒、401、或空模型列表。这不是 bug，是这个方案的本质 —— 它把「只在 DSH 内可用」的东西变成「对外可用」，代价就是同生共死。

> ⚠️ **安全提示**：网关是一个网络服务。默认只监听 `127.0.0.1`，默认密钥是公开的 `123456`。
> 这个组合在本机使用是安全的。若要局域网共用，**必须**把 `apiKey` 换成真正的随机密钥，
> 否则同网段任何人都能用你的模型额度。详见 [安全策略](SECURITY.md)。

---

## 安装

DSH 插件页的「添加插件」框接受三种输入：**本地目录路径**、**npm 包名**、**GitHub 仓库地址**。任选一种。

### 方式一：本地目录（推荐，无需发布）

**插件页 → 安装第三方插件** → 在输入框粘贴插件目录的绝对路径：

```
E:\Code\DSH通用接口\dsh-api-gateway
```

点「安装」即可。不需要发布到 npm，也不需要任何索引。

> pnpm 会提示 `The linked in dependency will not resolve the peer dependencies from the target node_modules`。
> 这个警告对本站不适用 —— 它的两个 peer 依赖（`cordis`、`dsh-llm`）都由 DSH 宿主本身提供，实测启动无异常。

### 方式二：npm 包名（发布后可用）

同一个输入框，填包名：

```
@flashkong/dsh-api-gateway
```

等价于命令行：

```bash
dsh plugin --profile desktop add @flashkong/dsh-api-gateway
```

### 方式三：GitHub 仓库地址

```
https://github.com/flashkong/dsh-api-gateway
```

适合想跟随最新提交的情况。DSH 会 clone 下来构建。

### 方式四：从「发现」页浏览安装

> **这条路才需要索引。** 前三种都不需要。

「发现」页是一个浏览界面，只显示你配置过的索引源里的插件。DSH 默认不预置任何索引，所以这一页初始是空的。

要用的话，**设置 → 插件市场 → 管理索引源**，填入：

```
https://flashkong.github.io/dsh-api-gateway/index.json
```

然后就能在「发现」里看到「API Gateway」并一键安装。

**如果你的目的只是装上这个插件，用方式一到三就够了，不用碰索引。**

### 装完就能用，不用写配置

插件自带默认配置，装完重启 DSH 即可：

| 项 | 默认值 |
|---|---|
| 端口 | `8787` |
| 密钥 | `123456` |
| 监听地址 | `127.0.0.1` |

验证：

```bash
curl http://127.0.0.1:8787/api-gateway -H "Authorization: Bearer 123456"
```

编码代理那边填同样的密钥：

```bash
export ANTHROPIC_AUTH_TOKEN="123456"    # Claude Code
export OPENAI_API_KEY="123456"          # Codex / OpenCode
```

### 想改端口或密钥

**方式一：图形界面（推荐）**

**插件页 → 找到 API Gateway → 点开详情**，页面上直接有配置表单：端口、密钥、监听地址、启用开关。

改完点「保存」即刻写入 profile，重启 DSH 生效。字段旁的「已修改」标记表示该项覆盖了默认值；点「恢复默认」可以清掉所有覆盖。

> 表单只有在 Web 界面里才有。如果你用的是纯命令行 profile，用下面方式二。

**方式二：编辑配置文件**

改 profile 的 `cordis.patch.yml`，追加一段覆盖：

```yaml
- id: dsh-api-gateway
  name: '@flashkong/dsh-api-gateway'
  config:
    port: 9000
    apiKey: 换成你自己的随机字符串
```

> **`123456` 是占位符，不是密钥。** 它写在 README 里，任何人都知道。
> 仅本机使用（`127.0.0.1`）时够用；一旦改成局域网地址，**必须**换掉，
> 否则同网段任何人都能用你的模型额度。插件启动时会检测这个组合并告警。

### 命令行与脚本安装

不想用图形界面的话：

```bash
# 直接装本地目录
node scripts/install.mjs --profile desktop --spec "file:E:\Code\DSH通用接口\dsh-api-gateway"

# 或装 npm 上的版本
node scripts/install.mjs --profile desktop

# 或从 tarball
pnpm pack
node scripts/install.mjs --profile desktop --spec "./flashkong-dsh-api-gateway-1.0.0.tgz"
```

`scripts/install.mjs` 会做三件事：解析 profile 目录、处理 pnpm 供应链新鲜度检查、调用 `dsh plugin add`。

### 刚发布的版本装不上？

pnpm 默认拒绝安装 24 小时内发布的包（`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`）。这是供应链安全策略，不是插件问题。

用 `scripts/install.mjs` 装会自动加白名单；手动装的话，在 profile 的 `pnpm-workspace.yaml` 里加一行：

```yaml
minimumReleaseAgeExclude:
  - '@flashkong/dsh-api-gateway@1.0.0'
```

只对这一个版本生效，不会放开整个 registry。

---

## 配置

**最小配置只需要端口：**

```yaml
- id: dsh-api-gateway
  name: '@flashkong/dsh-api-gateway'
  config:
    port: 8787
```

密钥不用配。默认是 `123456`，编码代理那边填这个就行：

```bash
export ANTHROPIC_AUTH_TOKEN="123456"    # Claude Code
export OPENAI_API_KEY="123456"          # Codex / OpenCode
```

> **`123456` 是占位符，不是密钥。** 它写在 README 里，任何人都知道。
> 仅本机使用（`host: 127.0.0.1`）时够用；一旦监听非 loopback 地址，**必须**换成真正的随机密钥，
> 否则同网段任何人都能用你的模型额度。

换密钥：

```yaml
- id: dsh-api-gateway
  name: '@flashkong/dsh-api-gateway'
  config:
    port: 8787
    apiKey: 换成你自己的随机字符串
```

<details>
<summary><b>完整配置项</b></summary>

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启动监听 |
| `host` | `127.0.0.1` | 监听地址，必须是具体 IP 字面量（不能写 `0.0.0.0`） |
| `port` | `8787` | 监听端口；`0` 由系统分配 |
| `portFallback` | `true` | 端口被占用时自动换空闲端口 |
| `apiKey` | `'123456'` | 共享密钥，请求带 `Authorization: Bearer …` 或 `x-api-key`。设为 `''` 则完全不校验 |
| `allowAnonymous` | `false` | 配了 `apiKey` 时是否仍放行无凭据请求 |
| `exposeProviders` | `[]` | 只暴露这些供应商；空表示全部 |
| `hideProviders` | `[]` | 排除这些供应商 |
| `modelNaming` | `provider-slash` | 输出 `provider/model` 或裸模型名 |
| `defaultProvider` | `''` | 裸模型名命中多个供应商时的默认归属 |
| `maxBodyBytes` | `8388608` | 请求体上限 |
| `heartbeatMs` | `15000` | SSE 心跳间隔；`0` 关闭 |
| `catalogTtlMs` | `30000` | 模型目录缓存时间 |
| `requestTimeoutMs` | `600000` | 单次调用上限 |

</details>

---

## 使用

### 先看看有什么模型

```bash
curl http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer 123456"
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "trae/deepseek-v4.1-flash",
      "object": "model",
      "owned_by": "trae",
      "context_window": 300000
    },
    {
      "id": "workbuddy/glm-5.3",
      "object": "model",
      "owned_by": "workbuddy",
      "context_window": 1000000
    },
    {
      "id": "qoder/qmodel_latest",
      "object": "model",
      "owned_by": "qoder",
      "context_window": 200000
    },
    {
      "id": "qoder/gfmodel",
      "object": "model",
      "owned_by": "qoder",
      "context_window": 200000
    }
  ]
}
```

模型 id 的格式是 `供应商/模型名`。同一个模型可能被多个供应商提供（比如 `glm-5.3` 在 trae 和 workbuddy 都有），用全名就能明确指定要哪个。

### Claude Code

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="123456"

# 用 Trae 的模型
claude -p "看看当前目录有什么" --model "trae/deepseek-v4.1-flash"

# 或换 WorkBuddy 的
claude -p "重构这个函数" --model "workbuddy/glm-5.3"

# 或换 Qoder 的
claude -p "解释这段代码" --model "qoder/qmodel_latest"
```

想让它成为默认，写进 `~/.claude/settings.json`：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_AUTH_TOKEN": "123456"
  }
}
```

> Claude Code 对不认识的模型名会提示「assume a context window of 1m tokens」。这是它的本地告警，不影响调用。

### Codex

`~/.codex/config.toml`：

```toml
model = "trae/deepseek-v4.1-flash"
model_provider = "dshgw"

[model_providers.dshgw]
name = "DSH API Gateway"
base_url = "http://127.0.0.1:8787/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
```

```bash
export OPENAI_API_KEY="123456"
codex exec "读一下 hello.txt"
```

### OpenCode

`~/.config/opencode/opencode.json`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "dshgw": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "DSH API Gateway",
      "options": {
        "baseURL": "http://127.0.0.1:8787/v1",
        "apiKey": "123456"
      },
      "models": {
        "trae/deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash (Trae)" },
        "workbuddy/glm-5.3": { "name": "GLM-5.3 (WorkBuddy)" },
        "qoder/qmodel_latest": { "name": "Qwen4-Max (Qoder)" },
        "qoder/gfmodel": { "name": "GLM-5.3-Flash (Qoder)" }
      }
    }
  },
  "model": "dshgw/trae/deepseek-v4.1-flash"
}
```

`models` 里列出的模型会出现在 OpenCode 的模型选择器里，可以随时切换。

```bash
opencode run "读一下 hello.txt"
opencode run "重构这个函数" --model "dshgw/workbuddy/glm-5.3"
```

### 其他客户端

任何认 Anthropic 或 OpenAI 协议的工具都能接，改 `baseURL` 指向网关即可：

| 客户端 | 协议 | baseURL |
|---|---|---|
| Cline / Roo Code | OpenAI | `http://127.0.0.1:8787/v1` |
| Continue | OpenAI | `http://127.0.0.1:8787/v1` |
| Aider | OpenAI | `http://127.0.0.1:8787/v1` |
| 任何 Anthropic SDK | Anthropic | `http://127.0.0.1:8787` |

### Claude Desktop（桌面版）

桌面版和命令行版**配置互相独立**。CLI 里设了 `ANTHROPIC_BASE_URL` 不代表桌面版生效 —— 桌面版要用它自带的「第三方推理」窗口。

#### 第一步：打开配置窗口

这个菜单默认隐藏，需要先开开发者模式：

- **Windows**：登录界面左上角 `☰` → Help → Troubleshooting → Enable Developer Mode
- **macOS**：菜单栏 Help → Troubleshooting → Enable Developer Mode

然后 `Developer → Configure Third-Party Inference…`

#### 第二步：生成配置文件

```bash
cd dsh-api-gateway
node scripts/claude-desktop-config.mjs > claude-desktop.json
```

只要某个供应商：

```bash
node scripts/claude-desktop-config.mjs trae > claude-desktop.json
node scripts/claude-desktop-config.mjs qoder > claude-desktop.json
```

换端口或密钥：

```bash
node scripts/claude-desktop-config.mjs --base http://127.0.0.1:9000 --key 你的密钥 > claude-desktop.json
```

命令会同时在终端打印对照表，告诉你每个别名对应哪个模型：

```
alias → model
──────────────────────────────────────────────────────────
claude-gw-155fa02c  Trae · GLM 5.3            trae/glm-5.3
claude-gw-1cabe4d2  Trae · DeepSeek v4.1 Flash trae/deepseek-v4.1-flash
```

#### 第三步：导入

配置窗口右上角 **Default ⌄** → **Import configuration…** → 选 `claude-desktop.json` → **Apply Changes** → **Relaunch now**

选择器里看到的是可读名字（`Trae · GLM 5.3`），不是那串 `claude-gw-` 前缀。

#### 为什么要生成而不是手填

桌面版对模型 ID 有两条硬性校验，都在客户端侧，网关改不了：

1. ID 必须含 `claude`、`anthropic`、`sonnet`、`opus`、`haiku` 之一
2. ID **不能**含第三方品牌词 —— `deepseek`、`glm`、`qwen`、`gpt`、`kimi`、`llama` 等约三十个

所以 `trae/glm-5.3` 会被拒绝（两条都不满足），`claude-gw-trae--glm-5.3` 也会被拒绝（满足第一条，但含 `glm` 触发第二条）。

脚本生成的是哈希别名 `claude-gw-155fa02c`，不含任何品牌词。网关会把它映射回真实模型，其他客户端不受影响 —— 它们看到的仍是 `trae/glm-5.3`。

#### 手动填写的话

如果不想导入文件，在配置窗口的 **Model list** 里逐个添加，每张卡片填：

| 字段 | 填什么 |
|---|---|
| **Model ID** | 用脚本打印的 `claude-gw-xxxxxxxx` |
| **Display name** | 随便写，比如 `Trae · GLM 5.3` |
| **Offer 1M-context variant** | 上下文超 200K 的模型打开 |
| **Tier alias** | 留空 |
| **Claude model behind this ID** | 留空 |
| **Max effort** | 留空 |

`Display name` 是唯一不受校验的字段，也是你在选择器里看到的内容。

#### 常见报错

| 报错 | 原因 |
|---|---|
| `Doesn't look like an Anthropic model` | Model ID 含第三方品牌词，或没含 Anthropic 关键词 —— 用脚本生成的别名 |
| `Invalid: Model list` | 列表里至少有一条不合法，展开每张卡片看哪个有 ⚠ |
| 选模型后 404 | 网关跑的是旧代码，重启 DSH |
| 选模型后 401 | 密钥不对，检查 `inferenceGatewayApiKey` |
| 连接测试失败 | base URL 带了 `/v1`，应该是裸地址 |

---

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/v1/models` | 模型列表（OpenAI 格式） |
| `POST` | `/v1/messages` | Anthropic Messages，支持流式 |
| `POST` | `/v1/messages/count_tokens` | Anthropic token 估算 |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions，支持流式 |
| `POST` | `/v1/responses` | OpenAI Responses，支持流式 |
| `GET` | `/api-gateway` | 健康检查与自述 |

<details>
<summary><b>各协议细节</b></summary>

**Anthropic Messages**

- `thinking` 块映射为推理内容，`budget_tokens` 折算成供应商的推理强度档位
- `tool_use` 块按块索引并发流式输出；工具名到达前参数先暂存，避免客户端收到无法执行的空名调用
- `stop_reason` 取 `end_turn` / `tool_use` / `max_tokens`；失败时发 `error` 事件，不谎报 `end_turn`

**OpenAI Chat Completions**

- `tool_calls[].index` 按请求从 0 重新编号。上游块索引与 reasoning/text 共享，思考型模型的第一个工具调用常常是 index 2+，按索引累积的客户端会拿到带洞的数组
- 被长度截断切坏 JSON 的调用不以 `tool_calls` 上报，`finish_reason` 跟随真正存活的调用
- 推理内容走 `reasoning_content`

**OpenAI Responses**

- `instructions` 映射为 system 提示，`max_output_tokens` 映射为生成长度上限
- 输入接受字符串、消息数组、Codex 的 item 列表（`function_call` / `function_call_output` 交错）
- 每个 item 按宣告顺序分配 `output_index`，文本与工具调用混合时不互相顶位
- 失败发 `response.failed`，不会留一个空 200

**通用**

- 图片输入：base64 通过 DSH 附件服务落盘后转发
- 工具结果回传：三套协议都支持多轮工具循环
- 上游错误状态码透传（401 就是 401，不会被包成 502）

</details>

---

## 验证

包内自带真实调用自检：

```bash
node scripts/verify.mjs --base http://127.0.0.1:8787 --key 123456
```

覆盖 14 项：模型发现、三套协议的非流式与流式、工具调用、工具结果回传、图片输入、错误面。

```
PASS  GET /api-gateway              providers=5
PASS  GET /v1/models                4 model(s)
PASS  /v1/messages (non-stream)     stop=end_turn
PASS  /v1/messages (stream)         events=6
PASS  /v1/messages (tool call)      get_weather {"city":"Beijing"}
PASS  /v1/messages (tool roundtrip)
PASS  /v1/chat/completions (non-stream)
PASS  /v1/chat/completions (stream + tool)
PASS  /v1/responses (non-stream)
PASS  /v1/responses (stream + function call)
PASS  /v1/messages (image input)
PASS  unknown model -> 404
PASS  bad key -> 401
PASS  unknown route -> 404

all checks passed
```

---

## 故障排查

<details>
<summary><b>连不上 / ECONNREFUSED</b></summary>

DSH 没开，或网关 `enabled: false`，或端口被占。网关随 DSH 一起启动和退出。
</details>

<details>
<summary><b>模型列表是空的</b></summary>

没有供应商路由注册。检查：

1. 连接器插件（`dsh-connect-trae`、`dsh-connect-workbuddy`、`@dmh2002/dsh-connect-qoder` 等）是否在 profile 的 `bundles` 里
2. 连接器是否已登录（Trae / WorkBuddy 走桌面端登录，Qoder 走 PAT）
3. `GET /api-gateway` 返回的 `providers` 数组有什么 —— 路由在但模型空，说明该连接器未配置凭据
</details>

<details>
<summary><b>401 authentication_error</b></summary>

上游凭据问题，不是网关拒绝。常见情形：

- **WorkBuddy**：桌面端登录态过期，重新登录
- **Qoder 国内版**：PAT 未填或失效，在插件设置卡片里重填
- **Qoder 国际版**（`qoder-global`）：国内版和国际版是**两套独立 PAT**。只填国内版时，`qoder-global` 的模型能列出但调不通，报 `401 未配置 Qoder PAT`
- **Trae 企业版**：租户额度耗尽，或凭据不属于 `tob_online` 租户

网关会如实透传上游状态码，所以 401 就是 401，不会被包成 502。
</details>

<details>
<summary><b>Qoder 图片识别不了</b></summary>

这是 qoder 插件侧的已知限制，不是网关问题。

qoder 只在 `listModels()` 里声明了 `inputModalities`，没在 `resolveModel()` 里声明。DSH 的图片降级判断读的是后者，所以部分模型的图片会在进入 adapter 前被换成文本占位符。

**换用 `qoder/gfmodel` 或 `qoder/dfmodel`** —— 这两个模型声明完整，实测能正确识别图片。
</details>

<details>
<summary><b>404 model not offered</b></summary>

模型名不在目录里。用 `GET /v1/models` 返回的 `id` 原样传。

如果裸模型名（如 `glm-5.3`）同时被多个供应商提供，会提示有歧义 —— 用 `provider/model` 全名，或设 `defaultProvider`。
</details>

<details>
<summary><b>刚发布的版本装不上</b></summary>

见 [安装](#刚发布的版本装不上)。
</details>

<details>
<summary><b>Claude Code 提示未知模型的上下文窗口</b></summary>

本地告警，不影响调用。想消除就在 `~/.claude/settings.json` 里声明该模型的窗口大小。
</details>

---

## 设计说明

<details>
<summary><b>为什么不做成独立服务</b></summary>

可以做成独立进程，但那需要它自己持有凭据 —— 而凭据正是连接器插件管理的。复制一份出来意味着：账号轮换要同步两处、积分归属说不清、登录态失效要单独处理。

所以网关选择寄生在 DSH 里，只读不写。代价是生命周期绑定，收益是永远不会跟连接器状态不一致。
</details>

<details>
<summary><b>为什么不注册 adapter</b></summary>

注册 adapter 意味着要跟连接器抢同一个 provider 名字。DSH 的注册表对重名是 all-or-nothing 抛错的 —— 谁先注册谁赢，另一个插件直接挂掉。

网关只读 `ctx.llm.listProviders()` 和 `listModels()`，永远不写，所以可以跟任意数量的连接器共存。
</details>

<details>
<summary><b>模块结构</b></summary>

| 文件 | 职责 |
|---|---|
| `lib/index.js` | 插件入口、监听器、路由分发、鉴权、`llm` 接口自检 |
| `lib/config.js` | Schemastery 配置 schema |
| `lib/catalog.js` | 读注册表、缓存目录、解析 `provider/model` |
| `lib/runner.js` | 唯一一处把 wire 请求变成 `ctx.llm.stream` 调用 |
| `lib/messages.js` | 三套 wire 的消息投影、工具配对修复 |
| `lib/anthropic.js` | Anthropic 请求解析、SSE 渲染、token 估算 |
| `lib/openai.js` | Chat 与 Responses 请求解析、用量换算 |
| `lib/endpoints/*.js` | 三个端点的响应生命周期 |
| `lib/wire.js` | HTTP、SSE、鉴权、错误信封、状态码映射 |
</details>

<details>
<summary><b>版本兼容</b></summary>

`engines.dsh` 声明为 `>=0.2.0-0 <0.3.0-0`。插件启动时还会检查 `ctx.llm` 的接口形状（`stream`、`listProviders`、`listModels`、`resolveModelInfo`），缺失会直接报错并说明缺哪个，而不是让每个请求都返回一个看不懂的 500。
</details>

---

## 相关

**DSH 与模型连接器**

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae) — Trae 国内版 / 企业版 / 国际版
- [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) — WorkBuddy 国内版 / 国际版
- [dsh-connect-qoder](https://github.com/dingminhua/dsh-connect-qoder) — Qoder 国内版 / 国际版

**编码代理**

- [Claude Code](https://claude.com/claude-code)
- [Codex](https://github.com/openai/codex)
- [OpenCode](https://opencode.ai)

## 许可证与免责

本项目以 [MIT 许可证](LICENSE) 发布。

**使用前请阅读 [DISCLAIMER.md](DISCLAIMER.md)**，其中说明了责任限制、使用者义务、
商标归属和架构限制。要点：

- 软件按「原样」提供，不附带任何担保；作者不对使用后果承担责任
- 本插件**不提供任何模型服务**，只是转发 DSH 里已有的模型路由
- 你需自行确保使用方式符合上游服务条款和当地法律法规
- 「Anthropic」「OpenAI」「Claude」「Codex」等是各自所有者的商标，本项目与其
  **无隶属、赞助或背书关系**，名称仅用于说明协议兼容性
- 网关随 DSH 进程生命周期，DSH 退出即停止服务

其他文档：

- [技术文档](docs/TECHNICAL.md) —— 架构约束、协议映射规则、实测记录
- [发布指南](docs/PUBLISHING.md) —— 发布到 npm、托管市场索引、后续版本流程
- [安全策略](SECURITY.md) —— 安全模型、网络暴露建议、漏洞报告方式
- [贡献指南](CONTRIBUTING.md) —— 开发环境、代码约定、提交流程
- [更新日志](CHANGELOG.md)
