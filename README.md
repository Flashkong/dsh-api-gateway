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



## 安装

两种方式，任选一种。

### 方式一：插件市场搜索安装

1. 打开 DSH → **插件** → **添加插件**
2. 输入 `https://github.com/Flashkong/dsh-api-gateway.git`
3. 确认安装，重启 DSH

### 方式二：克隆到本地安装

```bash
git clone https://github.com/Flashkong/dsh-api-gateway.git
```

然后：

1. 打开 DSH → **插件** → **添加插件**
2. 粘贴克隆下来的目录完整路径，例如 `E:\Code\dsh-api-gateway`
3. 确认安装，重启 DSH

> **安装失败提示「版本太新」？** pnpm 默认拒绝安装 24 小时内发布的包，这是供应链安全策略。在 profile 的 `pnpm-workspace.yaml` 里加一行 `minimumReleaseAgeExclude: ['@flashkong/dsh-api-gateway@1.0.0']` 即可，只对这一个版本生效。

---

## 配置和使用

插件自带默认配置，装完重启 DSH 就能用：

| 项 | 默认值 |
|---|---|
| 端口 | `8787` |
| 密钥 | `123456` |
| 监听地址 | `127.0.0.1`（仅本机） |

### 第一步：确认网关在跑

浏览器打开 **http://127.0.0.1:8787**

能看到网关状态、接入地址、供应商列表和全部模型，就说明一切正常。

### 第二步：接上你的编码代理

**Claude Code**

设两个环境变量，然后正常启动 `claude`：

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="123456"
```

Windows PowerShell 用 `$env:` 语法：

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_AUTH_TOKEN = "123456"
```

启动后 Claude Code 的所有请求都会走网关。换模型用 `--model`：

```bash
claude --model "trae/glm-5.3"
claude --model "workbuddy/deepseek-v4.1-flash"
```

想固定下来，把这两行写进 shell 配置文件（`~/.bashrc`、`~/.zshrc`，或 PowerShell 的 `$PROFILE`）。

**Codex / OpenCode**

```bash
export OPENAI_BASE_URL="http://127.0.0.1:8787/v1"
export OPENAI_API_KEY="123456"
```

**其他工具**（Cline、Continue、Aider、任何 SDK）

| 协议 | baseURL | 密钥 |
|---|---|---|
| Anthropic | `http://127.0.0.1:8787` | `123456` |
| OpenAI | `http://127.0.0.1:8787/v1` | `123456` |

**Claude Desktop（桌面版）**

桌面版和命令行版配置互相独立 —— 在终端里设了环境变量，桌面版不会生效。桌面版要用它自带的「第三方推理」窗口导入一份配置文件。

**1. 生成配置文件**

在插件目录下运行：

```bash
node scripts/claude-desktop-config.mjs > claude-desktop.json
```

终端会同时打印对照表，告诉你每个别名对应哪个模型。

**2. 打开开发者模式**

- **Windows**：登录界面左上角 `☰` → Help → Troubleshooting → Enable Developer Mode
- **macOS**：菜单栏 Help → Troubleshooting → Enable Developer Mode

**3. 导入配置**

`Developer → Configure Third-Party Inference…` → 右上角 **Default ⌄** → **Import configuration…** → 选刚才生成的 `claude-desktop.json` → **Apply Changes** → **Relaunch now**

重启后在模型选择器里就能看到 Trae、Qoder、WorkBuddy 的模型，显示的是可读名字。

> 桌面版对模型 ID 有客户端侧的校验（必须像 Anthropic 模型名，且不能含第三方品牌词），所以生成的是别名。网关会把它映射回真实模型，其他客户端不受影响。

### 第三步：选模型

模型 id 的格式是 `供应商/模型名`，比如 `trae/glm-5.3`、`workbuddy/deepseek-v4.1-flash`。

完整列表在网关主页上能看到。同一个模型可能被多个供应商提供，用全名就能明确指定。

### 改端口或密钥

打开 **设置 → API 网关**，图形界面里直接改。页面上能看到当前密钥，也能直接编辑。改完点「保存」，重启 DSH 生效。

> **`123456` 是占位符，不是密钥。** 它写在 README 里，任何人都知道。
> 仅本机使用时够用；一旦改成局域网地址，**必须**换掉，否则同网段任何人都能用你的模型额度。

---

## 免责声明

本项目是**本地开发工具**，不是生产级 API 网关。使用前请了解：

**关于账号。** 网关转发的是你自己已登录的账号。请遵守各模型供应商的服务条款。本项目不绕过任何计费或权限机制，只是把已有访问能力换个协议暴露出来。

**关于安全。** 默认配置只监听 `127.0.0.1`，外部访问不到。如果你改成局域网或公网地址，请务必更换默认密钥 —— 否则同网段任何人都能使用你的模型额度。网关会检测「默认密钥 + 非本机监听」这个组合并在启动时告警。

**关于稳定性。** 本项目依赖 DSH 的内部接口（`ctx.llm`），DSH 大版本升级可能影响兼容性。插件声明了 `engines.dsh` 范围，装错版本会提前报错而不是运行时崩溃。

**关于数据。** 网关不记录请求内容，不落盘对话数据。你的提示词和模型回复只在你的机器和上游供应商之间传输。

**关于责任。** 本项目按 MIT 协议「原样」提供，不附带任何担保。使用产生的任何后果由使用者承担。

完整条款见 [LICENSE](LICENSE)，安全策略见 [SECURITY.md](SECURITY.md)。

---

## 延伸阅读

| 文档 | 内容 |
|---|---|
| [技术文档](docs/TECHNICAL.md) | 架构设计、协议映射细节、Claude Desktop 完整配置流程 |
| [发布指南](docs/PUBLISHING.md) | 如何发布到 npm 和插件市场 |
| [变更日志](CHANGELOG.md) | 版本历史 |
| [贡献指南](CONTRIBUTING.md) | 开发环境、代码风格、提交规范 |

### 致谢

本项目参考了以下实现：

- [DSH 官方 LLM Service 接口](https://github.com/deepseek-ai/deepseek-harness) —— `ctx.llm` 的契约定义
- [crackerghost/DSH-GOD](https://github.com/crackerghost/DSH-GOD) —— 网关分层思路
- [dingminhua/dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae)、[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) —— 连接器插件的设置页实现模式

特别感谢上述连接器插件：网关不重复实现登录和认证，直接复用它们注册到 DSH 的模型路由，因此它们的更新会自动反映到网关里。

---

## 许可证

[MIT](LICENSE) © Flashkong
