# 发布指南

把插件发布到 npm，让用户能用包名安装。

> **本地自用不需要看这份文档。**
> DSH 插件页的「添加插件」框直接粘贴本地目录路径就能装，无需发布。

---

## 先分清两件事

DSH 有两个不同的入口，很多人会混淆：

| 入口 | 位置 | 输入什么 | 需要索引吗 |
|---|---|---|---|
| **添加插件** | 插件页 → 安装第三方插件 | 本地路径 / npm 包名 / Git 地址 | ❌ 不需要 |
| **发现** | 插件页 → 发现 | 浏览索引源里的插件 | ✅ 需要 |

**发布到 npm 只服务于第一个入口。** 用户在「添加插件」框里输 `@flashkong/dsh-api-gateway` 就能装，索引完全用不上。

索引（本文步骤五、六）是**可选的**，只在你希望插件出现在「发现」浏览页时才需要。

---

## 前置条件

| 需要 | 说明 |
|---|---|
| npm 账号 | <https://www.npmjs.com/signup> 免费注册 |
| 包名 | 已定为 `@flashkong/dsh-api-gateway`（npm 上裸名 `dsh-api-gateway` 已被他人占用） |
| GitHub 账号 | 仅步骤四（托管源码）和可选步骤（托管索引）需要 |

---

## 步骤一：登录 npm

```bash
npm login
```

验证：

```bash
npm whoami
```

> 如果本机 `npm` 坏了（`Cannot find module './cache/policy.js'`），可以用 DSH 自带的 pnpm：
> ```bash
> node "D:\Python\deepseek-harness\resources\app\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs" login
> ```

---

## 步骤二：发布前检查

```bash
npm run check:release
```

会检查 16 项：包名合法性、版本号、`dsh.bundle.patch`、`exports`、`engines.dsh`、依赖分类、发布文件完整性、locale 元数据、市场索引一致性、语法、密钥泄漏、npm 包名占用。

全部 `PASS` 才能继续。有任何 `FAIL` 都是阻塞项。

> 沙箱环境里 `node --check` 可能因禁止启动子进程而跳过（显示 `WARN syntax check unavailable`）。
> 在你自己的终端里跑不会有这个问题。

---

## 步骤三：发布到 npm

```bash
npm publish --access public
```

`--access public` 是必须的：带 scope 的包默认是私有包（需要付费），公开包要显式声明。

`prepublishOnly` 会自动再跑一次检查，不通过就不会发布。

发布成功后：

```
+ @flashkong/dsh-api-gateway@1.0.0
```

验证：

```bash
npm view @flashkong/dsh-api-gateway version
```

---

## 步骤四：推到 GitHub

```bash
git init
git add .
git commit -m "feat: initial release v1.0.0"
git branch -M main
git remote add origin https://github.com/flashkong/dsh-api-gateway.git
git push -u origin main
```

仓库可以私有也可以公开 —— npm 发布不依赖 GitHub。这一步只是为了托管源码和后续的索引。

---

## 步骤五：验证安装（必做）

发布后立刻验证包能装上。**在干净 profile 里测**，不要污染日常用的那个。

命令行：

```bash
dsh plugin --profile <测试 profile> add @flashkong/dsh-api-gateway
```

或者图形界面：插件页 → 安装第三方插件 → 输入 `@flashkong/dsh-api-gateway` → 安装。

装完在 profile 的 `cordis.patch.yml` 加配置并重启：

```yaml
- id: dsh-api-gateway
  name: '@flashkong/dsh-api-gateway'
  config:
    port: 8787
    apiKey: 你的密钥
```

```bash
curl http://127.0.0.1:8787/api-gateway
```

应该返回 `{"name":"dsh-api-gateway", ...}`。

---

## 以下步骤可选：让插件出现在「发现」页

> **如果你只打算让用户通过包名安装，到这里就可以结束了。**
>
> 「发现」页是浏览界面，只显示配置过的索引源里的插件。DSH 默认不预置任何索引，
> 所以这一页初始是空的 —— 不配置索引不影响任何人用包名安装。

### 可选步骤一：托管索引

DSH 的「发现」页读取一个 **HTTPS 静态 JSON**。最省事的做法是 GitHub Pages。

**1. 开启 GitHub Pages**

仓库 → Settings → Pages → Source 选 `Deploy from a branch` → Branch 选 `main`、目录选 `/docs` → Save。

