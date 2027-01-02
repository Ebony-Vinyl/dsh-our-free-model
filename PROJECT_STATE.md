# OFM 项目状态记忆

## 2027-01-01 更新源可选、代理更新、NPM 源与跨源续装（issue #1500 / #1535）

用户指令：更新链路支持走用户代理/系统代理，更新源可选（官方 / GitHub / 镜像 / NPM），界面可选，一个源失败可换源接着装。基线 `origin/main` `5c5f9b4c`，工作区未提交、未 push。未改版本号、未发布。

| 层面 | 落盘与验证 |
| --- | --- |
| 代理 | 新增 `src/proxy-env.js`（从 eac.js 抽出的环境/Windows 系统代理解析，eac.js 复用）；新增 `src/update-fetch.js`（`updateFetch`：显式设置 → HTTPS_PROXY/HTTP_PROXY/ALL_PROXY（守 NO_PROXY）→ Windows 手动系统代理（守 ProxyOverride）→ 直连；宿主替换 global fetch 时让位）；`updater.js`/`desktop-update.mjs`/`release-notes.mjs` 默认 fetch 改为 `updateFetch`；已加入 package.json files；独立端/桌面经同一模块生效 |
| 更新源 | `updateSource` 设置（auto/official/github/mirror/npm，默认 auto，store 默认值 + index.js 白名单/sanitize/publicSettings + POST /settings 接线）；`manifestSourcesFor`；镜像新增 `v4.gh-proxy.org`；gh-proxy 来源 `stagedFileSources` 支持同 SHA 回退；`updater.js` 的 `PluginUpdater.check` 支持 npm（npmjs → npmmirror 元数据 → stable 指针/tag 签名清单 → tarball） |
| NPM 源校验 | `parseNpmRelease` 锁定 registry.npmjs.org/npmmirror + 精确 tarball 路径 + sha512 integrity；`npmArchiveFiles` 解包后还原 scoped→bare 三处注册字面量与 package.json，再按签名清单逐文件 size/sha256 校验；任一不符即拒绝；`stageRelease` 支持 `npmRelease` |
| 续装 | `stageRelease` 不再整目录清除：保留哈希通过的已下载文件并清理其余，换源/重试只下载缺的文件；已更新受影响的 updater-test 断言 |
| UI | 升级面板新增更新源下拉（含提示：失败可换源续装），切换即保存并自动触发一次检查；i18n zh/en/ru；client-lint INDIRECT 白名单 |
| 验证 | 新增 `scripts/update-sources-test.mjs`（10 项，已登记 test-all）；`updater-test` OK、`stable-channel-test` 12/12、`desktop-update-test` 31/31、`upgrade-ui-test` 30 项、`eac-egress-settings-test` 4/4、`egress-test` 113/113、`egress-settings-test`、`scoped-publish-test` OK、`release-notes-test` OK、`update-cadence`/`update-prompt` OK、`build-client`/`client-lint`/`build-standalone-ui` 通过；生成物 client.js 与 packages/standalone/web 已重建 |
| 桌面端更新源 | 用户追加要求“桌面端自更新也加源选择”。`desktop-update.mjs`：`source` 支持 `auto/official/mirror`（无 npm：npm 不分发桌面安装包，UI 提示）；镜像源用 Ed25519 签名的 `channels/stable.json`（经 jsDelivr/gcore/gh-proxy 读）取版本，安装包与 `SHA256SUMS` 只从 `gh-proxy.com` / `v4.gh-proxy.org` 的 `<mirror>/https://github.com/<repo>/releases/download/...` 取；`auto` 在官方 API+网页都失败时回退镜像；镜像间自动切换、断点续传（保留 `installer-<sha>.part`，验证前缀哈希后 Range 续传，跨源共享偏移）；非官方域名/路径拒绝；持久化 `desktopUpdateSource` 设置（store 默认 `auto`、standalone management 校验/回显、前端“更新”页下拉 + 切换即保存并重查、zh/en i18n）；`management.mjs` 把 source 传给 updater |
| 验证（补充） | `desktop-update-test` 36/36（新增：源归一化、镜像签名发现+仅镜像取资产、auto 回退镜像、官方中断后切镜像续传、镜像间切换；停滞/超时保留 .part 断言更新）；`standalone-management-test` 31/31、`standalone-frontend-test`、`standalone-settings-host-test`、`packages/standalone` typecheck、`build-standalone-ui --check` 通过；`release-notes-test` OK |
| 未做/边界 | #1535 仍需报告者日志/DSH 版本定位，未改代码；真实网络下 npm/镜像/桌面镜像下载未验证，仅离线夹具；镜像下载未经 Tauri Rust 侧改动（安装器仍按 `ready.json` 校验 `installer-<sha>.exe`） |

## 2027-01-01 自定义供应商、路由组与工作台方案（集成分支）

集成基线：`origin/main` `ce5fa88e`；分支 `feat/custom-providers-routing-profiles`，待 PR 合并。WIP 中已被主线吸收的审计修复、排行榜重做和 Magpie/90 客户端改动未回退。

| 层面 | 本轮完成与证据 |
| --- | --- |
| 自定义供应商与多 Key | `src/providers/index.js` 校验并归一化自定义供应商（ID、格式、URL、模型、header 白名单，拒绝 WorkBuddy/CodeBuddy/华为云等排除渠道）；`src/aggregate.js` 接入自定义 provider、多 Key 加权轮转与 scope；DSH `index.js`、独立端 `providers.mjs`/`providers.tsx`、聚合页与 `/providers/custom` 路由已接线；`scripts/custom-provider-test.mjs` 10 项通过 |
| 路由组增强 | `src/combos.js` 新增 `fast`（按首 token 延迟）、`stays`（off/turn/session/strict）、`listed:false`、`context`/`compact`、`explainCombo` 与同模型跨供应商自动配对；`src/core/runtime.js` 提供延迟输入；DSH/独立端路由编辑与导入导出已接线；`scripts/combo-stays-test.mjs` 6 项通过 |
| 工作台模型与方案 | `workbench.mjs` 支持每客户端模型清单、收藏、方案保存/应用/删除与运行中改模型；`management.mjs` 为受限清单签发模型白名单网关 Key；`agents.tsx` 合并主线 90 个适配器 UI 与模型选择器/方案条；`src/plugins.js`、local-hub 描述符与文档移除 CC Switch/Codex++ |
| DSH 入口与治理 | DSH Agent 管理入口指向 Studio 的 `clients` 页面；收藏键 `ofm-agent-favorites` 已登记治理白名单、ADR-0005 与 README；新增 `evals/fleet/**`、`.agents/skills/ofm-workspace`、`.zcode/agents/ofm-ui-audit.md`、`scripts/agent-search.mjs` |
| 生成物与验证 | `src/core.js`、`client.js`、`packages/standalone/web/**` 已重建；`build-client`/`build-standalone-ui`/`build-legacy-payload --check`、`client-lint`、两端 typecheck、architecture governance 20/20、workbench 27、workbench-library 20、workbench-management 13、plugins 58、standalone-management 31、aggregate 与 aggregate-wiring、release-package 6 通过 |
| 验证边界 | 全量 contributor 套件因运行过长主动中止，未宣称整套通过；已跑定向回归与生成物门。真实上游账号/模型调用未在本轮重跑。 |

## 2026-12-27 LLM slop audit 优化批次（两仓本地未提交）

来源报告：`D:\our free model\.slop-audit-20261227\merged\SUMMARY.md` 与 `BUGS.md`。用户范围指令：完成该报告优化，Magpie 登录掉线由用户自行解决不处理；`ofm-extensions/packages/trae/**` 为用户既有改动未触碰；`vendor/ofm-native/active.json` 锁定 bundle 未重建。

