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
| B1 | candidate 读校验统一 | `33e99274` | candidate-product 7/7；product-models+production-auth 19/19 | 已合并 |
| B2 | 未知用量 `noUsage` | `4345eb8a` | subscription-completion 32/32；usage-sanitize 23/23；turn-accounting 8/8 | 已合并 |
| B3 | production 状态持久化边界 | `9661a874` | production-state 9/9；装配前三项两树均 3/3 | 已合并 |
| B4 | manifest 版本比较 | `41588e98` | updater 123/123；update-cadence 5/5 | 已合并 |
| B5 | 流终态语义 | `6c615313` | stream-terminals 10/10；adapters 36/36 | 已合并 |
| B6 | expired 账号准入 | `19ad4a36` | product-models 31/31 | 已合并 |
| B7 | client.js 分片构建 | `8c0968a2`、`bc51b158` | client-build 35 片段通过；client 6/6 suites；两树 8/8 chunk 同 hash | 已合并 |
| B8 | 扩展包 Windows 字节契约 | 扩展仓 `4f9948e8` | 4/4 边界测试；Trae 14/14 制品一致；106 个 LF 包严格通过 | 已合并（扩展仓） |
| B9 | Retry-After 统一 | `ebd49940` | retry-after 301/301；egress 110/110；retry-safety 8+5 | 已合并 |
| B11 | workbench engine alias 错误投影 | `e56257da` | workbench-management 10 组/1 suite；standalone-management 23/23 | 已合并 |
| B12 | registry locator 单一来源 | `46e06d10` | extensions 81 checks；sources 27/27 | 已合并 |
| B13 | 安装/升级热重绑 | `7a5be1df`（只复现+设计） | rebind probe PASS（REPRODUCED） | 记录待确认 |
| B14 | 签名材料最小隔离 | `c8fdea74` | YAML 解析 + 精确 diff 断言 | 已合并 |
| B15 | 治理防回归门 | `86d6cbad` | 12/12 + deletion control | 已合并 |
| B16 | 测试 runner 环境白名单 | `08143732` | 6/6 自检；12 套件 11/12（manifest 为已知发布门） | 已合并 |
| B17 | 基线绿：Windows ACL 预算 + ACL 复检 | `8c732631` | standalone-package 1/1（76.5s）；ACL 单测 1/1 | 已合并 |
| B18 | 平台 bundle 重建 | `3f2da145` | `release-platform-build --check` exit 0 | 已合并 |
| B19 | 原生 production 配置统一 | `637690f2` | production-config 39/39；native-product 2/2 suites/48 tests | 已合并 |
| B20 | 离线套件全域 loopback 守卫 | `8ae979bc` | offline-guard 8/8；standalone-package/workbench/native-stream 全过 | 已合并 |
| B21 | 扩展包模板校验 | 扩展仓 `e9ea28c` | 153 包 critical 0 / inventory 53；15/15 测试 | 已合并（扩展仓） |
| B22 | 前端边界 lint | `8ac65ceb` | 治理门 16/16；deletion control 覆盖 node:fs 与 localStorage 违规 | 已合并 |
| C1 | 签名 stableStringify 三份合一 | `c4204c8d` | canonical 33/33；三份旧实现 96/96 向量一致 | 已合并 |
| C2 | UI 数字格式化三份合一 | `48295c1a` | standalone-format 79/79；typecheck | 已合并 |
| C3 | 工厂/profile/builtin 契约门 | `151f1c70` | 真实 critical 0；deletion control 2 类 | 已合并 |
| C4 | native 测试注册补全 | `a0520ad5` | 新增 6 套 90/90；native 10/10 套 151/151 | 已合并 |
| C5 | 市场请求 owner（ARCH-012 缺失） | `b372ab32` | source 27/27；修复旧 GET 覆盖 installed | 已合并 |
| D1 | 管理请求传输合一（ARCH-013） | `a0bd64f7` | transport 14/14；management 23/23；workbench 10 组 | 已合并 |
| D2 | 池生命周期控制器（ARCH-015） | `095e50ba` | pool-controller 15/15；standalone-channels 22/22 | 已合并 |
| D3 | artifact 写前预检（ARCH-017） | `4ed05303` | artifact-consumer 23 pass/2 skip；sync --check | 已合并 |
| D4 | 客户端确定性/渠道/DICT 门 | `e0da485a` | client-determinism 11.4s；DICT 三语言值不变 | 已合并 |
| E1 | 首次启动 ACL/内置包预算 | `23d8420e`、`6a50c893` | ACL 单测 1/1；standalone-package 直跑通过 | 已合并 |
| E2 | 慢机测试可靠性 | `78b6a968`、`d7d2e439` | bun-fetch 1/1；Windows suite 上限 180s | 已合并 |

