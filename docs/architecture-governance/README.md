# 架构治理入口

本目录是本仓库架构治理的唯一入口：权威实现映射、待治理任务池、批次进度与架构决策记录（ADR）都在这里。它不替代产品范围与交付状态；`PROJECT_STATE.md` 仍是产品状态记忆。

## 当前基线（2026-12-06）

| 项 | 事实 |
| --- | --- |
| 主仓基线 | `origin/main` = `04976f4c`（2026-12-05，3.0.0 发布后重签） |
| 本轮开发分支 | `arch/dev-merged-20261206`（起始于 `5a441a83`，已合入 3.0.0 / `04976f4c`；本地，未 push） |
| 隔离 worktree | 仓库根目录下的 `.ofm-arch-dev` |
| 扩展仓基线 | `origin/main` = `568d634`（2026-12-05，`chore: rebuild and sign the extension registries`） |
| 扩展仓开发分支 | `arch/ext-dev-baseline-20261206`（本地，未 push） |
| 历史治理分支 | `refactor/ofm-architecture-entropy`（`cbd7c917`）：**归档参考**，其本地 PASS 结果不自动适用于本基线 |
| 起始基线 | `5a441a83`（本轮开始时 `origin/main`）；`arch/dev-baseline-20261206` 保留为 3.0.0 之前的检查点 |

### 为什么历史 PASS 不能直接复用

历史治理分支与本基线已双向分叉（相对 `origin/main`：落后 41 个提交、领先 56 个本地提交）。同一个文件可能已经被远端的新一轮 UI 重建/渠道修复覆盖。规则：

- 历史提交只能作为**实现参考**，移植后必须在当前基线重新跑对应测试；
- 文档里的 PASS/NOT_RUN 必须绑定「代码线 + 提交 + 日期 + 套件集合」，否则视为历史快照；
- 不允许因为历史文档写了 PASS 就把当前基线标记为已修复。

## 仓库与源码所有权

| 能力/资产 | 权威位置 | 消费位置与边界 |
| --- | --- | --- |
| DSH 产品入口 | 主仓 `index.js` | 装配公共运行时；不复制独立服务业务逻辑 |
| 独立服务入口 | 主仓 `packages/standalone/service.mjs` | 通过 `startStandalone` 暴露同一能力 |
| 桌面端 | 主仓 `packages/desktop/service-host.mjs` | 复用独立服务，不是第三套业务实现 |
| 公共运行时 | 主仓 `src/core/runtime.js` | 原生 candidate、auth、provider-state、transport |
| 产品模型桥 | 主仓 `src/plugin-platform/product-models.mjs` | 模型目录、账号选择、执行桥接与账本写入 |
| 插件平台 | 主仓 `src/plugin-platform/**` | loader/runtime/rpc/candidate/production/transport/install/sources |
| 可选 Magpie 进程监管 | 主仓 `src/magpie/product.mjs`、`src/magpie/posix-supervisor.mjs` | DSH 与独立端共用工作台工厂，POSIX 监管进程维护私有后代登记表 |
| Local Hub 装配与模块注册 | 主仓 `packages/local-hub/registry.mjs`、`packages/local-hub/index.mjs` | standalone 单次装配；显式工厂、重复 ID 拒绝；桌面复用同一入口（ADR-0004） |
| Local Hub 作业、事件与私有状态 | 主仓 `packages/local-hub/jobs.mjs`、`packages/local-hub/events.mjs`、`packages/local-hub/store.mjs` | 一个作业状态机；有界 SSE 重放和终态摘要；文件安全复用 helpers/filesystem |
| Local Hub 下载、目录与能力 | 主仓 `packages/local-hub/downloads/`、`packages/local-hub/catalog/`、`packages/local-hub/contracts.mjs` | B1 拥有下载/签名目录；registry 拥有能力登记；模型调用仍走既有 aggregate/local-models |
| 插件 SDK 源码 | 主仓 `packages/plugin-sdk/` | 扩展仓 `sdk/` 是锁定分发副本，更新必须同步 |
| F06 制品库 | 扩展仓 `scripts/artifact-lib/` | 主仓 `src/plugin-platform/artifacts/consumer/` 是锁定副本 |
| 原生包源码 | 扩展仓 `packages/*` | 经 artifact 构建进入 registry 与锁定 bundle |
| 旧渠道 pack | 主仓 `vendor/channel-pack/src/` | 生成 `vendor/channel-pack/pack.js`，再生成 `packages/standalone/channels/business.mjs` |
| 生成制品 | `src/core.js`、`src/token-saver.js`、`src/plugin-platform/dist/**`、`packages/standalone/web/**`、`packages/standalone/channels/business.mjs` | 只允许由生成器重建，不允许手改 |

