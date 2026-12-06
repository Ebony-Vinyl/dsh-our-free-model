# 架构治理任务池

排序口径：真实行为走样 > 事故/回归风险 > 维护成本；不按行数机械排序。状态绑定当前基线 `5a441a83` 与本轮批次，历史分支的 PASS 不自动继承。

## P0：正确性 / 数据 / 安全

| # | 项目 | 证据 | 目标 | 验证门 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | candidate host/worker 读校验不对称 | `src/plugin-platform/candidate.mjs` trusted 路径只校验 usage schema / models 数组 | 统一 `validateReadResult`，两条路径同合同 | `candidate-product.test.mjs` 7/7 | **PASS** `33e99274` |
| 2 | 缺 usage 被记为 0 | `src/subscription-completion.js` 约 476-483 | 缺 usage 写入 `noUsage: true` | `subscription-completion-test.mjs` 32/32 | **PASS** `4345eb8a` |
| 3 | production statePort 读错当空、先改内存 | `src/plugin-platform/production.mjs` | 区分读失败/空状态；持久化成功后再替换内存 | `production-state.test.mjs` 9/9 | **PASS** `9661a874` |
| 4 | manifest 自写版本比较误判降级 | `scripts/build-manifest.mjs` 约 172 | 复用 `src/semver.js` | `updater-test.mjs` 123/123 | **PASS** `41588e98` |
| 5 | 流终态可先 finish 后 error | `transport/index.mjs`、`adapters/stream.mjs` | 单一 `stream-terminal` 语义 + 终态延迟 | `stream-terminals.test.mjs` 10/10 | **PASS** `6c615313` |
| 6 | 可刷新 expired 账号被产品层提前拒绝 | `product-models.mjs` 约 23/50 | 统一 `canPrepareAccount` | `product-models.test.mjs` 31/31 | **PASS** `19ad4a36` |
| 7 | 安装/升级后不热重绑 | `candidate.mjs` 约 174；probe 已复现 | 安装/升级后重绑 authBindings/registrations/模型 scopes | 端到端；见 `records/REBIND-DESIGN.md` | **已复现 / 待产品决策** `7a5be1df` |
| 8 | Retry-After 四份解析走样 | `src/http.js`、`src/egress.js`、`upstream-signals.js`、vendor TS | 纯 parser + 黄金向量 | `retry-after-test.mjs` 301/301 | **PASS（host 三处）** `ebd49940` |
| 9 | 扩展包 Windows 字节契约缺口 | 扩展仓 `.gitattributes`；1265 文件 CRLF | 构建侧规范化 + 锁定 vendor 例外 | 4/4 + 106 包严格通过 | **PASS（新构建）** 扩展仓 `4f9948e8`；31 旧制品待重签 |

## P1：架构收敛 / 可维护性

| # | 项目 | 证据 | 目标 | 验证门 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 10 | `client.js` 12.5K 行单文件 | 60 天 109 次改动 | 分片源码 + 确定性构建 + `--check`；消除隐式写源 | `client-build`、`client-lint`、UI 套件 | **PASS** `8c0968a2`/`bc51b158` |
| 11 | 跨 worktree Vite chunk hash 漂移 | `standalone-shared-ui.mjs` 注入 factory 文本 | 构建输入稳定 + 两次/两 worktree sha256 对照 | 8/8 chunk 同 hash | **未复现 / 已重建 web** `78710365` |
| 12 | 测试环境隔离未落到 main runner | `scripts/test-all.mjs` 继承完整 env | 环境白名单 + loopback 守卫（含孙进程） | runner 自检 6/6；offline-guard 8/8 | **PASS** `08143732`、`8ae979bc` |
| 13 | 注册套件零断言 / 未注册测试 | 6 个脚本只 export helper；部分测试未注册 | 治理门校验注册/豁免 | 12/12 + deletion control | **PASS** `86d6cbad` |
| 14 | 签名材料与候选代码同 runner | `release-sign.yml` 临时 PEM 未清理后跑全套件 | 新 runner 固定 signer；测试与签名分离 | CI 配置审查 | 待确认（涉及发布流程） |
| 15 | 市场默认 registry 双份地址 | `src/extensions.js:118/136`、`sources/config.mjs:7` | 单一静态 locator | 单元测试 + 默认入口实测 | 待排期 |
| 16 | 队列/账号身份政策双维护 | `src/accounts/core/queue.js` 与 `vendor/channel-pack/src/queue-rotation.ts` | 先统一纯解析与向量，再复用驱动 | 真实 adapter 上的 30min/cancel/归属合同 | 待排期（高风险） |
| 17 | 工厂表 136 项手工白名单 | `src/plugin-platform/production.mjs` | 构建期生成登记 + 跨集合契约校验（短期加校验） | profile/锁/工厂/providerIds 对账 | 待排期（产品决策） |
| 18 | 双宿主配置解析重复 | `index.js:180`、`packages/standalone/service.mjs:140` | 公共 production env 解析器 | production-config 39/39 | **PASS** `637690f2` |

