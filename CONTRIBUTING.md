# 贡献指南

感谢你考虑为 `@flashkong/dsh-api-gateway` 做出贡献。

---

## 开始之前

请先阅读 [DISCLAIMER.md](DISCLAIMER.md)。提交贡献即表示你同意本项目的
MIT 许可证和免责声明条款。

---

## 报告问题

开 Issue 前请先：

1. 搜索已有 Issue，避免重复
2. 运行自检脚本，确认不是环境问题：

```bash
node scripts/verify.mjs --base http://127.0.0.1:8787 --key 你的密钥
```

**Issue 中请包含**：

- DSH 版本（`dsh --version`）
- 插件版本（`package.json` 里的 `version`）
- 操作系统与 Node 版本
- 相关连接器插件及其版本
- 自检脚本的完整输出
- 复现步骤

**请勿在 Issue 中粘贴**：API Key、完整凭据文件、含 token 的日志。

---

## 提交代码

### 1. 分支与提交

```bash
git checkout -b fix/streaming-tool-index
git commit -m "fix: renumber tool_calls index per request"
```

提交信息用 [Conventional Commits](https://www.conventionalcommits.org/) 格式：

| 前缀 | 用途 |
|---|---|
| `feat:` | 新功能 |
| `fix:` | 缺陷修复 |
| `docs:` | 文档 |
| `refactor:` | 重构（不改行为） |
| `test:` | 测试 |
| `chore:` | 构建、依赖、杂项 |

### 2. 代码约定

本项目**不使用构建步骤**，`lib/*.js` 是直接运行的 ESM 源码。

- 纯 ESM，`import` / `export`，不用 CommonJS
- 用 2 空格缩进，不用分号
- 单引号字符串
- 所有导出函数写 JSDoc（`@param` / `@returns`）
- 注释解释**为什么**，不解释**是什么**

现有代码风格就是规范，改动前先读相邻文件。

### 3. 结构约定

改动请落在正确的层：

| 层 | 文件 | 职责 |
|---|---|---|
| 入口 | `lib/index.js` | 监听、路由、鉴权、生命周期 |
| 配置 | `lib/config.js` | Schemastery schema |
| 目录 | `lib/catalog.js` | 读注册表、缓存、模型名解析 |
| 桥接 | `lib/runner.js` | 唯一调用 `ctx.llm.stream` 的地方 |
| 投影 | `lib/messages.js` | 三套 wire 的消息转换 |
| 编解码 | `lib/anthropic.js`、`lib/openai.js` | 协议解析与渲染 |
| 端点 | `lib/endpoints/*.js` | 响应生命周期 |
| 基础 | `lib/wire.js` | HTTP、SSE、错误信封 |

**关键约束**：不要把 `ctx.llm.stream` 的调用散到端点里。所有模型调用必须经过
`runner.js`，否则「哪个 provider 跑」这个决定会出现多处，难以维护。

### 4. 必须验证

提交前跑完：

```bash
# 语法
node --check lib/index.js
find lib -name '*.js' -exec node --check {} \;

# 真实调用自检（需要 DSH 正在运行）
node scripts/verify.mjs --base http://127.0.0.1:8787 --key 你的密钥
```

自检必须 **14 项全绿**。如果某项因环境原因跳过，在 PR 里说明。

### 5. 协议改动的额外要求

改动任何 wire 渲染逻辑时，请额外说明：

- 哪套协议的哪个字段受影响
- 参考的规范文档链接
- 哪些客户端会受影响
- 手工验证的请求/响应样本

协议兼容性比代码优雅重要。宁可多写几行兼容代码，也不要破坏一个客户端的解析。

---

## 测试环境搭建

不需要污染你的主 profile。用一个独立的测试 profile：

```bash
# 1. 建目录
export DSH_HOME=~/.dsh-test
mkdir -p $DSH_HOME/profiles/gwtest/node_modules

# 2. 从现有 profile 借依赖
ln -s ~/.dsh/profiles/desktop/node_modules/@deepseek-ai $DSH_HOME/profiles/gwtest/node_modules/@deepseek-ai
ln -s ~/.dsh/profiles/desktop/node_modules/dsh-connect-trae $DSH_HOME/profiles/gwtest/node_modules/dsh-connect-trae

# 3. 链接插件源码
ln -s /path/to/@flashkong/dsh-api-gateway $DSH_HOME/profiles/gwtest/node_modules/@flashkong/dsh-api-gateway

# 4. 写 profile 清单和 patch
# ...（参考 docs/TECHNICAL.md）

# 5. 启动
dsh --profile gwtest --port 8792 --no-open
```

Windows 用 `mklink /J` 代替 `ln -s`。

---

## 文档

- `README.md` —— 面向用户。改功能必须同步改这里。
- `docs/TECHNICAL.md` —— 技术参考。改实现细节时更新对应章节。
- `DISCLAIMER.md` —— 免责声明。涉及责任边界的变化才需要改。

文档里的代码块必须能直接复制运行。写完自己试一遍。

---

## 不要做的事

- **不要**提交 `node_modules/`、`.dsh-home/`、`.pnpm-store/`
- **不要**提交任何真实凭据、token、账号 ID
- **不要**注册 `llm` adapter（会与连接器插件冲突，见 TECHNICAL.md §1.2）
- **不要**修改连接器插件的代码来适配本插件
- **不要**在代码里硬编码端口、密钥、模型名
- **不要**为了让测试通过而放宽 `scripts/verify.mjs` 的断言

---

## 许可证

提交贡献即表示你同意以 [MIT 许可证](LICENSE) 授权你的贡献。
