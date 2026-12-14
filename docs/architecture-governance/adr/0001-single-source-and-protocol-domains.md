# ADR-0001：单一权威实现与协议域边界

- 状态：Accepted
- 日期：2026-12-06

## 背景

本仓库长期存在同一语义的多份实现：请求包装、重试解析、版本比较、签名规范化、账号状态判定、渠道协议等。部分重复是历史遗留，部分是不同协议域的真实差异。治理需要在「消除重复」与「保留语义」之间划出可执行的边界。

## 决策

1. 每个业务概念必须有唯一权威实现，并记录在 `docs/architecture-governance/README.md` 的「做什么用哪个」表中。
2. 以下协议域**不得合并**：
   - 签名 `stableStringify` 与 F06 artifact canonical；
   - 通用 `src/semver.js` 与 SDK `legacy-semver.mjs`；
   - `production.statePort` 与 `providerState`；
   - prepare 准入、即时凭据授权、UI 展示状态；
   - 旧 `vendor/channel-pack` 渠道与扩展仓 API3 包；
   - 生成 bundle 与其源码。
3. 迁移顺序固定为：补行为基线 → 建标准实现 → 迁移全部调用方 → 删除旧实现 → 加机器可执行防回归。
4. 历史治理分支的 PASS 只作为参考；移植到新基线后必须重新验证并记录绑定信息。

## 后果

- 新增平行实现必须在任务池中登记保留原因，否则视为回归。
- 协议域合并类改动需要 ADR 与黄金向量，不能只凭「看起来一样」。