## 做什么用哪个

新增或修改能力前先查这张表。表中没有的能力，先补表再写代码。

| 要做什么 | 权威实现 / 应用入口 | 使用边界 |
| --- | --- | --- |
| DSH 可选宿主服务 | `index.js` 装配，`src/trust.js` 绑定连接鉴权，`src/reload.js` 查询加载器 | 仅硬依赖 llm。按宿主选择一个关联服务键，保留宿主拒绝结果与热重载缓存检查。 |
| 加入 OFM 交流群 | 群信息与二维码路径由 `src/community.js` 统一提供，复用 `vendor/channel-pack/src/raccoon-qr.ts` 编码 | 独立端顶栏、命令面板及反馈页打开同一弹窗，DSH 关于、页脚及反馈页进入同一页。仅在本地生成 SVG。 |
| 反馈服务迁移 | 插件 `src/feed.js`、独立版 `packages/standalone/feedback.mjs`、服务端 `server/feedback/server.mjs` | 两端同步默认地址与证书范围，保留自建覆盖，独立于 EAC 凭据 |
| 自带 Key 的聚合模型 | `src/providers/registry.json` 声明，`src/providers/index.js` 的 `modelFormat` 与 `providerFormats` 解析，`src/aggregate.js` 组装和发送 | 目录与请求取同一协议。仅内置记录可用 `responsesModels` 指定完整模型 ID。发现结果和用户设置不能改写协议或领 Key 地址。 |
| EAC 免费模型清单 | `src/core/runtime.js` 的 `startSealedRefresh` 和 `refreshSealedLane` | 插件与独立服务在启动时启用同一套 30 分钟轮询，桌面复用独立服务。手动刷新和首次加载共用清单请求。 |
| 判断账号是否可准备 | `src/plugin-platform/product-models.mjs` 的 `canPrepareAccount`（本批统一） | 只允许 `enabled` 且 `ready`/`expired`；不得放宽到 disabled/无凭据 |
| 校验 candidate 读结果 | `src/plugin-platform/candidate.mjs` 的 `validateReadResult` | host 与 worker 两条读路径共用；不按调用来源放宽 |
| 提交生产状态 | `src/plugin-platform/production.mjs` 的 `statePort` | 先 draft 后持久化，成功才替换内存；保留 version 1 格式 |
| 表达未知用量 | completion 写入 `record.noUsage`，账本按未知处理 | 缺 usage 与真实零必须分开 |
| Chat 工具续写的思考回放 | `src/messages.js` 的 `prepareChatReplay` | 聚合与订阅在最终地址确定后核对宿主来源标记和紧邻的工具结果。公共投影不补造字段。 |
| 流终态判定 | `src/plugin-platform/stream-terminal.mjs` | adapter/transport 共用；非 Chat reason 的协议差异保留 |
| 放弃未读取的 HTTP 响应体 | `src/response-body.js` | 仅在调用方不再使用响应时调用。正在读取的流由持有 reader 的代码负责释放。 |
| OpenAI 音频入口 | `src/forward.js`、`src/audio-http.js` | 独立端监听和管理页共享进程内配额，插件使用同一协议处理器。LAN 和 Gemini 沿用文本目录。 |
| EAC 语音、图片准入与本地目录 | `src/multimodal.js`、`src/adapter.js`、`src/local-models.js` | 管理页复用现有鉴权、聚合目录和设置写入。合成演示由 `scripts/multimodal-demo.mjs` 显式启动。 |
| Local Hub 模块、能力与管理 API | `packages/local-hub/registry.mjs`、`packages/local-hub/contracts.mjs`、`packages/local-hub/api.mjs` | 单一显式模块/引擎/能力表；available 必须有真实证据；路由仅接受特权管理会话 |
| Local Hub 长操作与事件 | `packages/local-hub/jobs.mjs`、`packages/local-hub/events.mjs`、`packages/local-hub/store.mjs` | 下载/安装/启动/生成共享 Job、取消、日志和终态持久化；不替代 provider-state/生产 statePort |
| Local Hub 模型和引擎下载 | B1 的 Local Hub downloads/catalog 模块（接入后登记具体路径） | 一份可恢复下载/签名目录；复用 `src/plugin-platform/helpers/filesystem.mjs` 与 `src/plugin-platform/sources/security.mjs`；不复制 Magpie 私有发布协议 |
| Local Hub 推理入口 | Local Hub gateway → `src/local-models.js`、`src/aggregate.js` | 复用既有 `/v1/*` 监听；临时凭据只在宿主内存中；端口和令牌不进入 DTO/设置 |
| Local Hub Agent 宿主端口与资源选择 | `packages/local-hub/shared/agent-host.mjs`、`packages/standalone/library.mjs` | 现有监听器挂载 scoped MCP；仅管理的客户端或宿主显式选择的目录；资源按 clientId 隔离并复用现有事务与 manifest；缺少播放或视觉选择时 NOT_READY |
| 定位本机 Bun | `src/bun-fetch.js` 的 `findBunExecutable` | 插件、独立端与模型测试共用。显式路径及 PATH 优先，pnpm 和 Yarn Classic 目录用于补查原生可执行文件。 |
| 发布文件预算 | `src/updater.js` 的 `MAX_FILES` | 发布声明与载荷展开共用同一上限 |
| Windows 桌面自更新 | `packages/standalone/desktop-update.mjs`、`packages/desktop/src-tauri/src/update.rs` | 独立服务下载并校验安装包，桌面端复核后交给系统 PowerShell，确认就绪才退出。与 DSH 插件升级分开。 |
| 通用版本比较 / manifest 降级 | `src/semver.js` | 不合并 SDK legacy-semver（解析语义不同） |
| 签名规范化 | `src/updater.js` / `src/plugin-platform/sources/security.mjs` 的 `stableStringify` | 与 artifact canonical 是两个协议域，不合并 |
| 内置扩展首次装载与更新 | `src/plugin-platform/production-bundle.mjs`、`src/plugin-platform/builtin-catalog.mjs` | 先校验随包归档，再按摘要暂存扩展目录。桌面版、独立服务和插件共用。 |
| F06 artifact canonical | 扩展仓 `scripts/artifact-lib/`；主仓 consumer 是锁定副本 | 只通过黄金向量对齐，不改生产实现 |
| 浏览器半端共享页面 | `client.js`（生成物）与 `client/`（源码分片） | 独立端通过 `scripts/lib/standalone-shared-ui.mjs` 装配；禁止再复制一份页面实现 |
| 任务选模事实筛选与排序 | `src/model-guide.js` | 桌面直接导入；插件由 `scripts/build-client.mjs` 嵌入同一纯函数，只使用目录事实与本机测量，不计算模型质量分 |
| 排行榜页面状态、登录轮询与授权门禁 | `src/leaderboard-session.js` | 桌面直接导入；插件由 `scripts/build-client.mjs` 嵌入同一实现。只调用 `docs/leaderboard/LOCAL-API.md` 的本地接口，不含界面与文案，服务端规则仍以 `src/leaderboard/` 为准 |
| 排行榜宿主会话、注销与数据投影 | `src/leaderboard/api.mjs` → `service.mjs`、`local-store.mjs`、`client.mjs`、`dimensions.mjs` | 两端共用宿主检查，会话库独立于扩展账号。旧 `collect.mjs` 只保留给 `scripts/leaderboard-test.mjs` 的本机账本兼容回归，独立端打包清单仍包含它，生产入口无调用。榜单和个人名次仅使用远端结果。 |
| 启停可选 Magpie 工作台 | `src/magpie/product.mjs` → `src/magpie/host-launcher.mjs` / `src/magpie/launcher.mjs` | 两个产品入口共用；POSIX 由私有登记表确认进程和端口；Windows 延迟到显式启用时，使用宿主审阅的 Node 运行时并通过现有 Job 路径确认进程树。 |
| 旧渠道登录/额度 | `vendor/channel-pack/src/` | 与扩展仓 API3 包不是等价副本；同名不代表同协议 |
| 账号请求健康度 | `src/account-health.js` 分类，`src/health-stats.js` 记录，`packages/standalone/account-health.mjs` 汇总 | 账号受限与普通限流、模型不可用分开统计，切号与冷却由渠道决定。 |
| 市场 registry 默认地址 | `src/extensions.js` 与 `src/plugin-platform/sources/config.mjs` | 同一静态 locator 数据，只保留一个来源（迁移中） |
| 查看市场版本历史 / 回滚 | legacy：`src/extensions.js` 的 `installedHistory`/`rollback`；native：`sources.versions` + `src/plugin-platform/install/index.mjs` 的 `history`/`rollback` | 两个协议域；页面只做投影适配，不复制安装状态；native 默认未接线 |
| 渠道启用/停用 | 待产品确认（当前 `store` 的 `hiddenModelIds`/`visibilityPolicy` 是广告展示，不是渠道开关） | 需要 `(packageId, providerId)` 级持久策略 + 单一写入口；不得在 UI 另存一份 |
| 过期账号自动刷新 | `product-models` 的 `canPrepareAccount` → `candidate` 的 `beforeRequest` → 渠道 `adapter.refresh` | 产品准入已修；能否刷新取决于渠道 hook/adapter 是否接通 |

