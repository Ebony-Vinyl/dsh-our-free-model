# 治理交付对照

本文件是最终交付的一部分：前后对比表、发现的 bug 清单、权威实现表、Agent 实测记录。批次合并后更新，不预填未经验证的结论。

## 前后对比表

| 概念 | 治理前 | 治理后 | 防回归检查 | 可见变化 |
| --- | --- | --- | --- | --- |
| candidate 读结果校验 | host/worker 两条路径校验不对称 | `validateReadResult` 统一两条路径（`33e99274`） | `candidate-product.test.mjs` 正负矩阵 7/7 | host 侧不再接受越权/错误 provider 的读结果 |
| 未知用量语义 | 缺 usage 记为 0 | 缺 usage 写 `noUsage: true`（`4345eb8a`） | `subscription-completion-test.mjs` 32/32 三态用例 | 统计把未知与真实零分开 |
| production 状态持久化 | 读错当空、先改内存 | 读错抛 `HOST_STATE_CORRUPT`；持久化成功后再发布内存（`9661a874`） | `production-state.test.mjs` 9/9 | 状态损坏不再被静默重置 |
| manifest 降级判断 | 私有 rank 比较器 | 复用 `src/semver.js`（`41588e98`） | `updater-test.mjs` 123/123 | 预发布升正式不再被误判降级 |
| 流终态 | finish 后仍可 error | finish 延迟到完整读取成功（`6c615313`） | `stream-terminals.test.mjs` 10/10；adapters 36/36 | 尾帧失败只产生 error 终态 |
| expired 账号准入 | 产品层只认 ready | 统一 `canPrepareAccount`（`19ad4a36`） | `product-models.test.mjs` 31/31 | 唯一过期账号可自动刷新 |
| 客户端源码 | 12.5K 行单文件，构建隐式改写源 | 35 个有序片段 + `build-client --check` + GENERATED 头（`8c0968a2`/`bc51b158`） | `client-build` suite；`architecture-governance` 门 | 改一个页面只改对应片段；手改 client.js 会被拦 |
| 跨 worktree hash 漂移 | 未解释的 Vite chunk hash 差异 | 两树/两种 loader 各构建两次，8/8 chunk 同名同 hash；旧 web 制品确认为陈旧 | `verify-determinism` 证据 + 门 | 历史漂移未复现；已重建 web 资产 |
| 扩展制品字节 | Windows CRLF 导致 digest 漂移 | 构建侧规范化 + `.gitattributes` + 锁定 vendor 例外（扩展仓 `4f9948e8`） | 4/4 边界测试；106 包严格通过 | 新构建跨平台稳定；31 个旧制品待重签 |
| 测试 runner 环境 | 子进程继承完整 `process.env` | 白名单 `testEnvironment()`（`08143732`） | runner 自检 6/6 | 代理/凭据不再进入离线套件 |
| 治理规范 | 文档约定无法自动执行 | `architecture-governance-test.mjs`（`86d6cbad`） | 12/12 + deletion control | 生成物、权威 import、测试注册可被机器拦截 |
| workbench 错误投影 | `/engine/start` 空库返回 500 | 4xx + 稳定错误码（`e56257da`） | 10 组/23 组双宿主 | 面板显示可诊断错误 |
| Retry-After | 4 份解析走样 | 单一 `src/retry-after.js`（`ebd49940`） | 301 向量 + 既有套件 | 同一头在 HTTP/出口/账号路径语义一致 |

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

## 权威实现表

见 `README.md` 的「做什么用哪个」。本文件不复制第二份，避免再次漂移。

## Agent 实测

待治理批次合并后，从最近需求中选 3 个典型场景，新会话只出方案不提交，检查是否引用本目录的权威实现、违规时是否被检查拦住。
