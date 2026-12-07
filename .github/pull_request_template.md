## 变更说明

<!-- 简述这个 PR 做了什么、为什么这么做 -->

## 类型

- [ ] 缺陷修复
- [ ] 新功能
- [ ] 协议兼容性调整
- [ ] 文档
- [ ] 重构（不改变行为）
- [ ] 构建 / 依赖

## 影响的协议

<!-- 勾选受影响的 wire；协议改动必须说明兼容性影响 -->

- [ ] Anthropic Messages (`/v1/messages`)
- [ ] OpenAI Chat Completions (`/v1/chat/completions`)
- [ ] OpenAI Responses (`/v1/responses`)
- [ ] 模型列表 (`/v1/models`)
- [ ] 不涉及协议

## 检查清单

- [ ] `node --check` 通过（lib 和 scripts 下所有 js/mjs）
- [ ] `node scripts/verify.mjs` 14 项全绿（或说明哪项因环境跳过）
- [ ] 未提交 `node_modules/`、`.dsh-home/`、任何凭据或 token
- [ ] 未注册 `llm` adapter（架构边界，见 TECHNICAL.md §1.2）
- [ ] 未修改连接器插件代码
- [ ] 改动功能时已同步更新 `README.md`
- [ ] 改动实现细节时已同步更新 `docs/TECHNICAL.md`
- [ ] 涉及用户可见变化时已更新 `CHANGELOG.md`

## 协议改动的额外说明

<!--
如果改动了任何 wire 渲染逻辑，请补充：
- 参考的规范文档链接
- 哪些客户端受影响
- 手工验证的请求/响应样本
-->

## 相关 Issue

<!-- 例如 Closes #12 -->
