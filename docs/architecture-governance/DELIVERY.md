# 治理交付对照

本文件是最终交付的一部分：前后对比表、发现的 bug 清单、权威实现表、Agent 实测记录。批次合并后更新，不预填未经验证的结论。

## 前后对比表

| 概念 | 原来几份 / 哪里走样 | 治理后（权威） | 防回归检查 | 可见变化 |
| --- | --- | --- | --- | --- |
| candidate 读结果校验 | 2 条路径：trusted host 只校验 schema/数组，worker 校验 account/provider | `validateReadResult` 统一两条路径（`33e99274`） | `candidate-product.test.mjs` 正负矩阵 7/7 | host 侧不再接受越权/错误 provider 的读结果 |
| 未知用量语义 | 1 条实现但语义错：缺 usage 记为 0 | 缺 usage 写 `noUsage: true`（`4345eb8a`） | `subscription-completion-test.mjs` 32/32 三态用例 | 统计把未知与真实零分开 |
| production 状态持久化 | 1 条实现但读错当空、先改内存 | 读错抛 `HOST_STATE_CORRUPT`；持久化成功后再发布内存（`9661a874`） | `production-state.test.mjs` 9/9 | 状态损坏不再被静默重置 |
| manifest 降级判断 | 3 份版本比较：`src/semver.js` + SDK legacy + build-manifest 私有 rank | 发布链复用 `src/semver.js`（`41588e98`） | `updater-test.mjs` 123/123 + AST 门 | 预发布升正式不再被误判降级 |
| 流终态 | 2 套策略：adapter 延迟 finish，transport 先 finish 后可 error | 单一 `stream-terminal` 语义（`6c615313`） | `stream-terminals.test.mjs` 10/10；adapters 36/36 | 尾帧失败只产生 error 终态 |
| expired 账号准入 | 2 处筛选：product-models 只认 ready，candidate 允许 expired | 统一 `canPrepareAccount`（`19ad4a36`） | `product-models.test.mjs` 31/31 | 唯一过期账号可自动刷新 |
| 客户端源码 | 1 个 12.5K 行单文件，构建隐式改写源 | 35 个有序片段 + `build-client --check` + GENERATED 头（`8c0968a2`/`bc51b158`） | `client-build` suite；`architecture-governance` 门 | 改一个页面只改对应片段；手改 client.js 会被拦 |
| 跨 worktree hash 漂移 | 1 个未解释现象；旧 web 制品含重复 chunk | 两树/两种 loader 各构建两次，8/8 chunk 同名同 hash；旧 web 制品确认为陈旧并重建 | `verify-determinism` 证据 + `standalone-ui --check` | 历史漂移未复现；已重建 web 资产 |
| 扩展制品字节 | 1 个 builder，Windows 源码 CRLF 与 LF 制品产生 digest 漂移 | 构建侧规范化 + `.gitattributes` + 锁定 vendor 例外（扩展仓 `4f9948e8`） | 4/4 边界测试；106 包严格通过 | 新构建跨平台稳定；31 个旧制品待重签 |
| 测试 runner 环境 | 1 个 runner 继承完整 `process.env` | 白名单 `testEnvironment()` + loopback 守卫 | offline-guard 6/6；环境白名单保持 | 代理/凭据不进入离线套件；独立 runner 自检已移出必跑套件 |
| 治理规范 | 文档约定 0 条机器执行 | `architecture-governance-test.mjs`（`86d6cbad`/`8ac65ceb`） | 16/16 + deletion control（`npm run test:architecture`，不在 PR 必跑套件内） | 生成物、权威 import、测试注册、前端边界可被机器拦截 |
| workbench 错误投影 | 2 个宿主各漏 `/engine/start` alias | 4xx + 稳定错误码（`e56257da`） | 10 组/23 组双宿主 | 面板显示可诊断错误 |
| Retry-After | 4 份解析走样 | 单一 `src/retry-after.js`（`ebd49940`） | 301 向量 + 既有套件 | 同一头在 HTTP/出口/账号路径语义一致 |
| 原生 production 配置 | 2 个入口各写一套 env 判断 | 单一 `resolveProductionMode`（`637690f2`） | 39/39 + 2 suites | 两宿主启用条件一致 |
| 扩展包模板 | 153 包字段写法不一、无统一校验 | 只读校验器 + critical/inventory（扩展仓 `e9ea28c`） | 15/15；critical 0 | 缺字段/缺资源可被机器发现 |
| 签名 stableStringify | 3 份（updater/extensions/sources） | `src/canonical-json.js` 唯一实现（`c4204c8d`） | 33 向量 + 三份旧实现 96/96 对照 | 同一签名字节只维护一处 |
| UI 数字格式化 | 3 份（overview/usage/models 尾零规则不同） | `frontend/format.mjs`（`48295c1a`） | 79/79 | 三页格式一致且各自可见行为保留 |
| 工厂/profile/builtin | 3 个集合无契约校验 | `factory-contract-test.mjs`（`151f1c70`） | critical 0 + deletion control | 漏登记/重复键可被拦 |
| 市场异步状态 | 无 GET 序列/mutation 代际（ARCH-012 未合入） | `client/src/features/market-state.js`（`b372ab32`） | source 27/27 + 旧 GET 覆盖复现 | 过期响应不再覆盖 installed |
| 管理请求传输 | 3 套 request 包装 | `management-transport.ts`（`a0bd64f7`） | transport 14/14；management 23/23 | 错误/超时/401/脱敏统一 |
| 池生命周期 | 双端各自轮询 | `client/src/features/pool-controller.js`（`095e50ba`） | 15/15；standalone-channels 22/22 | 30s/25s/dispose 一致 |
| artifact 写入 | 无全量写前预检 | `preflightOutputs`（`4ed05303`） | 23 pass/2 skip | 目标类型/闭包不安全则不写 |
| 客户端确定性 | 只做过实验，无 CI 门 | release-only `client-determinism`（`e0da485a`） | 同树双构建 11.4s | 每次 release 自动校验 chunk hash |