| 层面 | 本轮完成与证据 |
| --- | --- |
| 主仓候选源码 | 修复审计确认的 10 条高危（升级清扫误删源码目录/测试、`installed.json`/`secrets.json` 损坏覆盖、Qoder 409 无限重试与 queue 误报 AUTH、MiniMax 全冷却回落默认凭据、EAC socks5/系统代理读取失败静默直连、`security.mjs` sidPromise 缓存拒绝态、code-review 漏报截断、QQ `ctx.withStateKey` 密钥白名单与 `INBOX_FULL` 重连致命化、市场内置兜底补全 17 包）及 27 中 / 6 低中的绝大多数（worker 统计今日/授权闸门、lb-bridge AES-GCM 重启解密、leaderboard 本地写盘失败抛错/UTC+8 trustedDays/老桶 unknownTokenCalls 回退、minimax/zcode `sawToolCall` 字段、cline 双请求合并、qiniu/语音 voice 校验、下载 ENOENT 映射、router `/llm/stop` modelId、zcode/cline 状态与预览、quota-center 失败 stale、EAC pool stale 标记、客户端前端表单 dirty/弹窗独立 host/导出 revoke 延迟/俄语 155 键等） |
| 主仓新增与同步回归 | 新增/注册 `audit-root-safety-test.mjs`（15/15）、`audit-upgrade-safety-test.mjs`（7/7）、`audit-extlock-safety-test.mjs`（全过），`test-all.mjs` 已登记 `audit-*` 与 `optional-workbench-routes`；`candidate.mjs` 修复同包多 `providerId` 共享 `signers` 名称冲突并新增 `candidate-product.test.mjs` 真实宿主 signer 测试；`updater-test.mjs` 完整通过（`updater-test: OK`）；修正 `production-ports` 默认 bundle 62 包过时断言（6/6）、`source-rewrite/010-test` session overflow 测试输入（37/37）、`workbench-*` 动态数量/可执行文件与 `subscription-ui-test` `loadChromium()` 跳过 |
| 主仓生成物 | `client.js`（build/lint/--check 通过）、`src/plugin-platform/dist/**`（`release-platform-build.mjs --check` 通过）、`src/token-saver.js`（`build-legacy-payload.mjs --check` 通过）、`packages/standalone/web/**`（`build-standalone-ui.mjs --check` 通过，67 资源）；两端 `typecheck` 通过 |
| 扩展仓候选源码 | 修复并测试：`mail-watch` 小时上限不消耗冷却、`kiro` 多行 JSON session 导入、6 个页面包显式 `null` RPC 输入拒绝、`zen-free` `reasoning_effort`→`reasoning.effort`、`companion` `preserveDocstrings:false` 注释/docstring 清理与 `projects` 原型键绕过（含 recall/cli）、模板 `selfTest` 真实 HTTP 自检与 `new-package.mjs` 无效 delete；全部对应 `contract.test.mjs` 及 `tests/*.test.mjs`（62/62）通过 |
| `providers-hub`（`F-E01-06-014`） | `host.mjs` 新增 `services.execute`（补齐 autoclaw 时间戳签名刷新、accio `modelCode`/`utdid`/`sg_k` 与 `body.path` token 绑定、AStudio 经 `sessionCookie` 拉 `bot/models/configs` 解析行级 `base_url`/`api_key` 并用 `astudio-key` signer 注入、允许回环测试 origin profile）；修复 `hub-astudio.chat` profile 缺 `origin` 污染全部 profile 匹配、`services.read.methods` 键名与宿主 `models.list`/`usage.read` 不匹配、`withCredential` 回调参数形状、`unwrapResult` 对裸 JSON 响应误剥 `.data`、`UsageSnapshot.fetchedAt`/`resetsAt` 整数契约、`prepareMonkeycode` 依赖请求顶层 `providerId` |
| 验证边界 | `providers-hub` 经 `createProductionNativeCandidate` + `openCandidateHost` + 真实 vault/transport/TLS 回环完成全部 11 个 provider 的 `request.execute`、`models.list`、`usage.read` 集成测试（`src/plugin-platform/tests/providers-hub-host.test.mjs`，因依赖兄弟仓源码与 443 端口，按 `// governance: not-registered` 作本地专用测试保留、不纳入 CI `test-all.mjs`）。上述扩展改动均处于候选源码层：扩展仓 `artifacts/`、`native-registry.*`、主仓 `vendor/ofm-native` 锁定 bundle 均未重建，真实上游账号仍为 `NOT_RUN` |
| 未处理/基线说明 | `scripts/source-rewrite/001-test.mjs` 与 `015-test.mjs` 为 2026-11-22 冻结基线门（依赖本机未跟踪的 `工程控制/ORIGIN-REWRITE-01` 快照、行号锚点与已退役 `nvidia_nim` 等历史断言），未按当前 122 包目录硬改；`docs/architecture-governance/README.md` 中另一并行会话新增的 `scripts/agent-search.mjs` 引用待该会话补文件 |

## 2026-12-27 免费模型用量排行榜（本地 + 香港服务端）

