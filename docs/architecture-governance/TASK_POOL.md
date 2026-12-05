# 架构治理任务池

排序口径：真实行为走样 > 事故/回归风险 > 维护成本；不按行数机械排序。状态绑定当前基线 `5a441a83` 与本轮批次，历史分支的 PASS 不自动继承。

## P0：正确性 / 数据 / 安全

| # | 项目 | 证据 | 目标 | 验证门 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | candidate host/worker 读校验不对称 | `src/plugin-platform/candidate.mjs` trusted 路径只校验 usage schema / models 数组 | 统一 `validateReadResult`，两条路径同合同 | `candidate-product.test.mjs` + 负向用例 | 实施中 |
| 2 | 缺 usage 被记为 0 | `src/subscription-completion.js` 约 476-483；`src/store.js` 约 573/588 | 缺 usage 写入 `noUsage: true`，与真实 0 分开 | `subscription-completion-test.mjs` 三态用例 | 实施中 |
| 3 | production statePort 读错当空、先改内存 | `src/plugin-platform/production.mjs` | 区分读失败/空状态；持久化成功后再替换内存 | `production-state.test.mjs`（读/写/CAS/恢复） | 实施中 |
| 4 | manifest 自写版本比较误判降级 | `scripts/build-manifest.mjs` 约 172 | 复用 `src/semver.js` | `updater-test.mjs` + `manifest --check` | 实施中 |
| 5 | 流终态可先 finish 后 error | `src/plugin-platform/transport/index.mjs`、`adapters/stream.mjs` | 单一 `stream-terminal` 语义 + 终态状态机 | `stream-terminals.test.mjs` | 实施中 |
| 6 | 可刷新 expired 账号被产品层提前拒绝 | `product-models.mjs` 约 23/50 | 统一 `canPrepareAccount` | `product-models.test.mjs` | 实施中 |
| 7 | 安装/升级后不热重绑 | `candidate.mjs` 约 174、`status` 的 `live-auth-adapter-rebinding` | 安装/升级后重绑 authBindings/registrations/模型 scopes | 安装→认证→调用→发现模型端到端 | 待排期 |
| 8 | Retry-After 四份解析走样 | `src/http.js:197`、`src/egress.js:314`、`src/accounts/core/upstream-signals.js:205`、`vendor/channel-pack/src/retry-after.ts:32` | 纯 parser + 黄金向量，保留各调用者 cooldown 政策 | 新增 `retry-after` 向量测试 | 待排期 |
| 9 | 扩展包 Windows 字节契约缺口 | 扩展仓 `.gitattributes` 只 pin `main.mjs`/`ofm-plugin.json`；137 包 1265 文件 CRLF vs 制品 LF | 构建侧规范化 + `.gitattributes` + 回归测试 | 单包 digest 对比 + CRLF 夹具 | 实施中 |

## P1：架构收敛 / 可维护性

| # | 项目 | 证据 | 目标 | 验证门 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 10 | `client.js` 12.5K 行单文件 | 60 天 109 次改动；结构分区已测绘 | 分片源码 + 确定性构建 + `--check`；消除 `build-sponsor` 隐式写源 | `client-build --check`、`client-lint`、UI 套件 | 实施中 |
| 11 | 跨 worktree Vite chunk hash 漂移 | `standalone-shared-ui.mjs` 注入 `factory.toString()`；build 隐式改 client.js | 构建输入稳定 + 两次/两 worktree sha256 对照 | 双构建 sha256 一致 | 实施中 |
| 12 | 测试环境隔离未落到 main runner | `scripts/test-all.mjs:231` 继承完整 `process.env`；loopback guard 只在部分调用点 | 环境白名单 + 默认拒绝出网 + 进程树所有权 | 负控测试 + 外网尝试 0 | 待排期 |
| 13 | 注册套件零断言 / 未注册测试 | 6 个已注册脚本只 export helper；40 个顶层测试未注册 | runner 校验非空断言；明确归属 | runner 自检 + 注册表检查 | 待排期 |
| 14 | 签名材料与候选代码同 runner | `release-sign.yml` 临时 PEM 未清理后跑全套件 | 新 runner 固定 signer；测试与签名分离 | CI 配置审查 | 待确认（涉及发布流程） |
| 15 | 市场默认 registry 双份地址 | `src/extensions.js:118/136`、`sources/config.mjs:7` | 单一静态 locator | 单元测试 + 默认入口实测 | 待排期 |
| 16 | 队列/账号身份政策双维护 | `src/accounts/core/queue.js` 与 `vendor/channel-pack/src/queue-rotation.ts` | 先统一纯解析与向量，再复用驱动 | 真实 adapter 上的 30min/cancel/归属合同 | 待排期（高风险） |
| 17 | 工厂表 136 项手工白名单 | `src/plugin-platform/production.mjs` | 构建期生成登记 + 跨集合契约校验（短期加校验） | profile/锁/工厂/providerIds 对账 | 待排期（产品决策） |
| 18 | 双宿主配置解析重复 | `index.js:180`、`packages/standalone/service.mjs:140` | 公共 production env 解析器 | 两入口一致行为测试 | 待排期 |

## P2：记录 / 观察 / 暂不动

| # | 项目 | 结论 |
| --- | --- | --- |
| 19 | 通用 semver vs SDK legacy-semver | 语义不同，保留两份，只加黄金向量 |
| 20 | 签名 stableStringify 主仓三份 | 语义相同但分发边界不同；合并需先解决 standalone 闭包，暂记 |
| 21 | 生产 bundle 与扩展源码 13 包差异 | 可能是版本锁定差异；先按包核对版本/摘要，不直接重签或覆盖 |
| 22 | `src/providers/*` 与扩展渠道 | 前者是静态元数据，不是第三套协议实现；不合并 |
| 23 | Gemini OAuth / gemini-web / 静态 API | 三个不同产品；禁止同名合并 |