## 发现的 bug 清单

只列有代码证据、影响用户或数据一致性的问题；测试/fixture 问题单独标注。

| # | 现象 | 影响 | 复现 | 修复 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | trusted host 读结果缺少 AccountRef/ModelDescriptor 校验 | 可能接受越权账号/错误 provider 的模型 | 构造 trusted 读返回错误 scope | `33e99274` | 已修复（本地） |
| 2 | 缺 usage 被记为 0 | 用量统计把未知当已知，低估成本 | 流无 usage 结束 | `4345eb8a` | 已修复（本地） |
| 3 | production 读失败当空状态 | 可能覆盖/丢失生产状态 | 损坏 state 文件后启动 | `9661a874` | 已修复（本地） |
| 4 | manifest 把预发布升正式判为降级 | 阻断合法升级/回滚 | `1.0.0-alpha` → `1.0.0` | `41588e98` | 已修复（本地） |
| 5 | transport 先 finish 后 error | 上游已消费成功后收到 error，可能重复重试/计费 | 解析异常晚到 | `6c615313` | 已修复（本地） |
| 6 | 单一 expired 账号无法自动刷新 | 用户需手动重新登录 | token 过期且账号唯一 | `19ad4a36` | 已修复（本地） |
| 7 | 安装/升级后 authBindings 不重绑 | 安装成功但无法认证/调用 | 安装新包后立即调用 | 待排期 | 待确认 |
| 8 | Windows 扩展源码 CRLF 导致 builder digest 冲突 | 同版本重建失败 | Windows 上构建 `--check` | 批次 B8 | 待合并 |
| 9 | workbench `/engine/start` 错误未投影为 4xx | 面板显示 500，无可用提示 | 空 optional workbench | 待排期 | 待确认 |
| 10 | 安装/升级后 authBindings/模型 scopes 不重绑 | 安装成功但无法认证/调用/发现模型 | probe `scripts/probes/rebind-probe.mjs` | 记录待确认 | 已复现 |
| 11 | 测试 runner 继承完整环境 | 代理/凭据可能进入子进程 | 子进程 env 观测 | `08143732` | 已修复（本地） |
| 12 | 签名 PEM 与 release suite 同 runner | 恶意测试可读取签名材料 | release-sign.yml 审查 | `c8fdea74` | 已缓解（完整 job 分离待做） |
| 13 | ACL 检查 10s 超时在慢 Windows 上误报 `AUTH_STORAGE_UNSAFE` | 合法机器无法启动/认证 | 负载下 `Get-Acl` > 10s | `23d8420e`（30s 上限） | 已修复（本地） |
| 14 | 内置 22 包首次安装 60s 超时误报 `INSTALL_CANCELLED` | 首次启动直接失败 | 慢磁盘/杀毒扫描 | `23d8420e`（bootstrap 300s） | 已修复（本地） |

## 权威实现表

见 `README.md` 的「做什么用哪个」。本文件不复制第二份，避免再次漂移。

## Agent 实测

2026-12-06 用 3 个新会话（只读、只出方案、未提交代码）验证：

| 场景 | 是否引用权威实现 | 是否发现真实缺口 | 是否引入平行实现 | 结论 |
| --- | --- | --- | --- | --- |
| 独立端市场「版本历史与回滚」 | 是：复用了 `plugins.tsx` 现有历史/回滚入口、`management.mjs` 路由、`extensions.js` legacy 链路与 native `sources/install` 链路 | 是：legacy 与 native 两套语义并存；`production.mjs` 未提供 `installation`，candidate 默认不开 F08 | 否；明确不复制安装状态、不建 rollback.json | 通过；缺口记为任务池 #26 |
| 设置页「关闭渠道后模型立即消失」 | 是：识别 `store.hiddenModelIds/visibilityPolicy` 是广告展示，不可复用；提出单一 `(packageId,providerId)` 策略 + `product-models` 唯一投影 + candidate 强制准入 | 是：当前没有渠道级持久开关；`product-models` scopes 固化于启动 snapshot，refresh pending 可能吞掉后续状态 | 否；明确不写 UI 本地状态、不改 providerState/statePort | 通过；缺口记为任务池 #27 |
| 「token 过期自动刷新」 | 是：确认 `canPrepareAccount`（`product-models.mjs:10/24/55/83`）与 candidate `beforeRequest`→`checkAccount` 链路 | 是：产品准入已修，但是否能刷新取决于各渠道 hook/adapter；缺 hook 仍失败 | 否；没有新增 token 管理器，保留 prepare/授权/UI 状态边界 | 通过；残余按渠道验证记为任务池 #28 |

### 违规能否被拦住

| 违规类型 | 当前是否机器拦截 | 证据 |
| --- | --- | --- |
| 手改 `client.js` / 生成物 | 是 | `architecture-governance-test.mjs` 的 GENERATED 头 + `client-build --check` |
| 在 `build-manifest.mjs` 重新引入私有版本比较 | 是 | AST 检查 `compareVersions` import 且禁止 `rank/after` |
| 新增测试但不注册 | 是（必须有豁免注释或注册） | 测试注册检查 + deletion control |
| 新增平行状态存储 / UI 直接持久化 | **否** | 记录为任务池 #29；需要后续边界 lint |