| 项目 | 事实 |
| --- | --- |
| 产品面 | 新增独立 `用量排行榜` 页：EAC Token Top 100（今日/昨日/本周/本月/全部）、Token 概览、个人排名、贡献/公开授权、昵称、删除、设备码登录；只统计 OFM EAC 免费渠道 |
| 两端入口 | 独立端/桌面：`packages/standalone/frontend/leaderboard.*`，页面 id `leaderboard`；DSH 插件：`client/src/60-pages/43-leaderboard.js`，TABS/导航/文案/样式已接线，`client/parts.json` 已登记 |
| 数据链路 | **客户端零上传**：EAC 网关为每个已同意 GitHub 用户懒创建独立 Sub2API key，排行榜服务只读该 key 的 `usage_logs`，按 `consent_since` 之后的 UTC+8 日汇总 input/output Token；不存模型、渠道、请求、prompt、响应或真实身份 |
| 服务端 | `server/leaderboard/**` 已部署到香港 `64.178.100.105`，Caddy `/leaderboard/*`，Postgres 库 `ofm_leaderboard`，systemd `ofm-leaderboard.service`，每日备份 |
| 服务端验证 | `npm test` 11/11；health 200 schema 3；正向 bridge：同意 subject → 建 Sub2 key → 真实调用 14/3 Token → `/internal/sync` 只导入该 subject → 清理；未同意 resolve=null 且不建 key；故障注入 leaderboard 不可达时 EAC auth/models 仍 200/401 无 502；生产六表全 0、api_keys 仅网关 key；feedback/EAC/sub2api/opencode2api 路由保持 200 |
| 本地验证 | `scripts/leaderboard-test.mjs` 4/4（无上传、个人统计、登录/授权/读/删除、缓存）；`standalone-management` 28/28；`native-product-models` 47/47 + failover 3/3；usage-read-model 1/1；account-channel 9/9 + 23/23；typecheck、client build/lint、standalone UI build/check、architecture governance 20/20 |
| 真实数据 | 生产榜当前为空：客户端不上传，服务端只在真实同意用户产生 EAC 调用后才同步其 key 的 Token |
| 真实 GitHub 登录 | 已完成真人 device flow：`poll ok` → `/v1/me` 返回默认关闭的 profile；GitHub token 读取 `/user` 后丢弃。随后删除测试用户/会话/设备记录/全部用量，生产表计数全 0 |
| 证据 | `docs/leaderboard/CONTRACT.md`、`LOCAL-API.md`、`ARCHITECTURE.md`、`PRIVACY.md`、`TEST-REPORT.md`、`DEPLOYMENT-SERVER.md`；截图在 `D:\tmp\ofm-lb-ui-20261227\` |
| Git | 工作区改动未提交；`packages/standalone/web/**` 已由生成器重建；未 push、未发版 |

边界：排行榜统计的是 Sub2API 服务端记录的 EAC key 用量；客户端无法提交或抬高数字。服务端信任 EAC 网关的 subject→key 绑定，损坏网关可能错误归属，属于服务器信任边界。

## 2026-12-26 发版前 review（v3.2.7 已发布；本批须按 3.2.8 处理）

| 项目 | 事实 |
| --- | --- |
| 发布基线 | `origin/channels` 的 `stable.json` 已是 3.2.7、sequence 10、commit `c7f83f3e`；tag 的 `feed/manifest.json` 原始字节 SHA-256 与签名指针 `d2036179…` 一致。3.2.7 不能再发、不能移动 tag 或复用序号 |
| 本批 | 工作区改动（62 包渠道、额度中心、路由、网关 Key、Agent 配置、导航）不属于 v3.2.7；目标应为 3.2.8 / sequence 11 |
| 已修 | `ChannelSnapshot.kind` 契约违规；首装 bootstrap 300s→900s；TPM 累计与分块预扣；网关 Key 持久化失败回滚；额度阈值/0%/时间戳；渠道偏好去重；Agent 资源回滚恢复旧行；独立端额度页 i18n/设计令牌；原生渠道在 CLI 默认开启；路由组导入 weights；ChannelsPage `summary.data`；Key 创建防重；导航折叠与焦点框 |
| 已验 | `native-bundle-upgrade` 75.1s/61 包；account-selector 39/39；quota-center 6/6；product-models-failover 3/3；product-models 47/47；library-agent-bindings 7/7；gateway-limits；plugins 58/58；client build/lint；两端 typecheck；Edge 截图（额度/路由/渠道/原生/API 接入） |
| 发版阻断 | 版本号仍 3.2.7 未授权提升；`vendor/ofm-native/bundle-d997…json.gz` 未跟踪；HEAD 落后 `origin/main` 2 个提交；`release-package-test` 需先提交 bundle；main 的 `build-manifest --check` 因冻结 3.1.2 入口预期失败，应在发布分支跑完整 manifest |
| 已知残余 | `test-all` 仍报环境/基线失败：legacy-upgrade、release-package、transition-upgrade、upgrade-ui、pool-controller、local-hub-structured、standalone-lan、aggregate-wiring；真实账号登录/额度/模型调用仍 NOT_RUN |

## 2026-12-26 渠道目录、额度中心、路由/网关与导航升级（本地未提交）

本轮基线 `73a4f071`。详细审计与实施报告见 [IMPLEMENTATION_REPORT.md](../.ofm-task-data/upgrade-audit-20261226/IMPLEMENTATION_REPORT.md)，渠道制品验证见 [CHANNEL_VERIFICATION.md](../.ofm-task-data/upgrade-audit-20261226/CHANNEL_VERIFICATION.md)。

| 范围 | 结果 | 验证边界 |
| --- | --- | --- |
| 渠道目录 | 旧渠道页固定 11 项已确认；默认 bundle 现为 `d99793f7…`（22 包最新版本 + 62 包并集），投影 106 条原生 provider 记录到插件和独立端，保留经典/原生来源切换 | 62/62 制品契约测试通过；生产 owner 测试通过；d722→d997 升级实测 61 个启用包并保留卸载决定；真实账号登录/调用未验 |
| 额度中心 | 新增统一 `quota-center`，含供应商卡片、账号子卡、官方/本地/未知来源、失败保留、历史、阈值、自动刷新；两端独立页面 | 额度单测 6/6；真实供应商额度未验 |
| 路由 | 新增六种账号策略与平滑权重、会话粘性、冷却、耗尽、首包前故障转移和脱敏决策日志 | 选择器 39/39、故障转移 3/3、原 product-models 47/47 |
| 网关 | 分权 Key 接入 `/v1/models` 与各推理路由；新增每 Key RPM/TPM/并发预算与按 Key 请求/失败/Token 用量；图片生成接入 Local Hub 媒体，编辑明确 501 | gateway limits 通过、按 Key 用量持久化通过；真实图片引擎未验 |
| Agent 配置 | 安装器合并绑定、预览差异、收据回滚、损坏配置可读恢复；独立端配置方案应用前新增差异预览对话框 | Agent 绑定 12/12、workbench/library/plugin-studio 通过 |
| 导航 | 独立端按工作台/模型/额度/路由/Agent/扩展/系统/关于重组；插件新增额度、Agent 工作区与扩展组；EAC 文案统一为“EAC 免费渠道” | 前端静态回归、typecheck、build 通过 |

渠道目录补充：原生渠道默认只显示账号渠道，工具提供方单独筛选；高频渠道按真实请求量自动置前，用户可多选排序、置顶/上移/下移和隐藏，偏好持久化在 `channelPreferences`。概览页新增 6 个常用入口和一个本地工作室入口。

默认 bundle 的合并与升级路径已落地：`builtin-catalog.mjs` 记录 d722 的完整包集和版本，`candidate-packages.mjs` 只补装从未出现过的内置包，用户显式卸载的包不会被重新装回。真实上游账号登录、真实额度、真实模型调用仍为 `NOT_RUN`，不能把锁定制品、契约测试或合成上游当成真实业务完成。

## 2026-12-20 工作流统一画布、实时子智能体图谱与合并 main（本地集成分支，合并进行中）

当前工作树正在把本地快照 `18c26eb4` 合并到最新 `origin/main` `094f66ae`；冲突尚未全部收口，以下为本地增量源码与验证边界，不把合并前结果写成合并后的最终交付。

| 位置 | 内容 | 验证状态 |
| --- | --- | --- |
| `packages/local-hub/workflows/*`、`packages/standalone/frontend/workflows/*` | 计划与工作流合并为一张统一画布：任务与流程节点同图，任务依赖与流程边可从两端拖动/重连，文档/看板按需展开；任务与节点卡片统一大圆角，展示职责、状态、模型、耗时、token、当前活动与最近工具 | 合并前本地快照：工作流全套 41/41；`activity.test.mjs` 3/3、`engine.test.mjs` 7/7。合并后待复验 |
| `packages/local-hub/workflows/{engine,executors}.mjs` | 运行节点实时遥测：`node.activity` SSE 覆盖 model/thinking/responding/tool_start/tool_end/usage；运行记录持久化 `model`/`activity`/`tools`（≤8）/`steps`/`usage`，工具提示只保留 ≤80 字符的安全摘要 | 同上（`activity.test.mjs`） |
| `packages/standalone/agent-sessions/**`、`agent-sessions.mjs`、`management.mjs` | 多 Agent 实时图谱后端：适配 Codex、Claude、DSH、ZCode、Qoder、Gemini/Qwen、OpenCode、Cline/Roo/Kilo、VS Code 系（Cursor/Trae/Qoder/Windsurf/Kiro）与通用 JSONL；按项目聚合父子层级、消息依赖、模型、状态、耗时、token 与最近工具；不可读格式保留运行态节点，不读取凭据 | 源码已落盘；合并后运行 `scripts/agent-sessions-test.mjs` 与接口验证 |
| `packages/standalone/frontend/agent-graph.*`、`agents.tsx`、`shell.tsx` | Agents 页子智能体图谱：卡片图/树形切换、运行中/全部过滤、单个智能体聚焦与同项目全量大图、折叠完成、跟随与详情面板；顶栏显示运行中/失败徽标；卡片集中呈现职责、状态、模型、耗时、token、当前动作与最近工具 | 源码已落盘；合并后跑 typecheck、静态回归与浏览器验收 |
| `packages/standalone/frontend/{code-review,memory-panel,local-hub/pages/*,local-hub/capability.css}` | Code Review、记忆与 Local Hub 页面（router/review/guard/research/vision）视觉与交互打磨：收敛装饰性小字与解释性文案、放大卡片圆角、减少嵌套卡片、统一反馈与减弱动效 | 源码已落盘；合并后验收 |
| `scripts/pack-standalone.mjs`、`scripts/registry-test.mjs`、`scripts/standalone-frontend-test.mjs` | 按 main + 本地合并目标合并打包与静态回归：纳入 `agent-sessions`、`studio.html`、NVIDIA/EAC capability；registry 测试改校验结构/能力证据/禁止项，不再硬编码失效数量；前端测试保留 Phosphor/动效/图谱与 main 首屏分包契约 | 合并收口时统一复验 |

本轮合并已确认 provider 注册表目标为 main 78 + 本地 44 = 122 家、839 个模型条目：保留 main 的 `eac_models` 与运行期使用的 `src/providers/eac-capabilities.json`，已退役的 `nvidia_nim` 不恢复；本地 `src/providers/nvidia-capabilities.json` 仅作历史证据保留。`scripts/registry-test.mjs` 已按 `eac_models` ↔ `eac-capabilities.json` 做去 `eac/` 前缀归一化校验并通过（122/839）。

## 合并前本地增量摘要（2026-12-19 至 2026-12-20 早前）

- 新增 Workflow、Memory、Code Review、Retrieval、Guard、Router、Review、Research、Vision、Structured 模块与页面，以及 Agent CLI 生成计划、Markdown 文档/任务 DAG、`ofm-workflows` MCP（`plan` / `list` / `get` / `save` / `set_task_status`）和资源库「记忆」页签。
- 全站图标迁移至 MIT Phosphor Icons（移除 Lucide），保留 `prefers-reduced-motion` 与 `data-motion="off"` 双门控；侧栏使用滑行高亮；原生 `<dialog>` 恢复公共层居中。
- 上述模块在合并前本地快照有各自验证记录；合并 `origin/main` 后只补受影响入口与组合验证，不把旧结果扩展到合并后的制品。真实 CodeRabbit CLI/GitLab、真实上游账号与外部服务验收仍为 `NOT_RUN`。
- 历史 NVIDIA 号池探测记录以 [EAC 维护说明](docs/local-hub/eac-capabilities.md) 与下方 main 的 EAC 章节为准，2026-12-12 的旧号池细节不再作为当前状态。

## EAC 模型维护

旧配置仅在本机保留。直连、预览和依赖这些模型的远程操作已停用，返回 503。以下记录反映历史版本，当前接口以 [维护说明](docs/local-hub/eac-capabilities.md) 为准。

## 2026-12-13 两棵开发树合并与 EAC Star 门禁（本地集成分支）

集成分支 `integrate/eac-star-gate-20261212`，工作树 `D:\our free model\.ofm-integration-20261212`，基于 `fix/disclaimer-dialog-center-20261212`，合并主工作树 EAC 能力源码与临时工作树的弹窗居中修复。未 push，未发布。

| 范围 | 结果 | 验证 |
| --- | --- | --- |
| EAC 模型目录 | 42 条目录中 17 条实测可用（15 chat/vision/safety + 2 embedding）进入可选列表；25 条 404/历史/临时 503 保留在 `unverifiedModels` 并记录原因，不再进入 picker | `eac-capability-catalog-test` 8/8 |
| Star 门禁 | `postAggregateJson`/`postAggregateStreamed` 统一要求 EAC `authorized && starred`、状态新鲜；缺失/过期/无 lane/网关失败均在 EAC 上游前 403 `STAR_REQUIRED`；Local Hub 映射 403 `LH_FORBIDDEN` | star-gate、eac-ports、capability-wiring 17/17 |
| 前端 | Local Studio 新增检索、结构化、router/review 历史、guard 策略编辑与结构化决策、research 报告列表；导航 18 项；修复 `hubRequest` 默认 GET/POST 回归与 QQ 导航能力 ID；已测试的实验性能力可运行并保留 experimental 标记 | 七页 1440/820 浏览器验收、三操作通过 |
| Star UI | 插件端与独立端模型页在未授权时显示锁、EAC 登录与 GitHub Star 入口，禁用测试；EAC 未返回 repo 时使用默认仓库 | typecheck/build、浏览器锁定态 |
| DSH 内核 | peer 范围保留 0.2.2 系列并加入 `^0.3.0-rc.1`；适配 0.3 图片目标字段、账号池 `ctx.get`；`dsh-llm-legacy` 固定 0.1.5-rc.2 | 内核契约测试 5/5 |
| 安全 | 聚合成功/失败/流式 JSON 统一线性脱敏（含 Unicode 转义与键名，保留数字/布尔/null）、32 MiB 上限、总开关、EAC 已验证模型白名单与按实例授权；guard 冲突标签/重复键 fail closed、审计类别修复；WebP 去除 EXIF/XMP/ICCP；research 解析线性预算；retrieval 删除回收不可达分片 | guard 33/33、aggregate/embedding 33/33、star-gate/ports/wiring 17/17、research 27/27、retrieval 27/27、vision 11/11 |

全量 `packages/local-hub` 测试 455/455；`scripts/local-hub-capability-e2e.mjs` 六类能力与 embedding 通过；独立端 typecheck、UI build、插件 client build `--check` 通过。25 条未验证 EAC 模型没有进入 picker；真实 GitHub Star/EAC 授权与 EAC 上游未在本轮重新执行，17 条可用性沿用 2026-12-12 的真实探测证据。结构化预测仍为 `verified:false`，默认无 invoke；部分旧管理接口仍只在源码/API 层存在，未新增页面。

## 架构治理基线（2026-12-06，本地隔离 worktree）

- 基线：`origin/main` = `5a441a83`（2026-12-05）。
- 本轮开发分支：`arch/dev-baseline-20261206`，worktree `D:\our free model\.ofm-arch-dev`；扩展仓基线 `568d634`，分支 `arch/ext-dev-baseline-20261206`，worktree `D:\our free model\.ofm-ext-dev`。
- 基线验证：`node scripts/test-all.mjs --mode contributor` = 149/151；失败项 `workbench-management`（engine/start 500）与 `standalone-package`（Windows ACL 启动预算超时），均为基线既有问题。
- 历史治理分支 `refactor/ofm-architecture-entropy`（`cbd7c917`）与 main 双向分叉，只作实现参考；其 PASS 不自动适用于本基线。
- 治理入口与任务池见 [docs/architecture-governance](docs/architecture-governance/README.md)；本目录所有提交仅保留在本地，未 push。

## 2026-12-05 issue/PR 修复批次（本地）

本批在 `release/fixes-20261205` 上按修复组 cherry-pick，基于 main `8ff3402f`；未包含 UI roster 大改（留在本地 `fix-ui-models-20261205`）。

- 安装/加载：#1094/#1077/#1096/#1029 硬链接、#1080 LobsterAI 命名空间、#728 import 退避、#987 scoped 身份。
- 更新/签到：#1083 update cadence + auto-checkin fail-closed；#1082 uninstall 清理。
- 渠道：#990 30 分钟排队、#959/#994 ZCode 空 ack、#1055 TRAE 413/200K、#716 needsReauth、#1092 MiniMax tool name、#783/#849 Qoder 动态目录、Gemini 404/并发。
- 模型：#1104 官方 GLM-5.4/Gemini 4 Carbon-Argon/Qwen4-Max；TRAE plan identity。
- 安全：#947 部分（disclaimer v3、显式凭据发现、EAC 正文告知、隐私文档）；运营方政策/签名仍待。
- 测试：全量 148/151；scoped-publish 已由 helper 修复、standalone-package 单跑通过、workbench-management 在干净 main 同样失败（Windows 引擎启动，既有）；关键套件与实机 standalone/desktop 通过。

## EAC GitHub 授权（2026-12-03，本地分支）

修复 #1031、#1032、#1033、#1079 涉及的挂载路径、一次性换码和界面状态。贡献者套件 144/144 通过；本机 DSH 隔离 profile 配合本地 GitHub 替身验证了授权、限流恢复、换码响应丢失及状态核验失败。生产网关仍待部署。

## 当前修复任务（2026-11-29）

- 范围：按总控授权修复 full-137 分支第 1–9 项；第 10 项真实账号/真实上游验收不执行。两仓在同一隔离父目录的本地 `dev/full-137-packages` 分支提交，没有 push、发布或签名操作，原工作区 HEAD/状态已回读一致。
- 主仓已合入 `origin/main` 的当前 25 个独有提交（比原审查多 2 个），解决冲突并删除根目录 `0`。
- 默认候选保持原有 22 包选择，补齐可随仓分发的锁定压缩载荷；启动只展开和验证不可变制品，不编译兄弟源码。工厂范围仍为 136，加 PowerContext 独立请求桥共 137 包。
- 已修复工厂端口/config 默认值、纯工具认证、异步操作归属顺序、macOS helper 监管、新版市场索引解析、API3 校验/CI、Gemini 双入口、SDK 平台协商、升级预算与过时测试。独立运行时会话状态改存自身数据目录。
- 本地提交：`8d634d7` main 合并；`975bbc9` 纯工具；`dafd958` 异步操作；`a9650e4` SDK；`c75fd6f` 装配/载荷/helper；`55366b4` 市场；`9aee12c` 会话隔离；`af8bc76` 归档复现；`cf0ca9b` 升级预算；`055c216` 回归断言。扩展配套提交 `efbb909`、`a619c6d`。
- 已验证：contributor 143/143 套件；137 个 API3 包契约 3200/3200；137 个工厂/桥构造通过，134 个在 macOS 真实启动，3 个 Windows-only 包按声明拒绝；helper 39/39；无展开 bundle 的 owner/桌面资源/独立包启动、回环 HTTP 生成、重启及外部 DSH 目录不变；核心/UI/SDK 消费者生成校验；全量原生制品构建与只读校验。
- 外部阻塞：`contracts/ofm-native/tests` 的 132 项有 120 通过、12 因未提交的 `工程控制/OFM-MARKET-01/inventories/discovery-map.json` 缺失失败；主仓 `ofm-check --list` 和扩展 `check-packages --list` 分别缺 `工程控制/` 与 `catalog/ofm-market-01/scope.json`，未伪造审计来源数据。
- 验证边界：宿主可注入的原生应用配置、AWS/SAP/WebSocket、特定 page read model 服务未配置时明确 NOT_READY，默认授权拒绝，不生成成功回执。装配/启动通过不代表实际外部服务业务已验收；Windows/Linux 真机、真实登录与生成、发布签名、远端 CI 未运行。native registry 已做可验证目录投影，旧 VM 安装器仍拒绝 API3；原生安装走现有 native source/installer。
- 升级边界：当前构建器与升级器共用 512 文件上限，每文件仍 4 MiB；187 文件真实迁移通过。历史 80/128 文件读者不能直接接受新发布集，需要已有兼容桥或重新安装。本轮没有生成新的生产 feed/签名。
- 证据位于隔离父目录的 `logs/`、`results/`，运行器与离线网络策略在 `harness/`；工作树保留用于总控审查和后续集成。

以下为原分支历史快照，不作为本轮修复完成状态。

核对日期：2026-11-28，Asia/Hong_Kong；依据本轮读取的两仓工作树、锁定bundle及已有结果。**API3候选已扩到36包，公共认证/模型/hooks/用量/HTTP2、原生账号界面和可选工作台接线均有新增；默认锁定bundle仍22包，正式市场仍17旧条目，全量产品尚未交付。** 本轮用户要求是据新代码整理计划、AGENTS、记忆和工作流；本轮未运行业务测试、构建、服务、迁移或真实账号操作，未提交/推送/发布。

本文是唯一日常状态与恢复入口；[AGENTS.md](AGENTS.md) 管工作规则，[DELIVERY_PLAN.md](工程控制/OFM-MARKET-01/DELIVERY_PLAN.md) 管优先级和责任队列。源码继续变化时，只核当前任务的增量，不按这份快照重建已有模块。

## 1. 最终交付目标不变

1. 同一公共能力交付DSH插件、独立服务、桌面三个可用入口；保全免费车道、EAC、网关、路由、用量和旧用户数据。
2. OFM独立实现全部目标渠道：默认内置20个热门渠道包，含AutoClaw国内/国际及商汤小浣熊；其余全部在市场安装。内置和市场使用同版本、同摘要制品，20只是分发选择。
3. 完整市场支持发现、权限/依赖/详情、安装配置、选版本、更新、固定、回滚、停用/卸载及真实持久化统计/点赞。目标含56个provider包、81个其它贡献（25 middleware、32 Agent、8 tools、16 page），另有原生预设/订阅/伙伴/目录与发现来源映射。
4. Magpie是用户主动下载的官方可选工作台；未安装、失败、停用、删除后OFM原生渠道和市场继续运行。
5. 旧账号配置可迁移、故障可恢复，最终制品干净安装且不依赖开发机兄弟checkout、旧桥、companion或Magpie私有账号库；实际声明能力和平台有对应验证。
6. 保留真实来源通知、指定Qoder WASM与OpenCode文本/工具资产；不恢复WorkBuddy/CodeBuddy及华为/CodeArts/OfficeAce/AgentArts等排除族。

完整范围见 [REQUIREMENTS](工程控制/OFM-MARKET-01/REQUIREMENTS.md)、[渠道矩阵](工程控制/OFM-MARKET-01/CHANNEL_MATRIX.md)、[功能矩阵](工程控制/OFM-MARKET-01/FEATURE_MATRIX.md)；最终标准见 [DELIVERY_STANDARD](工程控制/OFM-MARKET-01/DELIVERY_STANDARD.md)。历史918张任务卡/747条proposal不是独立产品功能数，不用于算完成百分比。

## 2. 包与分发：五个集合必须分开

| 集合 | 本轮核到的事实 | 含义与边界 |
|---|---|---|
| 本地包目录 | 52个；36个API3候选、16个旧schema | 目录与manifest不能证明全部能力已实现或真实可用 |
| API3候选源码 | 27 provider、6 enhancement、1 tool、2 page，共36包 | 依据扩展仓 `packages/*/ofm-plugin.json`；不等于正式市场已发布 |
| production工厂表 | `src/plugin-platform/production.mjs` 已登记31包 | 工厂可选范围，比实际锁定bundle多9包 |
| 默认锁定bundle | `vendor/ofm-native/active.json` 指向22包：18 provider、3 middleware、1 tool | digest `eb15e33b4c1d30298c58422ed8d617265bf45048f109633fa194e5d6badeaa19`；不把新增工厂写成已进此bundle |
| 正式市场 | 扩展仓正式registry仍17个旧条目，签名未切换 | 本地候选/制品存在不代表用户已能从正式目录安装 |

**内置20覆盖**：15个已有API3候选源码：`zcode/qoder/trae/zen-free/kiro/agy-cli/grok/cursor/raccoon/minimax/commandcode/autoclaw/cline/loomy/mimo`。仍缺候选：`devin/doubao-work/aws-quick/opendesign/sensenova`。当前22包bundle只覆盖内置目标中的9包，既不是最终20 profile，也不是20包业务验收完成。

**其余36渠道覆盖**：P2-A的12包均已有API3候选：`v0/gumloop/agnes/atomcode/copilot/joycode/gemini-web/kimi-work/zed/factory/minimax-design/warp`。P2-B/C的24包尚无对应API3候选，按交付计划继续。JoyCode已形成实现并进入22包bundle，不再记“空目录”。Gemini Web已有API3独立实现和bundle制品，不再据旧schema/旧bridge概括新路径。

**已登记工厂但未进22包bundle的9包**：`cursor/factory/commandcode/minimax/warp/page-usage/page-usage-tree/middleware-param-override/middleware-model-map`。

**候选源码尚未登记工厂的5包**：`cline/loomy/mimo/minimax-design/middleware-powercontext`。前4包接已有工厂及消费者；PowerContext没有host工厂，需按其 `powercontext-request-v1` 合同接真实宿主请求桥，不能机械添加不存在的工厂。非渠道API3候选目前仅6个enhancement、1个tool、2个page；其它72个目标贡献尚无对应API3候选，其中32个Agent包仍须逐项落地，通用Agent宿主不替代包交付。不要根据旧NOT_STARTED重新造已有包。

**同名包也可能落后源码**：Qoder/Trae/ZCode当前host、manifest及新增legacy-import闭包比active bundle新；已有单独迁移制品，默认bundle尚不具有该新能力。后续同步受影响3包，不能只追加9个新名字。

## 3. 各产品面的真实状态

| 交付面 | 已实现/已接线 | 尚欠工作与验证边界 |
|---|---|---|
| 旧产品与公共宿主 | 已有公共核心、standalone管理服务、桌面构建及旧渠道；API3 SDK/runtime/authority/transport/installer可复用 | 新原生路径仍为可选候选，旧默认路径未完整退出；保全兼容能力，不从零重做 |
| 认证与账号 | production-auth已连接独立浏览器会话、受控请求、GET/POST JSON/form回调、state/nonce/providerProof、私有refresh；Raccoon先prepare后authorize；Copilot请求前beforeRequest已接 | 各真实账号/地区/登录方式、过期/续期与取消需相应上游验证；MiMo私有redirect/Set-Cookie消费者边界仍需实际集成 |
| 模型/调用/网络 | product-models已接DSH与standalone模型目录/chat流；实际completion已串hooks、重路由后模型校验、精确AccountRef记账；非chat操作/资源已有scoped context；HTTP2已有受控TLS/二进制/取消实现 | 非chat各厂商端点、工具/多模态与全模型能力仍待逐包真实核对；HTTP2端口已写不等于Warp真实调用已过 |
| 原生账号与页面 | standalone已挂原生账号页：多步登录/JSON导入、取消、改名/启停、refresh/logout/remove、模型/usage/actions；DSH与standalone共用owner-only设置页RPC/只读资源ticket | DSH同等完整账号UI尚未核到；两用量页已有包级浏览器验证，但尚未纳默认bundle/完成实际owner产品生命周期 |
| 用量与其它贡献 | 已接旧stats账本及today/7d/30d读模型，保留历史unknown账号/未知成本/币种；参数覆盖和模型映射包已接实际hook调用缝；Agent/tools/events/MCP宿主已有实现 | 用量页与真实账本的产品集成、历史转换待完成；其它25/32/8/16贡献不能用宿主支持代替；不把未知金额显示成0 |
| 市场管理与统计 | 版本弹窗、签名历史/重试、pin/unpin、回滚确认/权限/回滚后pin及宿主约束已有代码；统计服务、standalone客户端/路由和fresh/stale/unknown UI已接 | 正式目录/历史制品/签名尚未切换；DSH统计/点赞接线未核到；正式共享统计服务、跨刷新/用户持久化和全操作真实产品验收仍待完成 |
| 锁定制品与打包 | 默认production消费vendor锁定bundle；显式extensionsRoot才走开发构建。根files、standalone清单已含auth/browser/process/product-models/pages/usage等；desktop复用standalone文件权威并已解除强制Magpie载荷 | 新工厂、新包及已变更旧包还要同步锁定制品；最终恰好20 profile、全量市场同制品、三入口跨平台最终安装仍待交付。构建需扩展源码与运行不需兄弟checkout是两回事 |
| 可选Magpie | manager与双入口UI、私有连接代理、下载/取消/启停/回滚/删除已有实现；旧engine自动启动有optional保护，desktop不再要求捆绑二进制 | reviewed信任key、生产launcher注入、Node/runtime许可及跨平台仍未收口；官方稳定版真实下载→签名校验→启动→工作台未验，不能写已正式可用 |
| 账号迁移 | 新增legacy-accounts.mjs：dryRun/migrate/receipts/rollback/reconcile；Qoder/Trae/ZCode包内mapping及制品已交；旧source只读，journal不存token | 尚未接DSH/standalone/production实际入口，模块未列入两种分发清单；禁用源账号在auth提交后补metadata前有短暂enabled窗口，须先做准入隔离或原子metadata；其它映射及全配置迁移仍欠 |

AGY/Grok CLI的helper仍明确NOT_READY：缺reviewed许可、平台可执行文件与不可变SHA锁。包协议源码和辅助进程机制已有实现，不等于运行依赖已就绪。缺账号/平台只阻塞相应真实行为，其它实现继续。

## 4. 下一批具体顺序

这些是后续产品开发的待办，本轮整理不执行实现。

1. **P0/P8先收已有成果的集成差**：接Cline/Loomy/MiMo/MiniMax Design既有工厂及PowerContext真实请求桥；将9个已登记包及Qoder/Trae/ZCode等已变更包通过既有构建/锁流程纳制品，核API/SDK兼容和运行依赖。只补受影响的安装/加载/入口验证，不重跑全部旧结果；不能仅追加名字就报完成。
2. **P8/P0接现成迁移实现**：先消除迁移中禁用账号的准入窗口，接owner-only预检/执行/回执/恢复与两种分发清单；补真实旧源映射、配置保全与回滚边界，再为默认切换准备。不要再建一套账号权威或迁移框架。
3. **P1/P2继续全量渠道**：现成包先补实际合同/依赖与接线；P1补缺5内置，P2从尚无候选的24渠道继续，不再重复Agnes/Copilot/JoyCode/Qoder/Trae/Zen Free的创建任务。
4. **P3/P4/P6同步完成产品能力**：把两用量页接实际账本/双入口，补DSH原生账号/统计界面；推进其余middleware/tools/Agent/page、原生预设/订阅和来源映射，不能排到所有渠道之后。
5. **P6/P7/P8收口服务与分发条件**：全量市场不可变制品、签名目录/fallback/历史、正式统计服务；工作台reviewed信任/launcher/runtime；最终20 profile、旧路径退出与三入口/平台安装。签名/远端/发布仍按用户授权与既有release-sign规则。
6. **真实验证随可用条件进行**：使用专用授权账号与同条件参考，按包覆盖声明能力。Zen配额失败不反复撞墙；未满足条件的具体行保留NOT_RUN，不阻止其它实现。最终完整候选再汇总全量标准。

## 5. 已有结果与复用边界

**注意有三个证据位置**：工作区根.verify、主仓.verify、扩展仓.verify；下表注明归属。本轮仅读这些已有结果，没有新增PASS。

| 已有结果位置 | 已证实的局部结果 | 不证明什么 |
|---|---|---|
| 工作区 [usage-hooks-product.log](../.verify/p0-incremental/usage-hooks-product.log) | 8/8，实际completion调用缝、hook重路由/cleanup、账号归属账本与历史unknown/币种 | 合成上游，不是全部真实模型/成本通过 |
| 工作区 [http2-manual-hooks.log](../.verify/p0-incremental/http2-manual-hooks.log) | 3/3，TLS HTTP2/二进制签名、手动redirect私有cookie、实际参数/模型映射包 | 不是Warp/MiMo真实上游通过 |
| 工作区 [operations-product-fixed.log](../.verify/p0-incremental/operations-product-fixed.log)、[auth-scope-fixed.log](../.verify/p0-incremental/auth-scope-fixed.log) | 各1/1，非chat实际candidate context及创建前package/provider scope | 不覆盖全部非chat业务与真实登录 |
| 工作区 [迁移结果](../.verify/ofm-legacy-accounts/delivery-result.json) | IMPLEMENTED_AND_LOCALLY_VERIFIED；9个distinct case，真实私有vault/包适配器，网络合成；ZCode初测失败已定点修复并回归 | 明确realProductAcceptance NOT_RUN；不覆盖产品入口、全部配置与禁用账号准入窗口 |
| 扩展仓 [用量页结果](../ofm-extensions/.verify/ofm-page-usage/delivery-result.json) | 19/19包级机制，真实资源桥/MessageChannel、桌面/手机浏览器与偏好持久化；消费artifacts-final | DTO合成；实际owner入口、账本、产品重启/升级/回滚/卸载仍待验 |
| 工作区 [.ofm-task-data中的Cursor结果](../.ofm-task-data/builtin-next/cursor-api3-20261128/contract-tests.log) | contract-tests 13/13与BUILT制品 | acceptance NOT_RUN，不是Cursor真实可用 |
| 主仓 [Zen真实上游结果](.verify/ofm-market-01/live-zen-20261128/result-1795865834640.json) | 真实匿名账号持久化、上游动态10模型；生成返回ZEN_FREE_QUOTA，结果FAIL | 尚无首个渠道完整真实调用成功结论，不反复跑同配额失败 |

此前记忆还记录原生账号完整App浏览器、市场freshness、设置页双入口、工作台HTTP隔离、空PATH/16包桌面隔离等局部结果。它们仅按原版本/范围复用；不因为后来bundle仍叫同名就扩展为新31/36包或最终安装验收。旧主仓.verify/ofm-market-01聚合FAIL保留原报告，不用重新聚合制造进展。

迁移映射当前仅包含：Qoder旧qoder/qodercn→qoder/qoder-cn；Trae旧trae→trae-cn（跨区需审查）；ZCode旧zcode→zcode。只应用label/enabled/order；网关、模型黑名单、provider顺序、锁等仍保全在旧source，不宣称已转换。原有Trae设备/签名信息保留旧源，真实凭据上游接受仍NOT_RUN。

## 6. 当前断点与归属

| 字段 | 本轮记录 |
|---|---|
| 当前用户任务 | 用户要求完成全部交付目标到计划终态。子代理按需派发，默认 1–3 个，不追求并发数量（用户 2026-12-27 纠正） |
| 本轮最后落盘 | **137 个 schema-3 包全部完成**（registry `IMPLEMENT` 全覆盖）：测试 + 产物 + 真实宿主加载 + 生产工厂解析。清单见 `.ofm-task-data/wave2/FINAL-137.md` |
| 后续首个实现动作 | 真实上游验收（需专用授权账号，当前全部 `NOT_RUN`）；生产接线（普遍 `NOT_CONNECTED`） |
| 真实外部依赖 | 专用授权账号及同条件参考、Zen可用配额、正式统计服务、reviewed Magpie信任key/launcher/runtime、CLI许可/平台SHA与跨平台环境；不读取私人凭据 |
| 本轮业务命令 | 每包四步：`check-packages --fixtures` → `build-packages --out artifacts` → `--check` → 真实宿主加载探针。全仓：入口图 **137/137 零违规**，**379** 个 worker 可达模块禁用模式零命中，真实加载 **137/137 OK**，生产工厂端到端解析 **136/136** |
| 最近通知 | 已说明 137 包完成；已说明生产工厂登记、探针缺陷、Windows `-e` 传参缺陷、`middleware-reserve` 贡献类型错配、`page-agent-console` 的 VM 测试缺口 |
| Git保护 | 主仓fix/visibility-policy、扩展仓main；现有大量未提交修改保留，不add/commit/push/reset/clean |

### 最终状态（2026-11-29）

**137 个 schema-3 包全部完成。** 分布与 `inventories/registry-map.json` 完全对齐：
provider 56 / agent 32 / enhancement 25 / page 16 / tool 8。

**生产工厂登记：136 个。** `production.mjs` 的 `PACKAGE_FACTORIES` 从 31 扩到 136（`middleware-powercontext` 为纯 hook，走 `context.services`，无需工厂）。
三入口（插件 `index.js`、独立服务 `service.mjs`、桌面端 `service-host.mjs` 经 `startStandalone`）全部收敛到同一处，登记对三者同时生效。

**上游取材方式（本轮新增路径）：** 58 个 npm 404 包经 **匿名 git sparse-checkout** 从 `magpie-community/plugins`（commit `d0658594`）取得，
不调用 GitHub API、不使用任何凭据。GitHub API 匿名限速仅 60 次/小时，不足覆盖；git 协议不限速。

### 本轮核到的阻塞事实（影响后续派发范围）

- **验收门只认 `tests/contract.test.mjs`**（`contracts/ofm-native/selection.mjs:45`）。

- **⚠️ 假通过风险：入口图 `node:*` 会让真实宿主加载失败，验收门抓不到**
  - 规则在 `src/plugin-platform/loader.mjs:86`：插件入口图只允许 `./` / `../` 相对导入，否则抛 `HOST_IMPORT_DENIED`。
  - 真实产品路径：`src/extensions.js:49` → `createNativeRuntime` → `runtime.mjs:150` `new WorkerRpc` → `rpc.mjs:15` `new Worker(loader.mjs)` + `vm.SourceTextModule`。**这是产品实际使用的加载器**。
  - `check-packages --fixtures` 只跑 `node --test`，用普通 Node ESM 加载，`node:*` 合法，所以**完全抓不到**这个问题。
  - 历史实例：`zcode`（内置 20 包之一，曾 `FIXTURE_PASS`）在真实 vm worker 路径下 `HOST_IMPORT_DENIED`，根因 `legacy-import.mjs:1` 的 `node:crypto`。已修。**当前 137/137 全 OK。**
  - 自查工具（已固化在 `.ofm-task-data/wave1/tools/`）：`scan-entry-graph.mjs`、`scan-banned.mjs`、`load-one.mjs`。

- **⚠️ 「包完成」≠「产品可用」：生产工厂是手工白名单（本轮核到的最重要缺口）**
  - `src/plugin-platform/production.mjs:103` 默认 `Object.keys(PACKAGE_FACTORIES)`；`production.mjs:129` 对每个选中包硬性要求工厂存在，否则抛 `unknown trusted production factory`。
  - **没有自动发现机制。** 包通过契约门、能构建、能加载，但没登记进这张表就永远不会被真实产品加载。
  - 本轮修复前：79 个完成包中只有 31 个登记。已扩到 **136**，并用端到端脚本（`wave2/tools/e2e-factory-resolve.mjs`）验证每个登记项真能 `import host.mjs` 并取到 `function`。
  - **`source.json` 是产物的一部分**，不是仓库元数据：改它必须重建产物，否则 `ARTIFACT_DIGEST_MISMATCH`。新增时须同时写进 `ofm-build.json` 和 `ofm-plugin.json` 的 `files`（有包如 `autoclaw` 还有 `manifest.json` 兼容文件也要同步）。

- **⚠️ `page-agent-console` 的 VM 页面测试未跑通（未解决的缺口）**
  - 现象：`vm.SourceTextModule` 上下文里，页面的 `port.onmessage` 从不触发；同一模式在 `page-amp-usage` 里能过。
  - 已排除：`structuredClone` 跨 VM 正常（用 `vm.Script` 实测 `id`/`result` 都读得到）；`MessagePort` 方法类型正常。
  - 处置：runner 移到 `.ofm-task-data/wave2/diagnostics/page-agent-console/` 作独立诊断脚本，不进契约门。该包 28 条契约测试全过，但「页面能真实渲染」没有自动化验证。

- **⚠️ 探针自身曾有「静默成功」缺陷（2026-11-29 修复，已做破坏性自检）**
  - `load-one.mjs`：`rpc.mjs` 路径少一层必然 `ERR_MODULE_NOT_FOUND`；只收目录不收包 ID；**失败也 `exit 0`**。
  - `scan-entry-graph.mjs`：发现违规也 `exit 0`。
  - `scan-banned.mjs`：扫了 `host.mjs` 等宿主侧文件（71 条命中里 70 条假阳性）；`inspectPackage` 抛错被 `catch { continue }` 吞掉——**包越坏越会被跳过，于是报「0 违规」**。
  - **教训：探针必须做破坏性自检（造已知会失败的样本，确认它真报错）。看到「0 违规」不算证据。**

- **⚠️ Windows 专项：`spawnSync(..., '-e', <长脚本>)` 会静默失败（2026-11-29 定位）**
  - 症状：`status=null` + `error.code=EPERM`，或 `status=3221225794`（`0xC0000142` STATUS_DLL_INIT_FAILED），`stdout`/`stderr` 全空，子进程根本没起来。
  - 与脚本长度、中文、换行、`--experimental-vm-modules` 均无关，是特定内容+长度的命令行传参缺陷。
  - **修法：脚本写进临时文件再执行，不用 `-e`。** `cursor` 已按此修好。
  - **所有用 `spawnSync` 跑内联脚本的契约测试都应走临时文件。**

- **`middleware-reserve` 存在真实语义错配（已记录，非缺陷）**
  - 上游是**路由策略**（`(pool, seats, options) => number[]`），但 SDK `Contributions`（`packages/plugin-sdk/src/spec.mjs:171-175`）没有路由策略类型，只有 providers/channels/enhancements/tools/hooks/pages/panels/menus/agents；空 contributes 又不合法（同处 `minProperties:1`）。
  - 本包以只读 `tools/order` 实现，**明确不安装也不改变自动路由**。缺口按行号写入该包 `source.json`。
  - **因此它目前不是可用的自动路由，只是策略计算器。** 生产接线为 `NOT_CONNECTED`。

- **`build-packages --check` 不能对未构建包运行**，会报 `ARTIFACT_NOT_BUILT`；先 build 再 check。
- **同版本制品内容变了**会报 `ARTIFACT_DIGEST_MISMATCH` / `INTERRUPTED_ARTIFACT_IDENTITY_CONFLICT`。处理：`rm -rf artifacts/<包>` → 删 `artifacts/_journals/` 里 `.relative` 为该包版本的 json（删前 `cat` 确认）→ 重建。
- **子代理按需派发，默认 1–3 个**，不追求派满槽位（用户 2026-12-27 明确要求，取代旧「并发上限 8」规则）。被停止/失败的任务若未落盘可原样重派；已落盘的半成品优先接续而非重写。
- **同一包不得两个执行者同时写**：用 mtime 核实活动写入者，不凭记忆推断（`aws-quick` 曾因此误判）。
- **验收后必须冻结源码**：报告通过时注明 digest，避免「验 A 版交 B 版」错配（`devin` 曾因此失效）。
- **真实上游验收全部 `NOT_RUN`**。79 包证明的是：能过契约门、能构建产物、能被真实宿主 vm worker 加载。**不证明渠道在真实上游可用。**

### 上一开发会话归属（存活与持锁未确认）

| 历史归属 | 最新可见落盘/后续归属建议 | 接续注意 |
|---|---|---|
| 前台P0 | production/auth/transport/hooks/usage/非chat、入口、工厂/锁定制品 | HTTP2与账本/hooks已落盘且有结果；不要回到21:29旧“尚待实现” |
| builtin_continued P1 | CommandCode/MiniMax/MiMo及后续Cline/Loomy相关包 | 这些已有候选；先核工作区.verify与.ofm-task-data最新交付，不重复派创建任务 |
| middleware_next P2 | Factory/Warp/MiniMax Design及参数/模型映射包 | Warp的公共HTTP2已有端口；包内真实协议仍待验 |
| usage_pages_next P4、pages_delivery P6 | 两用量页artifacts-final、共享设置页与资源桥 | 包级浏览器结果已有；实际bundle/owner入口/账本由P0/P6/P8收口 |
| optional_workbench P7/P8 | 双入口UI/代理、optional manager、desktop去捆绑 | 继续生产trust/launcher/runtime和真实官方下载启动，不能重复写旧UI |
| 迁移交付 | legacy-accounts与Qoder/Trae/ZCode mapping | 具体历史代理ID未记录；先核实际入口/文件归属，接现成factory |

本表是历史文件归属，不是假定仍活动的任务表。接手先确认有无其它会话写同文件；无法联络旧ID时从最新落盘认领无冲突范围，不擅停其它会话、不长期等待。新派发才登记准确代理ID/小批次/独占文件/下一动作及未结束命令日志。

## 7. 恢复与文档职责

- 新会话先读AGENTS与本文，再读交付计划当前工作项及相关diff；仅核未结束的已登记命令。旧卡NOT_STARTED与旧快照不撤销新源码，源码存在也不提升为真实验收。
- 日常只轻量更新本文断点；计划只改优先级/边界，需求只改产品范围。不要逐动作同步HANDOFF/EXECUTION/ACCEPTANCE/TASK_LIST。
- 已有有效结果按适用范围复用；交接、压缩、更新文档、汇报不触发复跑。实现变更/真实失败/未覆盖集成边界才补针对性检查；最终候选保留完整标准。
- 获授权持续开发时按模块和实际槽位并行，小批次交回即集成；每45分钟小结、里程碑/重要阻塞立即通知，报告后继续授权范围。单包缺账号不等于全局受阻；文档任务则以文档交付结项。
- [START_NEXT_SESSION](START_NEXT_SESSION.md) 是阅读入口；[NEXT_MODEL_PROMPT](NEXT_MODEL_PROMPT.md) 是供用户明确发起后续实施的提示模板，二者不再复制实时包数/待办表。旧HANDOFF/DEVELOPMENT_ACCEPTANCE_PLAN只保留跳转，EXECUTION/ACCEPTANCE/tasks为历史证据与细项，按需读取。