## P2：记录 / 观察 / 暂不动

| # | 项目 | 结论 |
| --- | --- | --- |
| 19 | 通用 semver vs SDK legacy-semver | 语义不同，保留两份，只加黄金向量 |
| 20 | 签名 stableStringify 主仓三份 | 语义相同但分发边界不同；合并需先解决 standalone 闭包，暂记 |
| 21 | 生产 bundle 与扩展源码 13 包差异 | 可能是版本锁定差异；先按包核对版本/摘要，不直接重签或覆盖 |
| 22 | `src/providers/*` 与扩展渠道 | 前者是静态元数据，不是第三套协议实现；不合并 |
| 23 | Gemini OAuth / gemini-web / 静态 API | 三个不同产品；禁止同名合并 |
| 24 | 市场默认 registry 仍 legacy | native index 已签；切换是产品决策，`46e06d10` 只统一 locator |
| 25 | 发布 manifest 未重签 | 治理分支改动 shipped 文件；发布批次需签名授权 |
| 26 | 版本历史/回滚存在 legacy 与 native 两套语义；native `installation` 未接线 | Agent 实测确认：`production.mjs` 未提供 `installation`，`candidate.mjs` 因此不开 F08；默认入口只有 legacy。需要产品决策：是否切 native、如何让 F08 成为唯一恢复/安装入口 |
| 27 | 渠道开关没有持久实体 | Agent 实测确认：`store` 的 `hiddenModelIds`/`visibilityPolicy` 是广告展示；candidate 只看 installed.enabled/账号。需要 `(packageId,providerId)` 级策略 + generation 防晚返回 |
| 28 | expired 自动刷新依赖渠道 hook/adapter | 产品准入已修，但缺 hook 的渠道仍会在最终检查失败；需按渠道核验锁定制品的 `beforeRequest`/`refresh` 接线，不能宣称全部渠道可用 |
| 29 | 缺「平行状态存储 / UI 直接持久化」边界 lint | Agent 实测确认：现有治理门查生成物、semver 比较器、测试注册，但无法阻止新增 `*store*.json` 或前端直接写文件。建议加 AST/静态检查：`packages/standalone/frontend/**` 禁止 `fs.*`/`localStorage` 写账本，状态写入只允许 owner 模块 |
| 30 | 扩展包模板一致性 | 已加只读校验器：153 包 critical 0 / inventory 53（16 legacy 例外、37 文件集合真子集）；扩展仓 `e9ea28c` |
| 31 | 签名 stableStringify 三份合一 | `src/canonical-json.js` 唯一实现；`c4204c8d` |
| 32 | UI 数字格式化三份合一 | `packages/standalone/frontend/format.mjs`；`48295c1a` |
| 33 | 工厂/profile/builtin 契约校验 | `scripts/factory-contract-test.mjs`；`151f1c70` |
| 34 | 市场异步请求 owner（ARCH-012 未合入） | 旧 GET 晚返回会清空 installed；已修复并抽 `client/src/features/market-state.js`；`b372ab32` |
| 35 | 管理请求传输（ARCH-013 未合入） | `frontend/management-transport.ts`；`a0bd64f7` |
| 36 | 池生命周期控制器（ARCH-015 未合入） | `client/src/features/pool-controller.js`；`095e50ba` |
| 37 | artifact consumer 写前预检（ARCH-017 未合入） | `preflightOutputs`；`4ed05303` |
| 38 | 客户端确定性 CI 门 | release-only `client-determinism`；`e0da485a` |
| 39 | 首次启动 ACL/内置包预算 | 30s ACL 上限；bootstrap plan/apply 300s；公开 RPC 60s 不变；ADR-0003；`23d8420e` |
| 40 | Windows 慢机测试稳定性 | suite 默认 180s；release-package 240s；standalone-package 360s / 子进程 300s；bun body timeout 改为首块后计时；`d7d2e439` |