## 不可合并的语义边界

以下看起来相似，但属于不同协议/产品，不得为「统一」而合并：

1. 签名 `stableStringify`（`[undefined]` → `[null]`）与 F06 artifact canonical（`[undefined]` → `[]`）。
2. 通用 `src/semver.js` 与 SDK `legacy-semver.mjs`（连字符/下划线行为相反）。
3. `production` 的 `statePort` 与运行时 `providerState`（持久化、权限、恢复语义不同）。
4. prepare 准入、即时凭据授权、UI 展示状态（`ready/expired/disabled/unknown` 不是同一个状态机）。
5. 旧 `vendor/channel-pack` 渠道与扩展仓 API3 包（协议与账号模型独立）。
6. 生成 bundle（`src/core.js`、`business.mjs`、`dist/*`）与它们的源码。

## 工程规则

- **单一权威实现**：同一语义只保留一份实现；迁移完成前旧实现不得删除。
- **删除优先**：每引入标准实现，必须迁移全部调用方并删除被替代实现，或记录保留原因。
- **Deletion Test**：删除一层抽象后，如果复杂度扩散到调用方，说明抽象有价值；否则删除。
- **生成物纪律**：生成物文件头必须标注 `GENERATED`，并存在对应的 `--check` 门。
- **UI 边界**：UI 不得直接持久化业务状态；独立端前端的 `localStorage` 只允许 `ofm-lang`、`ofm-theme`、`ofm-motion`、`ofm-workflow-plan-model`、`ofm-code-review-workspace`、`ofm-agent-graph-view`、`ofm-agent-graph-fold`、`ofm-agent-graph-follow`、`ofm-agent-favorites` 这些已登记 UI 偏好键（见 ADR-0005），新增键必须显式更新治理门白名单与 ADR/README。前端禁止导入 Node 的 `fs`、`child_process`、`net`、`http`、`https`、`tls`、`path` 运行时模块（含 `node:` 前缀与子路径）；用户命令文案中的模块名不算依赖。
- **测试先行**：热点模块没有行为基线时，先补测试再重构。
- **禁止无价值搬迁**：不合并语义不同的概念，不为形式统一搬目录。
- **离线测试出网**：`scripts/test-all.mjs` 默认注入 `scripts/lib/offline-preload.mjs`，拦截 `fetch` 与 `http(s).request/get` 的非 loopback 目标，并向 Node 后代进程强制注入；原始 `net`/`dns` 调用不在进程内拦截范围，涉及 LAN/代理的套件必须保持 loopback/RFC1918 目标。

## 子代理并发与安全

- 并发槽位以每轮运行时系统提示为准（当前为 10 个，含主控），本文件不写死历史值。
- 每个子代理必须独占隔离 worktree 或明确文件域；派发时声明禁止 push / fetch / 联网 / 安装 / 读取凭据。
- 子代理只能提交到自己的本地分支；由主控核验 diff、测试数字与 deletion control 后合并。
- 任何要执行的脚本先静态审阅；发现外发、base64 执行、读取用户目录等模式时停止并报告。

## 使用入口

- 接新任务：先读 `TASK_POOL.md`，再读 `PROGRESS.md` 的当前批次。
- 记录架构选择：新增 `adr/NNNN-*.md`，不改写历史 ADR。
- 交付对照：`DELIVERY.md` 维护「前后对比 / 发现的 bug / 权威实现表 / Agent 实测」。
