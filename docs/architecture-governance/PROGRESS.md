# 治理进度

## 基线核对（2026-12-06）

- 代码线：`origin/main` = `5a441a83`；开发分支 `arch/dev-baseline-20261206`。
- 离线全量：`node scripts/test-all.mjs --mode contributor` → **149/151** 通过。
- 失败 1：`workbench-management`（`engine/start` 返回 500；根因：service 无条件创建 optional workbench，空安装返回 `MAGPIE_NOT_INSTALLED`，旧 `/engine/start` alias 未做错误投影）。
- 失败 2：`standalone-package`（Windows 每次启动 6 次 ACL 验证，两次启动共 12 次，30s 内部超时；registry 签名告警来自离线 fixture，被降级 catch，不是硬失败点）。
- 结论：两项均为基线既有问题，不是本轮改动引入；已进入任务池（第 12/13 项与 workbench 错误投影）。

## 摸底产出（只读调研，2026-12-06）

9 份报告位于 `.ofm-task-data/arch-20261206-survey/`：

| 报告 | 覆盖 |
| --- | --- |
| `hotspots.md` | 60 天改动热点、反复修复、事故记录、热点×测试覆盖 |
| `duplicates.md` | 8 个语义域的重复实现与 Top 10 合并候选 |
| `architecture.md` | 入口、51 个 src 顶层模块依赖、状态所有权、边界建议 |
| `client-ui.md` | client.js 结构地图、状态 owner、拆分候选、hash 机制 |
| `test-infra.md` | 153 注册项、未注册测试、两个失败归因、构建链 |
| `docs-drift.md` | 文档冲突、规范偏离、命名与目录熵 |
| `platform-domain.md` | 插件平台生命周期、工厂表、账号/用量、协议边界 |
| `security-supplychain.md` | 外发面、可疑模式、既有防线、子代理权限边界 |
| `extensions-market.md` | 153 包结构、模板一致性、制品链、签名、锁定副本 |

关键事实（只记录已核实项）：

- `client.js` 当前 12,547 行；60 天 109 次改动（+40,370/−12,144）。
- 主基线**没有** `validateReadResult`、`stream-terminal.mjs`、`test-fixtures/protocol-vectors/`、`management-transport.ts`。
- `src/plugin-platform/tests/*.test.mjs` 在 `test-all` 中没有注册入口（历史分支只注册了 `native-stream-terminals` 一项）。
- 扩展仓 137 包中 1,265 个源码文件在 Windows 检出为 CRLF，制品为 LF；规范化后内容一致。
- 主仓 active bundle（22 包）与扩展 native registry 仅 9 包 digest 一致，13 包存在真实代码差异（可能是版本锁定差异，待逐包核对）。
- SDK 15 个权威文件与扩展 `sdk/` 逐字节一致；consumer 19 个锁定文件与扩展 `scripts/artifact-lib/` 逐字节一致。
- 签名 `stableStringify` 与 artifact canonical 行为不同（`[undefined]` → `[null]` vs `[]`），必须保留两个协议域。

## 批次记录

| 批次 | 范围 | 提交 | 验证 | 状态 |
| --- | --- | --- | --- | --- |
| B0 | 基线、worktree、依赖、149/151 基线 | — | contributor 全量 | 完成 |
| B1 | candidate 读校验统一 | 待合并 | 待记录 | 实施中 |
| B2 | 未知用量 `noUsage` | 待合并 | 待记录 | 实施中 |
| B3 | production 状态持久化边界 | 待合并 | 待记录 | 实施中 |
| B4 | manifest 版本比较 | 待合并 | 待记录 | 实施中 |
| B5 | 流终态语义 | 待合并 | 待记录 | 实施中 |
| B6 | expired 账号准入 | 待合并 | 待记录 | 实施中 |
| B7 | client.js 分片构建 | 待合并 | 待记录 | 实施中 |
| B8 | 扩展包 Windows 字节契约 | 待合并 | 待记录 | 实施中 |