**2. 把索引放进 docs/**

```bash
cp market-index.json docs/index.json
git add docs/index.json
git commit -m "chore: publish market index"
git push
```

稍等一分钟，索引地址就是：

```
https://flashkong.github.io/dsh-api-gateway/index.json
```

验证能访问：

```bash
curl https://flashkong.github.io/dsh-api-gateway/index.json
```

**3. 检查索引格式**

索引必须符合 format 1。本地可以先验：

```bash
node -e "
const { parseMarketIndex } = await import('file:///D:/Python/deepseek-harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-plugin-market-index/lib/index.js')
const raw = JSON.parse(require('fs').readFileSync('market-index.json','utf8'))
console.log(parseMarketIndex(raw, 'https://example.com/index.json'))
"
```

---

## 可选步骤二：在 DSH 里添加索引

打开 DSH → **设置 → 插件市场**，在索引地址栏填入：

```
https://flashkong.github.io/dsh-api-gateway/index.json
```

保存后，市场里就会出现「API Gateway」。点安装即可。

> 也可以直接写进 profile 的 `cordis.patch.yml`：
> ```yaml
> - id: plugin-market
>   name: "@deepseek-ai/dsh-plugin-market"
>   config:
>     indexes:
>       - https://flashkong.github.io/dsh-api-gateway/index.json
> ```

---

## 后续版本怎么发

```bash
# 1. 改版本号（语义化版本）
npm version patch    # 1.0.0 → 1.0.1，修 bug
npm version minor    # 1.0.0 → 1.1.0，加功能
npm version major    # 1.0.0 → 2.0.0，破坏性变更

# 2. 更新 CHANGELOG.md

# 3. 发布
npm publish --access public
```

如果你**没有**配置索引（即只靠包名安装），到这里就结束了 —— 用户 `dsh plugin add` 时会拿到最新版。

如果你**配置了**索引，还要同步索引，否则「发现」页显示的还是旧版本：

```bash
# 4. 更新 market-index.json
#    - versions 数组最前面加新版本
#    - publishTimestamp 用当前 Unix 秒数

# 5. 同步索引到 GitHub Pages
cp market-index.json docs/index.json
git add -A && git commit -m "release: v1.1.0" && git push
```

> **版本号一旦发布就不能复用。** 即使 `npm unpublish` 了，同一个版本号也不能再发。
> 所以发之前一定跑 `npm run check:release`。

---

## 常见问题

### `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`

pnpm 默认拒绝安装 24 小时内发布的包。用户装你的新版会遇到这个。

解决办法（任选其一）：

1. 让用户用 `scripts/install.mjs` 安装（自动加白名单）
2. 让用户在 profile 的 `pnpm-workspace.yaml` 手动加：
   ```yaml
   minimumReleaseAgeExclude:
     - '@flashkong/dsh-api-gateway@1.0.0'
   ```
3. 等 24 小时

### `You cannot publish over the previously published versions`

版本号重复。改版本号，不能复用。

### `403 Forbidden` / `402 Payment Required`

- 带 scope 的包没加 `--access public` → 默认当私有包处理
- 或 npm 账号没验证邮箱

### 「发现」页里看不到插件

先确认你**是否配置了索引**。DSH 默认不预置任何索引，「发现」页初始是空的 —— 这不是故障。

配了索引还是看不到，检查：

1. 索引 URL 能 `curl` 通吗？（必须 HTTPS，不能有凭据或 `#`）
2. `market-index.json` 里的 `name` 和 `version` 与 `package.json` 一致吗？
3. `plugins[].versions[0].source` 是 `{"type":"npm"}` 吗？
4. DSH 重启过吗？

### 装完插件没生效

1. profile 的 `bundles` 里有 `@flashkong/dsh-api-gateway` 吗？
   （`dsh.bundle.patch` 存在时会自动加，但值得确认）
2. `cordis.patch.yml` 里有 `- id: dsh-api-gateway` 这一行吗？
   （bundle 只负责注册，配置要自己加）
3. 看 DSH 日志有没有 `failed to import`

---

## 清单速查

**只发 npm（最常用）：**

```bash
npm login
npm run check:release
npm publish --access public
# 用户：插件页 → 安装第三方插件 → 输入 @flashkong/dsh-api-gateway
```

**额外上「发现」页（可选）：**

```bash
# 托管索引
cp market-index.json docs/index.json
git add -A && git commit -m "release: v1.0.0" && git push

# 用户侧
# 设置 → 插件市场 → 填 https://flashkong.github.io/dsh-api-gateway/index.json
```
