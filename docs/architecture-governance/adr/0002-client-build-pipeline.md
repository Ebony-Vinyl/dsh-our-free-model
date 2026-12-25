# ADR-0002：客户端共享页面采用分片源码 + 确定性构建

- 状态：Accepted
- 日期：2026-12-06

## 背景

`client.js` 是手写 ModuleLoader bundle，约 12.5K 行，60 天内被修改 109 次。独立端通过 `scripts/lib/standalone-shared-ui.mjs` 读取该文件、做字符串替换并把 `factory.toString()` 注入 Vite 虚拟模块。`scripts/build-standalone-ui.mjs` 还会通过 `build-sponsor.mjs` 隐式改写 `client.js`。这带来三个问题：改动局部性差、构建输入不稳定、跨 worktree chunk hash 漂移难以解释。

## 决策

1. `client/` 成为可读源码，`client.js` 变为**生成物**，文件头标注 `GENERATED`。
2. 构建脚本按固定顺序拼接片段，输出与输入严格确定；`--check` 模式用于 CI 与本地校验。
3. 赞助块生成并入构建流程，禁止构建脚本隐式改写源文件。
4. 独立端共享页面继续消费生成后的 `client.js`，但装配锚点必须由测试锁定；后续再评估直接导入分片源码。

## 后果

- 修改页面只需改对应分片；新增分片必须同时更新构建顺序与 `--check`。
- 任何手改 `client.js` 的提交都会被 `client-build --check` 拦下。
- 跨 worktree hash 漂移的修复以「同一输入两次构建 sha256 一致」为验收，不以路径假设作为结论。
