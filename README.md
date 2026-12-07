# @flashkong/dsh-api-gateway

把 DSH 里已登录的模型，变成任何编码代理都能用的标准 API。

---

## 这是什么

你在 DSH 里装了连接器插件之后，Trae、WorkBuddy、Qoder 的模型都能用了 —— 但只在 DSH 里面能用。

想用 Claude Code 写代码、用 Codex 跑任务、用 OpenCode 重构？它们只认 Anthropic 或 OpenAI 的标准 API，拿不到 DSH 里的模型。

**这个插件补上那一环。** 它把 DSH 已注册的全部模型，翻译成三套标准协议暴露出来：

```
DSH 里的模型  →  API 网关  →  Claude Code / Codex / OpenCode / Claude Desktop
```

### 三个好处

**不用再登录一次。** 网关借用的正是 DSH 里已登录的账号。你在 DSH 里能用的模型，接上网关就能用，不需要在任何代理里重新配 API Key、重新充值。

**一个网关，所有模型。** 装上几个连接器，网关就自动汇总几个供应商的模型。换模型只改一个参数，不用换客户端配置。

**协议齐全。** Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 三套都支持，流式输出、工具调用、多轮对话、图片输入都在。主流编码代理开箱即用。

### 为什么这么设计

**为什么跑在 DSH 里？** 因为模型凭证在 DSH 里。独立进程拿不到那些登录态，除非你把每个账号的 token 复制出来 —— 那样既麻烦又容易失效。所以网关做成 DSH 插件，DSH 开着它就活着。

**为什么默认只监听本机？** 这是你个人电脑上的服务，默认 `127.0.0.1` 意味着外部访问不到。要用在局域网，改监听地址前先把默认密钥换掉。

**为什么有设置界面？** 端口、密钥这些是你自己的事，不该让你去翻配置文件。装完打开设置就能改。

---

## 安装

三种方式，任选一种。**都不需要发布到 npm。**

### 方式一：本地目录（推荐）

如果你已经把仓库克隆到本地：

1. 打开 DSH → **插件** → **添加插件**
2. 粘贴插件目录的完整路径，例如 `E:\Code\DSH通用接口\dsh-api-gateway`
3. 确认安装，重启 DSH

### 方式二：GitHub 仓库地址

1. 打开 DSH → **插件** → **添加插件**
2. 粘贴仓库地址，例如 `https://github.com/你的用户名/dsh-api-gateway`
3. 确认安装，重启 DSH

### 方式三：npm 包名

发布到 npm 之后可用：

1. 打开 DSH → **插件** → **添加插件**
2. 输入 `@flashkong/dsh-api-gateway`
3. 确认安装，重启 DSH

> **刚发布的版本装不上？** pnpm 默认拒绝安装 24 小时内发布的包，这是供应链安全策略。在 profile 的 `pnpm-workspace.yaml` 里加一行 `minimumReleaseAgeExclude: ['@flashkong/dsh-api-gateway@1.0.0']` 即可，只对这一个版本生效。

### 装完就能用

插件自带默认配置，装完重启 DSH 即可：

| 项 | 默认值 |
|---|---|
| 端口 | `8787` |
| 密钥 | `123456` |
| 监听地址 | `127.0.0.1`（仅本机） |

**不用写任何配置文件。**

---

## 配置和使用

### 第一步：确认网关在跑

浏览器打开 **http://127.0.0.1:8787**

能看到网关状态、接入地址、供应商列表和全部模型，就说明一切正常。

### 第二步：接上你的编码代理

**Claude Code**

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="123456"
```

**Codex / OpenCode**

```bash
export OPENAI_BASE_URL="http://127.0.0.1:8787/v1"
export OPENAI_API_KEY="123456"
```

**其他工具**（Cline、Continue、Aider、任何 SDK）

| 协议 | baseURL |
|---|---|
| Anthropic | `http://127.0.0.1:8787` |
| OpenAI | `http://127.0.0.1:8787/v1` |

密钥填 `123456`。

**Claude Desktop（桌面版）**

桌面版的配置和命令行版互相独立，要用它自带的「第三方推理」窗口，并且需要先生成一份配置文件。详细步骤见 [技术文档](docs/TECHNICAL.md#claude-desktop-桌面版)。

### 第三步：选模型

模型 id 的格式是 `供应商/模型名`，比如 `trae/glm-5.3`、`workbuddy/deepseek-v4.1-flash`。

完整列表在网关主页上能看到。同一个模型可能被多个供应商提供，用全名就能明确指定。

### 想改端口或密钥

打开 **设置 → API 网关**，图形界面里直接改。改完点「保存」，重启 DSH 生效。

> **`123456` 是占位符，不是密钥。** 它写在 README 里，任何人都知道。
> 仅本机使用时够用；一旦改成局域网地址，**必须**换掉，否则同网段任何人都能用你的模型额度。

### 一个必须知道的前提

**网关跑在 DSH 进程里。DSH 关掉，网关就消失。**

因为它借用的正是 DSH 里已登录的模型供应商，而那些供应商只存在于 DSH 运行时。所以：

```
DSH 开着 → 连接器已登录 → 网关可用 → 编码代理可用
```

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

### 技术文档

| 文档 | 内容 |
|---|---|
| [技术文档](docs/TECHNICAL.md) | 架构设计、协议映射细节、实测数据、Claude Desktop 完整配置流程 |
| [发布指南](docs/PUBLISHING.md) | 如何发布到 npm 和插件市场 |
| [变更日志](CHANGELOG.md) | 版本历史 |
| [贡献指南](CONTRIBUTING.md) | 开发环境、代码风格、提交规范 |

### 支持的供应商

DSH 里装了哪个连接器，网关就自动支持哪个。已实测：

| 供应商 | 说明 |
|---|---|
| **DeepSeek 官方** | DSH 内置 |
| **Trae** | 国内版与国际版 |
| **Qoder** | 国内版与国际版 |
| **WorkBuddy** | 国内版与国际版 |

供应商的模型列表由插件实时读取，装新连接器后无需改网关配置。

### 致谢

本项目参考了以下实现：

- [DSH 官方 LLM Service 接口](https://github.com/deepseek-ai/dsh) —— `ctx.llm` 的契约定义
- [crackerghost/DSH-GOD](https://github.com/crackerghost/DSH-GOD) —— 网关分层思路
- [dingminhua/dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae)、[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) —— 连接器插件的设置页实现模式

特别感谢上述连接器插件：网关不重复实现登录和认证，直接复用它们注册到 DSH 的模型路由，因此它们的更新会自动反映到网关里。

---

## 许可证

[MIT](LICENSE) © flashkong