## 里程碑验证（2026-12-06）

- `node scripts/test-all.mjs --mode contributor` → **171/171 suites passed**（本轮最终验证：3.0.0 基线 + 第二批治理 + 慢机预算修正）。
- 中间批次曾出现 169/171 的随机 2 套件失败；失败套件单独运行均通过，最终无并发干扰的全量运行为 171/171。
- `node scripts/build-client.mjs --check` → OK（35 fragments，936,181 bytes）。
- `node scripts/build-standalone-ui.mjs --check` → exit 0。
- `node scripts/release-platform-build.mjs --check` → exit 0。
- `node scripts/architecture-governance-test.mjs` → 12/12，含 deletion control。
- `node scripts/retry-after-test.mjs` → 301/301。

## 3.0.0 并发发布后的基线重放（2026-12-06）

- 治理过程中检测到同一工作区出现 3.0.0 发布记录；重新 fetch 后 `origin/main` 从 `5a441a83` 前进到 `04976f4c`（4 个提交，含 `release: 3.0.0` 与 `feat(extensions): install the published market through the store (2.9.4)`）。
- 已在 `arch/dev-merged-20261206` 合入 `04976f4c`；冲突只在 `sources/config.mjs`（3.0.0 改成 native-first）与对应测试、以及生成物 `dist/`。解决方式：扩展 `registry-locators` 同时导出 base 列表；native/legacy 两种 source 共享同一组 base；dist 由生成器重建。
- 合入后发现并修复：`candidate-installation.test.mjs` 未注册（治理门按设计拦下，已加注册）；`release-package` 的 dist 与 Git 选择不一致（重建后通过）。
- 3.0.0 的 `packages/standalone/web` chunk 名与本轮客户端构建产物一致，说明客户端确定性构建与发布产物对齐。
- 全量首跑出现 `tui`/`headroom` 两个并行时序偶发失败，单跑均 1/1 通过；重跑全量 **160/160**。这类固定端口/时序 flake 已记录为已知测试基础设施风险，不计入产品回归。

## 已知门禁边界

- B20 后续修正：`redirect:'error'` 会误伤合法同源 302，已改为手动跟随且每跳校验；`Request` 对象必须原样传入否则会丢失 method/headers/body；`net`/`dns` 进程内拦截会误伤 TUI LAN relay，已收窄为 `fetch` + `http(s)` 守卫（LAN/RFC1918 与 RFC2606 保留域名放行）。最终 **159/159**。

- `feed/manifest.json` 是发布门：本治理分支改动了 shipped 文件且未获签名/发布授权，因此 `node scripts/build-manifest.mjs --check` 预期失败；`--mode contributor` 不包含该门。发布批次必须重新生成并签名。
- `packages/standalone/web` 的旧 chunk 已随客户端构建批次重建（`78710365`）。
- `build-standalone-ui --check` 通过（exit 0）。

## 待确认 / 阻塞（需要产品决策）

| 项 | 事实 | 需要的决定 |
| --- | --- | --- |
| 安装/升级热重绑 | 已用 probe 稳定复现：新装/升级后 auth=PROVIDER_UNKNOWN/POLICY_DENIED，模型目录仍用启动 snapshot | 采用 candidate close/reopen authority，还是给 auth 增加 `replaceProvider`；会话取消与持久化语义见 `records/REBIND-DESIGN.md` |
| 扩展仓 31 个历史 CRLF 制品 | 55 个文件已提交 CRLF；新构建规范化为 LF 后 digest 不同 | 是否授权一次性重签迁移（当前禁止执行） |
| 市场默认 registry | native index 已签，但主仓默认仍 legacy `registry.json` | 是否切换默认；需要真实分发验证与回滚方案 |
| 发布 manifest | 本分支改动 shipped 文件，`feed/manifest.json` 未重新签名 | 发布批次需要签名密钥与授权 |
