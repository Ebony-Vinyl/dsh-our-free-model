# OFM 手机端全功能盘点与后端契约规划

> 状态：只读盘点后的规格文档；本文不修改产品代码。
> 盘点日期：2026-12-19
> 范围：`packages/standalone/frontend`、`packages/standalone/frontend/mobile`、`packages/standalone/mobile`、`packages/standalone/management.mjs`、`packages/local-hub`。

## 0. 结论摘要

1. 手机端四栏已经落在 `packages/standalone/frontend/mobile/shell.tsx` 的 `TABS`：**对话 / 酒馆 / OFM / 我的**。不要再新增第二套导航；桌面页面只能映射到这四个目的地及其二级页。
2. 现有实现不是“只有 UI”：`packages/standalone/mobile/` 已经有设备配对、局域网网关、会话树、角色/人格/世界书/记忆/预设/正则、JSON 备份、流式聊天和基础搜索。`packages/standalone/mobile/store.mjs` 是当前移动业务状态 owner，`packages/standalone/mobile/service.mjs` 是当前移动业务服务。
3. 最大的架构问题不是缺页面，而是 **移动网关把配对设备提升成了特权管理会话，并允许其访问整个 `/api/management/*`**（见 `packages/standalone/mobile/gateway.mjs` 的 `managementAllowed` 与 `rewriteHeaders`，以及 `packages/standalone/management.mjs` 的 `mobileSession`）。必须改为按 scope 的 allowlist，而不是让手机端天然拥有桌面管理权限。
4. 需要补齐的真实能力缺口：
   - 角色卡 V2/V3 目前主要是前端 `packages/standalone/frontend/mobile/tavern/character-card.ts` 解析/导出；服务端只存 `spec`、`extensions`、`characterBook`，没有完整的 V2/V3 校验、JSON/PNG 导入和导出契约。
   - 世界书字段 `position`、`depth`、`order`、`group` 在 `packages/standalone/mobile/entities.mjs` 已存，但 `packages/standalone/mobile/prompt.mjs` 的 `selectLore` 只按关键词/概率选条目并按 order 排序，没有真正实现位置、深度和分组语义。
   - 摘要 `summarize()` 只是把最近消息拼成 4000 字符文本（`service.mjs`），不是模型摘要；记忆提取 `extractMemories()` 是启发式逐条保存，不是模型抽取。
   - 群聊只是 `characterIds` 的轮询发言：`service.mjs` 用 assistant 消息数量取模选角色，`prompt.mjs` 的 `assemblePrompt` 只把第一个角色作为 system 上下文；没有群聊配置、speaker 选择、手动发言、打断、回合上限和群聊专用提示词。
   - 导入导出只有 JSON 备份；DeepSeek chat-demo 的 ZIP 历史包和 SillyTavern 风格角色/世界书交换需要新的安全归档契约。
   - 搜索只有会话标题/节点全文的线性筛选（`service.mjs` 的 `chats.list({q})`），没有跨会话/角色/世界书/记忆的统一搜索和稳定索引。
   - 桌面 18 个核心页中的大部分目前通过 `frontend/mobile/classic.tsx` 的 iframe 加载桌面页面；这只能作为过渡，不应视为移动端功能完成。
5. 盘点时观察到一个接线缺口：`packages/standalone/frontend/mobile/shell.tsx:19` 引用 `./me/MeTab`，但 `packages/standalone/frontend/mobile/me/MeTab.tsx` 在当时的 `rg --files` 中未出现。若并行工作树已补齐，以最终工作树为准；否则“我的”栏当前无法完成生产构建。实现前必须确认该文件归属，避免与其他执行者覆盖。

## 1. 盘点口径与现有真实入口

### 1.1 桌面核心导航

`packages/standalone/frontend/components/shell.tsx` 的 `CORE_NAVIGATION` 是桌面核心页唯一白名单，导出 `navigationPages`、`filterPluginPages`、`pageIdsFor`。当前核心页为：

`overview`、`workspace`、`local-hub`、`agents`、`models`、`usage`、`library`、`native`、`providers`、`routing`、`channels`、`eac`、`connection`、`plugins`、`settings`、`updates`、`feedback`、`sponsor`。

`updates` 在非桌面桥接环境由 `hasDesktopBridge()` 隐藏；`feedback` 受 `FEEDBACK_ENABLED` 控制。插件页由 `summary.plugins.pages` 经 `pageIdsFor()` 追加，通过 `plugin-page.tsx` 的沙箱 iframe 和 `postMessage` bridge 加载；核心页 id 会由 `filterPluginPages` 保留，插件不能覆盖核心页。

### 1.2 桌面真实 API 入口

桌面前端统一通过 `packages/standalone/frontend/management.ts` 的 `management<T>()` 访问 `/api/management/*`；流式响应通过 `responseType: 'stream'`。Local Hub 通过：

- `packages/standalone/frontend/local-hub/api.ts`：`hubRequest`、`hubStream`、`acceptedJob`、`hubApi`；
- `packages/standalone/frontend/local-hub/capability-api.ts`：`capabilityApi`；
- `packages/standalone/management.mjs`：管理路由、会话鉴权、`/local-hub` 代理、`/mobile` 路由和插件/原生页路由。

`packages/standalone/management.mjs` 当前真实管理入口包括：

| 能力 | 真实路由（均以 `/api/management` 为前缀） |
|---|---|
| 概览/统计 | `GET /summary`、`GET /stats` |
| 设置/密钥 | `POST /settings`、`GET /key`、`POST /key/rotate`、`GET /lan/key`、`POST /lan/key/rotate` |
| 模型 | `POST /models/refresh`、`POST /models/test` |
| 工作台/客户端 | `GET /workbench`、`POST /workbench/clients/save`、`/launch`、`/stop` |
| 资源库 | `GET /library`、`POST /library/resources/save`、`POST /library/resources/remove`、`POST /library/profiles/save`、`/apply`、`/remove` |
| 路由组 | `GET /routing`、`POST /routing/save`、`/remove`、`/preview` |
| 供应商 | `GET /providers`、`POST /providers/save`、`/remove`、`/test`、`/discover` |
| 订阅/账户 | `GET /subscriptions`、`GET /subscriptions/discover`、`POST /subscriptions/import`、`/import-local`、`/enabled` 等 |
| 渠道/EAC | `POST /channels/rpc`、`GET /eac/status`、`GET /eac/login/poll`、`GET /eac/pool`、`POST /eac/login/start`、`/cancel`、`/logout` |
| 插件/扩展 | `GET /plugins`、`POST /plugins/toggle`、`/install`、`/uninstall`、`/config`、`/secret`、`/self-test`、`/pin`、`/rollback`、`/registry/refresh`；`/extensions/*` 为兼容别名 |
| 原生账户 | `GET /native/status`、`POST /native/rpc`、`/native/*` |
| Local Hub | `/api/management/local-hub/*`（`management.mjs` 代理到 `localHub.handleRequest`） |
| 手机端 | `/api/management/mobile/*`（`mobileRoute`） |
| 桌面更新 | `GET /desktop-update`、`POST /desktop-update/check`、`/download` |
| 反馈/声明 | `GET /feedback`、`POST /feedback/*`、`GET /disclaimer`、`POST /disclaimer/ack` |

### 1.3 手机端当前真实 API 与存储

当前手机端 owner 是 `packages/standalone/mobile/`：

| 文件 | 真实符号/职责 |
|---|---|
| `packages/standalone/mobile/store.mjs` | `MOBILE_SCHEMA_VERSION = 1`、`createMobileStore()`、`emptyState()`、`normalizeStoredState()`；`state.json` 保存 devices/chats/characters/personas/lorebooks/memories/presets/regexScripts/settings；blob 在 `blobs/<sha256>` |
| `packages/standalone/mobile/entities.mjs` | `normalizeCharacter()`、`normalizePersona()`、`normalizeLorebook()`、`normalizeMemory()`、`normalizePreset()`、`normalizeRegexScript()`、`normalizeMobileSettings()`、`normalizeNode()`、`assertChatTree()`、`chatPath()`、`createChatRecord()`、`applyChatPatch()` |
| `packages/standalone/mobile/service.mjs` | `createMobileService()`、`library`、`chats`、`runStream()`、`summarize()`、`extractMemories()`、`backup()`、`importBackup()`、`devices` |
| `packages/standalone/mobile/prompt.mjs` | `assemblePrompt()`、`selectLore()`、`selectMemories()`、`applyOutputRegex()`、`applyPromptRegex()`、`branchMessages()` |
| `packages/standalone/mobile/gateway.mjs` | `createMobileGateway()`、`MOBILE_COOKIE`、`rewriteHeaders()`、`managementAllowed()`、`classicAllowed()`、`safeOrigin()`；`/api/mobile/pair`、`/api/mobile/session`、`/api/mobile/logout` |
| `packages/standalone/mobile/web.mjs` | `createMobileWebSearch()`，复用 Local Hub 的 `createWebSearchPort`、`createResearchFetcher`、`extractResearchPage` |
| `packages/standalone/mobile/service.mjs` 的 `createMobileService` 调用 | `runtime.complete({ model, openAi, chat: true, signal }, onChunk)`；当前使用 `text-delta`、`reasoning-delta`、`usage`、`finish` |

当前手机端管理 API（`/api/management/mobile`，要求本地管理会话）：

- `GET /`、`GET/POST /settings`、`GET /library`；
- `POST /library/:collection`、`PUT/DELETE /library/:collection/:id`，collection 为 `characters`、`personas`、`lorebooks`、`memories`、`presets`、`regexScripts`；
- `GET/POST /chats`、`GET/PATCH/DELETE /chats/:id`、`POST /chats/clear`；
- `POST /chats/stream`（SSE）；
- `POST /chats/:id/summarize`、`PATCH/DELETE /chats/:chatId/nodes/:nodeId`；
- `POST /memories/extract`；
- `GET /backup`、`POST /backup/import`；
- `GET /blobs/:id`；
- `POST /pairing-code`、`GET /devices`、`POST /devices/revoke`。

配对网关自身（手机局域网端口，不经 `/api/management` 前缀）：

- `POST /api/mobile/pair`：用配对码换设备 token，设置 `ofm_mobile` HttpOnly Cookie；
- `GET /api/mobile/session`：检查设备 Cookie 和内部管理会话；
- `POST /api/mobile/logout`：撤销设备并清除 Cookie；
- 认证后代理 `/api/management/*` 以及经典 `/`、`/index.html`。

现有存储常量（`store.mjs`）：`MOBILE_SCHEMA_VERSION = 1`、`MAX_BLOB_BYTES = 8 * 1024 * 1024`、`MAX_BLOB_TOTAL_BYTES = 256 * 1024 * 1024`、`MAX_BLOB_COUNT = 4096`、`JSON_LIMIT = 16 * 1024 * 1024`。`prompt.mjs` 的 `MAX_PROMPT_BYTES = 512 * 1024`。

现有测试入口：`scripts/mobile-backend-test.mjs`（已经覆盖流式、分支、取消、SSRF、摘要/记忆/备份、路径和大小限制、配对限流、管理路由、网关代理）。后续变更应先扩展该脚本及其拆分出的 contract/security 测试，而不是另建一套重复 harness。

## 2. 桌面功能到移动四栏的逐项映射

### 2.1 桌面 18 个核心页

| 桌面功能（`CORE_NAVIGATION`） | 现有真实 API / 组件 | 移动四栏入口与现有实现 | 缺口 / 处理建议 |
|---|---|---|---|
| `overview` 概览 | `GET /api/management/summary`、`/stats`；`components/overview.tsx` 的 `Overview` | **OFM → 仪表盘**：`frontend/mobile/ofm/DashboardView.tsx`、`ofm/data.ts` 的 `useOfmData()` | 移动仪表盘已能显示摘要/统计；桌面“完整检查项”未迁移，使用 `classic` iframe 仅作过渡 |
| `workspace` 模型工作台 | `GET /api/management/workbench`；`workspace.tsx` 的 `Workspace`/`OptionalWorkbench` | **OFM → 控制台 → 模型工作台**：`ofm/ConsoleView.tsx` 调 `openClassic('workspace')`；`classic.tsx` iframe | 没有移动原生工作台；先保持只读/跳转，后续再做响应式工作台或明确桌面专属 |
| `local-hub` Local Studio | `/api/management/local-hub/*`；`local-hub/index.tsx` 的 `LocalStudio`/`Studio` | **OFM → 控制台 → Local Studio**：`ConsoleView.tsx` 的 `LOCAL_STUDIO_GROUPS`；`classic.tsx` 带 `lh` 参数 | 18 个 Local Hub 页面目前全部是 iframe 过渡；需按 2.2 做移动原生入口或逐页响应式验收 |
| `agents` 智能体与客户端 | `GET /api/management/workbench`；`POST /workbench/clients/save|launch|stop`；`/subscriptions/*` | **OFM → 控制台 → 智能体与客户端**：`ConsoleView.tsx` 的 `CORE_GROUPS` 调 `openClassic('agents')` | 只有经典页 iframe；无移动原生客户端状态、订阅导入和启停确认 |
| `models` 模型目录 | `GET /summary`、`POST /models/refresh`、`POST /models/test`；`models.tsx` | **OFM → 模型**：`ofm/ModelsView.tsx`、`ofm/helpers.ts`；`mobileApi.refreshModels()`/`testModel()` | 已有搜索/筛选/测试/默认模型；桌面可见性策略、批量操作、渠道隐藏未迁移；默认模型目前写 `/mobile/settings`，与桌面 `settings` 需明确字段映射 |
| `usage` 用量 | `GET /stats`；`usage.tsx`、`usage-data.mjs` | **OFM → 用量**：`ofm/UsageView.tsx`；`useOfmData()` | 有本地聚合和图表；桌面延迟/对照、服务端分页/时间范围筛选未契约化 |
| `library` 资源库 | `GET /library`、`POST /library/resources/save|remove`、`POST /library/profiles/save|apply|remove`；`library.tsx` | **酒馆**：`tavern/TavernTab.tsx` 的角色/世界书/记忆；**OFM → 控制台 → 资源库**：iframe | 移动酒馆与桌面 workbench library 是两套数据域（`mobile` vs `management/library`）；需要明确是否合并或做显式导入/引用，不能静默复制 |
| `native` 原生账户 | `GET /native/status`、`POST /native/rpc`；`native.tsx`、`native-data.mjs` | **OFM → 控制台 → 原生账户**：`ConsoleView.tsx` iframe | 未移动化；原生 RPC 涉及账户凭据，默认不应开放给普通配对设备 |
| `providers` 供应商 | `GET /providers`、`POST /providers/save|remove|test|discover`；`providers.tsx` | **OFM → 控制台 → 供应商**：iframe | 未移动化；API Key、endpoint 是敏感配置，需要 admin scope 或仅本机管理 |
| `routing` 路由组 | `GET /routing`、`POST /routing/save|remove|preview`；`routing.tsx` | **OFM → 控制台 → 路由组**：iframe | 未移动化；可在移动端做只读预览 + 跳转，不应默认允许设备改全局路由 |
| `channels` 渠道 | `POST /channels/rpc`；`channels.mjs` 的 `rpc()`；`components/channel-browser` | **OFM → 控制台 → 渠道**：iframe | 未移动化；账户登录/余额/限流操作需要 admin scope；移动端可先做只读状态 |
| `eac` EAC 协付 | `GET /eac/status`、`/eac/login/poll`、`/eac/pool`、`POST /eac/login/start|cancel|logout` | **OFM → 控制台 → EAC**：iframe | 未移动化；GitHub 授权流程需明确 OAuth/浏览器回调与移动安全边界 |
| `connection` 服务连接 | `GET /summary`、`GET/POST /key*`、`GET/POST /lan/key*`、`POST /settings`；`connection.tsx` | **OFM → 连接手机**：`ofm/ConnectView.tsx`；已有 `mobileApi.apiKey/rotateKey/pairingCode/devices/revokeDevice` | 移动端已有手机网关配对/API Key 管理；但桌面 LAN key、接入示例、完整 LAN 中继状态未原生化；且 API Key 返回策略需收紧 |
| `plugins` 插件与扩展市场 | `GET /plugins`、`POST /plugins/toggle|install|uninstall|config|secret|self-test|pin|rollback|registry/refresh`；`plugins.tsx` | **OFM → 控制台 → 插件与扩展市场**：`ConsoleView.tsx` iframe；插件页见 2.3 | 未移动化；安装、密钥、开发者路径、原生包均属高权限操作 |
| `settings` 服务设置 | `POST /settings`、`GET /summary`；`settings.tsx`、`settings-data.mjs` | **OFM → 控制台 → 服务设置**：iframe；**我的**应有偏好/数据入口 | 移动端只使用 `enabled` 等少数字段；探测周期、可见性、恢复、freeLane、LAN/手机端口等完整设置未原生化 |
| `updates` 桌面更新 | `GET /desktop-update`、`POST /desktop-update/check|download`；`desktop-update.tsx` | 无手机入口；`shell.tsx` 通过 `hasDesktopBridge()` 隐藏 | 应明确为**桌面专属**，手机端只显示“由宿主管理”或隐藏，不伪造移动更新 API |
| `feedback` 反馈 | `GET /feedback`、`POST /feedback/*`；`feedback.tsx` | **OFM → 控制台 → 反馈**：iframe | 未移动化；反馈 token/外链登录需要独立 scope，不能复用管理密钥 |
| `sponsor` 赞助 | 静态 `sponsor.tsx`/shared UI，无业务 API | **OFM → 控制台 → 赞助**：iframe | 可保留为外部/静态入口，不需要移动业务 API |

### 2.2 Local Hub 的 18 个页面

Local Hub 的真实入口前缀是 `/api/management/local-hub`；`packages/standalone/frontend/local-hub/index.tsx` 的 `pages` 和 `navigation` 定义页面，`hubRequest`/`hubStream` 是统一客户端。当前手机端主要通过 `ConsoleView.tsx` 的 `LOCAL_STUDIO_GROUPS` + `classic.tsx` 打开。

| Local Hub 页面 | 现有真实 API | 移动入口 | 缺口 / 建议 |
|---|---|---|---|
| `overview` | `GET /status`、`GET /capabilities`、`GET /jobs`、`GET /events` | OFM → 控制台 → Local Studio | iframe 过渡；可先做状态卡 + jobs SSE 原生摘要 |
| `models` | `GET /llm/models`、`/llm/runtime`、`/llm/metrics`、`/llm/slots`、`/llm/logs`、`POST /llm/install|verify|start|stop`、`/llm/bench/*` | OFM → Local Studio 经典页 | 本地模型安装/启动是长作业，需 Job/SSE 与移动端取消；不能只做静态列表 |
| `chat` | `POST /llm/chat`（SSE）；`pages/chat.tsx` | OFM → Local Studio 经典页 | 现有 `/llm/chat` 是不落会话的 OpenAI 风格 playground；不要把它当手机聊天主存储；手机聊天应走 `/mobile/chats/stream` |
| `image` | `POST /media/images`、`GET /media/workflows`、`GET /media/gallery`、`GET /media/gallery/:id/file` | OFM → Local Studio 经典页 | 移动端媒体库/任务队列未原生化；复用 Job/事件，不新建队列 |
| `video` | `POST /media/videos`、`GET /media/workflows`、`GET /media/gallery`、`POST /media/jobs/:id/retry` | OFM → Local Studio 经典页 | 同上；移动端长任务需进度、取消、重试和配额提示 |
| `router` | `GET /router/profiles`、`POST /router/plan|execute|route`、`GET /router/history` | OFM → Local Studio 经典页 | 未移动化；先只读 profiles/plan，执行需明确 capability 和 EAC 状态 |
| `review` | `GET /review/rubrics`、`POST /review/run|improve`、`GET /review/history` | OFM → Local Studio 经典页 | 未移动化；可做移动结果摘要，但模型调用应走现有 runtime/port |
| `guard` | `POST /guard/classify|decide|pipeline`、`GET /guard/policies`、`PUT /guard/policies/:id`、`GET /guard/audit` | OFM → Local Studio 经典页 | 未移动化；策略编辑是管理操作，默认只读 |
| `research` | `POST /research/plan|run`、`GET /research/reports`、`GET /research/reports/:id` | OFM → Local Studio 经典页 | 未移动化；联网检索复用 `research/fetch.mjs` SSRF 边界 |
| `vision` | `POST /vision/describe|extract|compare`；base64 请求 | OFM → Local Studio 经典页 | 移动端可做相机/相册入口，但必须走大小限制、MIME 校验和模型视觉能力检查 |
| `retrieval` | `POST/GET /rag/documents`、`DELETE /rag/documents/:id`、`POST /rag/search`、`POST /rag/answer` | OFM → Local Studio 经典页 | 作为长期记忆/RAG 的 owner；手机端应通过适配端口复用，不要复制 chunk/BM25/embedding 实现 |
| `structured` | `GET /structured/models`、`POST /structured/validate|predict` | OFM → Local Studio 经典页 | 未移动化；先只读模型和 validate，predict 需 capability |
| `voice` | `GET /voice/profiles`、`GET /voice/providers`、`POST /voice/stream/ticket`、`POST /voice/stream/:sessionId/cancel` | OFM → Local Studio 经典页 | 移动端已有语音输入/朗读 UI（`Composer.tsx`），但 Local Hub 音色/克隆/同意书管理未移动化 |
| `agents` | `GET /agents`、`POST /agents/plan|apply|rollback|test`、`GET /agents/journal` | OFM → Local Studio 经典页 | 与桌面 `agents` 不同，是 Local Hub 安装器；不要混用两个 `agents` 路由域 |
| `channels` | `/connectors/qq/status`、credentials、connect、test-message、pairing-code、pairing-approve、stop、logout | OFM → Local Studio 经典页 | 未移动化；QQ 凭据和回调属于高敏感操作 |
| `monitor` | `GET /status`、`/engines`、`/llm/runtime`、`/llm/metrics`、`/llm/slots`、`/jobs` | OFM → Local Studio 经典页 | 未移动化；可复用 `/events` SSE 做原生轻量监控 |
| `benchmarks` | `POST /llm/bench/run|compare`、`GET /llm/bench/:id` | OFM → Local Studio 经典页 | 未移动化；基准测试会真实调用模型，必须二次确认并显示模型/令牌消耗 |
| `settings` | `GET /runtime/bun/status`、`POST /runtime/bun/install|remove`、`GET /status` | OFM → Local Studio 经典页 | 未移动化；Bun 安装是 Job，移动端应显示阶段、取消和失败码 |

### 2.3 插件页（plugin pages）

桌面真实链路：

- 列表来源：`GET /api/management/summary` 的 `plugins.pages`（`management.mjs` 的 `summary()`，由 `extensions.pages()` 提供）；
- 页面壳：`packages/standalone/frontend/plugin-page.tsx` 的 `PluginPage`，`sandbox="allow-scripts"` iframe；
- 资源：`/api/management/plugins/assets/:token/*`，`servePluginAsset` 注入 `__bridge.js`；
- 页面 RPC：`POST /api/management/plugins/page-rpc`（`extensions.pageRpc`）；
- 旧别名：`/api/management/extensions/*` 与 `/plugins/*` 共存，新增功能不得复制两套状态。

移动映射：

- **OFM → 控制台 → 插件页**：`ConsoleView.tsx` 读取 `summary.plugins.pages`，点击后 `openClassic(page.id)`，由 `classic.tsx` 用 `/?page=<id>&embed=mobile` iframe 打开。
- 当前缺口：手机端没有插件页的响应式约定、权限提示和失败恢复；`plugin-page.tsx` 的 iframe bridge 只在桌面 console 链路内，移动端经典 iframe 仍需确认 bridge/CSP/会话传递。
- 契约：插件页继续由插件 owner 提供，移动端只做宿主容器；新增 `PluginPageManifest` 必须声明 `mobile` 支持级别（`unsupported` / `responsive` / `native`）和最小权限，不把插件页当核心页。

## 3. 目标架构：owner 边界与新增模块

### 3.1 不变量

1. **业务状态只由 owner 持久化**：手机端会话、角色、世界书、记忆、预设、正则、群聊配置、设备、备份元数据由 `packages/standalone/mobile/*` 持久化；Local Hub 文档、chunk、job、媒体、音色、Local Hub agent 状态仍由 `packages/local-hub/*` 持久化；`management.mjs` 只做装配、鉴权和转发。
2. **前端不写业务状态**：`packages/standalone/frontend/mobile/*` 只能通过 `/api/management/mobile/*` 或明确的 `/api/management/local-hub/*` 调用；不得使用 `localStorage` 保存会话/角色/记忆。UI 偏好仅保留治理白名单中的 `ofm-lang`、`ofm-theme`、`ofm-motion`（现有 `localStorage` 约定见架构治理）。
3. **模型桥只有一条**：聊天、摘要、记忆抽取、群聊回复都调用 `runtime.complete(request, onChunk)`（`packages/standalone/service.mjs` 的 `runtime.complete` 是 core/channel 组合桥），不得在 mobile 模块内直接请求上游 HTTP。Local Hub 本地模型继续走 `packages/local-hub/inference` 的 `client.chat` 和 `/llm/chat`。
4. **检索只有一条**：BM25/分块/混合检索复用 `packages/local-hub/retrieval/` 的 `createBM25Index`、`chunkDocument`、`createRetrievalModule`、`createRetrievalStore`；手机端只持有自己的实体，Local Hub RAG 文档由 Local Hub owner 持有。需要 RAG 时通过注入的 `retrievalPort` 调 owner，不复制算法或存储。
5. **许可证边界**：DeepSeek chat-demo 的 README 标注 MIT；SillyTavern 类功能只作为行为/格式参考，若其代码为 AGPL，不得复制源码、资源或测试夹具。角色卡 V2/V3、ZIP、正则、世界书等用独立实现和公开格式规格测试。

### 3.2 建议文件与模块边界

最小可行路径是扩展现有 `packages/standalone/mobile/`，不要新建 `packages/mobile-*` 平行框架。建议按职责拆分（可以分阶段落地，首期不要求一次拆完）：

| 文件 | 状态 | 职责 |
|---|---|---|
| `packages/standalone/mobile/contracts.mjs` | 新增 | 统一 `MOBILE_SCHEMA_VERSION = 2`、DTO 校验、大小限制、错误码、`MobileError` 到 HTTP 状态映射、请求 ID；导出纯函数，不写存储 |
| `packages/standalone/mobile/contracts.d.ts` | 新增 | 服务端/前端共享的 TypeScript 声明；运行时仍以 `.mjs` 校验为准 |
| `packages/standalone/mobile/migrate.mjs` | 新增 | `migrateV1ToV2()`：读取 v1 `state.json`，拆分聊天文件，原子写 v2，保留 `state.v1.bak.json` |
| `packages/standalone/mobile/store.mjs` | 演进 | 保持唯一 `MobileStore`；v2 文件布局、`lstat`/边界/原子写、blob 配额、schema 校验、读改写队列；不把路径交给调用方 |
| `packages/standalone/mobile/entities.mjs` | 演进 | v2 `CharacterCard`、`Lorebook`、`MemoryRecord`、`Preset`、`RegexScript`、`ChatRecord`、`MessageNode`、`GroupConfig` 的归一化和树校验 |
| `packages/standalone/mobile/chat-service.mjs` | 可选拆分 | `chats`、`runStream`、分支、重生成、继续、取消、幂等；首期可继续留在 `service.mjs` |
| `packages/standalone/mobile/library-service.mjs` | 可选拆分 | 角色/人格/世界书/记忆/预设/正则 CRUD；世界书条目补丁和角色卡导入/导出 |
| `packages/standalone/mobile/group.mjs` | 新增 | 群聊成员、发言顺序、回合策略、`nextSpeaker()`、打断；不直接写 store |
| `packages/standalone/mobile/summary.mjs` | 新增 | 模型摘要/记忆抽取；调用 `runtime.complete`，有超时/取消/长度上限/失败回退；不直接写 store，返回候选由 service 提交 |
| `packages/standalone/mobile/card.mjs` | 新增 | 角色卡 V2/V3 JSON/PNG 校验、归一化、导出；不访问网络，不接受路径 |
| `packages/standalone/mobile/search-service.mjs` | 新增 | 跨 chats/characters/lorebooks/memories/presets 的索引和查询；复用 retrieval 的 tokenizer/BM25，不复制算法 |
| `packages/standalone/mobile/backup-service.mjs` | 新增 | JSON/ZIP 备份、导入 staging、冲突策略、版本迁移；ZIP 安全校验不依赖任意解压路径 |
| `packages/standalone/mobile/retrieval-port.mjs` | 新增 | 将 Local Hub `retrieval` owner 暴露为最小 `search/answer/index/remove` 端口；没有 Local Hub 时明确 `MOBILE_RETRIEVAL_UNAVAILABLE` |
| `packages/standalone/mobile/gateway.mjs` | 演进 | 设备 Cookie 认证、scope 映射、allowlist、Origin/CSRF、CSP、经典页策略；不得把所有管理路由直接转发 |
| `packages/standalone/mobile/http.mjs` | 可选新增 | 统一 JSON body 读取、Content-Type、大小限制、错误 envelope、`requestId`；首期可先抽 `management.mjs` 的 `readBody` 逻辑 |
| `packages/standalone/mobile/service.mjs` | 演进 | 组合上述 owner；保留 `createMobileService()` 对外符号，避免 `service.mjs` 与 `management.mjs` 双写 |
| `packages/standalone/management.mjs` | 仅装配 | 继续提供 `/api/management/mobile/*`、`mobileSession()` 内部桥和 `/local-hub` 代理；不保存移动业务状态 |
| `packages/standalone/service.mjs` | 仅装配 | 注入 `runtime`、`localHub`、`mobile`、`management`；启动/关闭 `mobileStore`/`mobileService`/`mobileGateway` |
| `packages/local-hub/registry.mjs` | 不改语义 | 继续注册 retrieval、inference、media、voice 等 owner；手机端只消费已有模块 |
| `packages/standalone/frontend/mobile/types.ts` | 演进 | 与 `contracts.d.ts` 对齐的客户端类型；不得成为运行时校验 authority |
| `packages/standalone/frontend/mobile/api.ts` | 演进 | 统一调用 `mobileRequest`/`streamChat`；保留 v1 响应兼容；不再自行推断/写入业务状态 |
| `packages/standalone/frontend/mobile/*` | 视图 | `ChatTab`/`TavernTab`/`OfmTab`/`MeTab` 和二级视图只做展示、草稿和用户操作；不直接持久化业务数据 |

### 3.3 依赖方向

```text
frontend/mobile/*  ──HTTP──>  management.mjs / mobile gateway
                                  │
                                  ├─ mobile/service.mjs ──> mobile/store.mjs
                                  │          ├─ entities.mjs
                                  │          ├─ prompt.mjs
                                  │          ├─ summary.mjs ──> runtime.complete(onChunk)
                                  │          ├─ search-service.mjs ──> retrieval/bm25.mjs
                                  │          └─ retrieval-port.mjs ──> local-hub/retrieval owner
                                  └─ local-hub/*（原 owner，不把状态搬进 mobile）
```

`management.mjs` 不得反向读取/写 `mobile/state.json`；`mobile` 不得直接写 `management` 的 settings/stats，也不得直接调用上游 provider。需要展示桌面摘要时，由 `management` 的 DTO 注入；需要变更桌面设置时，调用现有 management 路由并经过 scope 检查。

## 4. 存储 Schema（版本化）

### 4.1 目标文件布局

```text
<dataDir>/mobile/
  state.json                    # schemaVersion: 2；设备、角色、人格、世界书、记忆、预设、正则、设置
  chats/<chatId>.json           # schemaVersion: 2；每个会话独立文件，避免 state.json 16 MiB 上限
  blobs/<sha256>                # 内容寻址附件/头像；不存数据库内，不使用用户提供的路径
  search-index.json             # schemaVersion: 1；派生索引，可删除重建
  import-stage/<uuid>/          # 导入 staging；校验成功后原子替换，失败清理
  state.v1.bak.json             # 迁移备份；不进入导出包
```

约束：

- `chatId` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$`；`blobId` 必须匹配 `^[a-f0-9]{64}$`；目录名不允许 `..`、分隔符、控制字符、Windows 保留名。
- 文件写入使用“临时文件 + fsync/rename”原子替换；每个进程只有一个写队列（沿用 `store.mjs` 的 `run()` 串行化）。
- 读取时 `lstat` 必须为普通文件，拒绝 symlink；解析后再次校验 `path.dirname(file) === root`。
- `state.json`、`chats/*.json` 的 JSON 字节上限分别由 `contracts.mjs` 固定；超限返回 `MOBILE_STORE_TOO_LARGE`/`MOBILE_FIELD_TOO_LARGE`，不截断后假装成功。
- `search-index.json` 是派生数据，重建失败不能让主业务读写失败；索引中的正文仍以 owner 文件为准。

### 4.2 `state.json`（schemaVersion 2）

```json
{
  "schemaVersion": 2,
  "revision": 42,
  "devices": [
    {
      "id": "dev_...",
      "name": "Phone",
      "tokenHash": "sha256...",
      "scopes": ["chat", "library", "ofm:read"],
      "createdAt": "2026-12-19T00:00:00.000Z",
      "lastSeenAt": "2026-12-19T00:00:00.000Z",
      "expiresAt": "2027-01-18T00:00:00.000Z"
    }
  ],
  "characters": [],
  "personas": [],
  "lorebooks": [],
  "memories": [],
  "presets": [],
  "regexScripts": [],
  "settings": {
    "schemaVersion": 2,
    "defaultModel": "",
    "defaultPresetId": null,
    "defaultPersonaId": null,
    "defaultCharacterId": null,
    "memoryEnabled": true,
    "autoMemory": false,
    "memoryMode": "local",
    "memoryTopK": 6,
    "memoryBudget": 4000,
    "summaryMode": "local",
    "historyDepth": 30,
    "authorNote": "",
    "streaming": true,
    "haptics": true,
    "updatedAt": "2026-12-19T00:00:00.000Z"
  },
  "search": {
    "schemaVersion": 1,
    "dirty": false,
    "lastIndexedAt": null
  }
}
```

迁移规则（`migrateV1ToV2`）：

1. 读取 v1 `state.json`，严格校验 `schemaVersion === 1`；先复制为 `state.v1.bak.json`。
2. 将 `chats[]` 逐个写入 `chats/<id>.json`，保留节点、`parentId`、`activeLeafId`、`summary`、`summaryUpdatedAt`；若聊天内出现非法树，整体迁移失败并保持 v1 可读，不部分丢数据。
3. 为 `devices` 补 `scopes`，缺省只给 `["chat","library"]`，不给 admin/credential scope。
4. 写 v2 `state.json` 和迁移 marker；只有 marker 写入成功后才删除旧 chats 数组。失败回滚到 v1 文件，服务返回 `MOBILE_STORAGE_UNSAFE` 并保持只读。

### 4.3 `chats/<chatId>.json`（schemaVersion 2）

```json
{
  "schemaVersion": 2,
  "id": "chat_...",
  "title": "New Chat",
  "createdAt": "2026-12-19T00:00:00.000Z",
  "updatedAt": "2026-12-19T00:00:00.000Z",
  "lastMessageAt": "2026-12-19T00:00:00.000Z",
  "model": "provider/model",
  "mode": "single",
  "group": null,
  "characterId": null,
  "characterIds": [],
  "personaId": null,
  "lorebookIds": [],
  "presetId": null,
  "regexScriptIds": [],
  "activeLeafId": "node_...",
  "nodes": [
    {
      "id": "node_...",
      "parentId": null,
      "role": "assistant",
      "content": "",
      "reasoning": "",
      "attachments": [],
      "sources": [],
      "state": "done",
      "model": "provider/model",
      "characterId": null,
      "speakerId": null,
      "reasoningEffort": null,
      "selectedChildId": null,
      "turnIndex": 0,
      "usage": {},
      "error": null,
      "createdAt": "2026-12-19T00:00:00.000Z",
      "updatedAt": "2026-12-19T00:00:00.000Z"
    }
  ],
  "summary": "",
  "summaryUpdatedAt": null,
  "summarySourceLeafId": null,
  "summaryRevision": 0,
  "pinned": false,
  "archived": false,
  "folderId": null,
  "tags": [],
  "authorNote": "",
  "meta": {}
}
```

`GroupConfig`（`mode: "group"` 时）：

```json
{
  "schemaVersion": 1,
  "memberIds": ["char_a", "char_b"],
  "order": ["char_a", "char_b"],
  "turnStrategy": "round_robin",
  "maxTurnsPerRequest": 1,
  "allowUserInterrupt": true,
  "autoContinue": false,
  "activeSpeakerId": null
}
```

- `memberIds` 是群聊成员权威字段；`characterIds` 是兼容投影，保存时必须与 `memberIds` 一致或由 owner 同步。
- 每条 assistant 节点必须有 `characterId`/`speakerId`，便于分支和群聊回放；节点树仍由 `parentId` + `activeLeafId` 管理，`selectedChildId` 记录当前选中的子分支。
- 任何 patch 必须运行 `assertChatTree()`；禁止自环、孤儿 parent、重复节点 id、跨聊天引用节点。

### 4.4 角色卡、世界书、记忆、预设、正则

#### CharacterCard v2

存储字段沿用现有 `entities.mjs` 的 camelCase，补齐交换格式：

```ts
type CharacterCardV2 = {
  schemaVersion: 2
  id: string
  spec: 'ofm_mobile' | 'chara_card_v2' | 'chara_card_v3'
  specVersion: string
  name: string
  tagline: string
  description: string
  personality: string
  scenario: string
  firstMessage: string
  alternateGreetings: string[]
  systemPrompt: string
  postHistoryInstructions: string
  exampleDialogue: string
  creatorNotes: string
  creator: string
  characterVersion: string
  tags: string[]
  avatarBlobId: string | null
  favorite: boolean
  extensions: Record<string, unknown>
  characterBook: CharacterBookV2 | null
  createdAt: string
  updatedAt: string
}
```

导入规则：

- 接受 V2/V3 的 `{spec, spec_version, data:{...}}` 包装或 legacy 平铺字段；只读取白名单字段，未知字段只进入有大小限制的 `extensions`。
- `first_mes`/`firstMessage`、`mes_example`/`exampleDialogue`、`system_prompt`/`systemPrompt`、`post_history_instructions`/`postHistoryInstructions`、`alternate_greetings`/`alternateGreetings`、`character_book`/`characterBook` 统一映射。
- `characterBook` 必须是对象，条目数量/字段大小有限；不自动合并进某个世界书，导入时返回 `embeddedLorebook` 供 UI 明确选择“创建世界书”或保留卡片内嵌。
- JSON 最大 4 MiB；PNG 最大 8 MiB；PNG 仅解析 `tEXt`/`iTXt` 中 `chara` 载荷，不解码任意图片内容，不访问 URL；导出时固定 `spec: chara_card_v3`、`spec_version: 3.0`，并保留 `extensions`。

#### Lorebook v2

```ts
type LoreEntryV2 = {
  id: string
  keys: string[]
  secondaryKeys: string[]
  selectiveLogic: 'and_any' | 'and_all' | 'not_all' | 'not_any'
  content: string
  enabled: boolean
  constant: boolean
  caseSensitive: boolean
  order: number
  position: 'before_char' | 'after_char' | 'before_history' | 'after_history'
  depth: number
  probability: number
  scanDepth: number | null
  group: string
  comment: string
}
type LorebookV2 = {
  schemaVersion: 2
  id: string
  name: string
  description: string
  entries: LoreEntryV2[]
  linkedCharacterIds: string[]
  createdAt: string
  updatedAt: string
}
```

`prompt.mjs` 必须按 `position`/`depth`/`order`/`group` 生效：`before_char`、`after_char` 插入角色描述前后；`before_history`、`after_history` 插入历史前后；`depth` 控制历史窗口；`group` 做组内互斥/优先级；`probability` 仍只用于选择时，不让不可预测结果改变持久化内容。随机性只影响本次组装，必须记录 `selectedLore` 供调试。

#### MemoryRecord v2

```ts
type MemoryRecordV2 = {
  schemaVersion: 2
  id: string
  type: 'fact' | 'preference' | 'event' | 'relation' | 'other'
  content: string
  keywords: string[]
  importance: number
  confidence: number
  pinned: boolean
  archived: boolean
  characterId: string | null
  sourceChatId: string | null
  sourceNodeIds: string[]
  retrievalDocumentId: string | null
  createdAt: string
  updatedAt: string
}
```

- `content` 是移动 owner 的权威文本；`retrievalDocumentId` 只保存 Local Hub RAG 索引引用，索引可由 `content` 重建，不反向覆盖 memory。
- 检索打分复用 `packages/local-hub/retrieval/bm25.mjs` 的 `createBM25Index`/`tokenize`；`prompt.mjs` 的 `selectMemories()` 保留 topK、预算、pinned、character 过滤。

#### Preset v2 / RegexScript v2

```ts
type PresetV2 = {
  schemaVersion: 2
  id: string
  name: string
  description: string
  temperature: number
  topP: number
  topK: number | null
  maxTokens: number
  reasoningEffort: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  historyDepth: number
  maxContext: number | null
  stopStrings: string[]
  authorNote: string
  authorNoteDepth: number
  prompts: PromptModule[]
  default: boolean
  createdAt: string
  updatedAt: string
}
type RegexScriptV2 = {
  schemaVersion: 2
  id: string
  name: string
  pattern: string
  flags: string
  replacement: string
  scope: 'output' | 'prompt' | 'display'
  enabled: boolean
  order: number
  createdAt: string
  updatedAt: string
}
```

正则必须服务端校验（`new RegExp`、flags 唯一且只允许 `gimsuy`），并有执行上限（替换次数、输出长度）防止灾难性回溯；前端校验只是体验优化。

### 4.5 备份 schema

`MobileBackup` 从 v1 升级为 `schemaVersion: 2`，同时导入器接受 v1：

```json
{
  "schemaVersion": 2,
  "exportedAt": "2026-12-19T00:00:00.000Z",
  "format": "ofm-mobile-json",
  "settings": {},
  "characters": [],
  "personas": [],
  "lorebooks": [],
  "memories": [],
  "presets": [],
  "regexScripts": [],
  "chats": [],
  "blobs": {
    "<sha256>": { "name": "avatar.png", "mime": "image/png", "dataBase64": "..." }
  }
}
```

不导出：`devices`、`tokenHash`、`ofm_mobile` Cookie、管理会话、Local Hub 凭据、上游 API Key。ZIP 导出时固定 `manifest.json` + `data/*` + `blobs/*`；导入先写 `import-stage`，校验全部成员、CRC、路径、总大小/压缩比和 schema 后才替换，失败不改现有数据。

## 5. API 契约

### 5.1 前缀与鉴权

- 管理前缀：`/api/management`；手机专属前缀：`/api/management/mobile`。
- 管理控制面由 `management.mjs` 的本地会话（`sessionAuthenticated`）保护；手机网关通过内部 `mobileSession(deviceId)` 创建管理会话，但**目标契约要求改为按设备 scope 授予最小权限**。
- 局域网网关前缀：`/api/mobile`；默认仅显式开启 `standaloneMobileEnabled` 时监听。默认监听地址应为 loopback 或用户选择的局域网接口；`0.0.0.0` 必须由用户显式确认并显示风险。
- 认证：设备 token 只通过 `POST /api/mobile/pair` 交换一次，服务端仅保存 `sha256(token)`；浏览器侧 Cookie 为 `HttpOnly; SameSite=Lax; Path=/`，生产建议在 TLS 终止时加 `Secure`；不把 token 放入 URL、日志或备份。
- 所有写请求要求 `Content-Type: application/json`（导入 ZIP 使用 `application/zip`）；拒绝跨站 `Origin`/`Sec-Fetch-Site: cross-site`；不设置宽泛 CORS。

### 5.2 现有路由（保留兼容）

| 方法与路径 | 用途 | 认证/scope | 备注 |
|---|---|---|---|
| `GET /api/management/summary` | 桌面摘要/模型目录/插件页 | `device` 或 `ofm:read` | 返回必须过滤敏感字段；现有 `summary()` 有 `dataDir`/设置，应做移动投影 |
| `GET /api/management/stats` | 用量统计 | `device` 或 `ofm:read` | 不返回账户凭据 |
| `POST /api/management/settings` | 服务设置 | `admin` | 普通手机设备默认拒绝；只允许白名单 UI 设置走移动设置 |
| `GET /api/management/mobile` | 移动服务状态 | `device` | 返回 store 状态/activeStreams，不返回路径 |
| `GET/POST /api/management/mobile/settings` | 移动业务设置 | `device` | 校验白名单；不写 UI theme/lang |
| `GET /api/management/mobile/library` | 角色/人格/世界书/记忆/预设/正则快照 | `device` | 返回 blob URL 而不是本地路径 |
| `POST /api/management/mobile/library/:collection` | 新建库项 | `device` | collection 白名单 |
| `PUT/DELETE /api/management/mobile/library/:collection/:id` | 更新/删除库项 | `device` | id 严格校验；删除需确认/幂等 |
| `GET/POST /api/management/mobile/chats` | 列表/创建会话 | `device` | 列表不返回完整节点；支持 q/pinned/archived |
| `GET/PATCH/DELETE /api/management/mobile/chats/:id` | 会话详情/标题与绑定/删除 | `device` | PATCH 只允许白名单字段；树校验 |
| `POST /api/management/mobile/chats/clear` | 清空会话 | `device` | 必须 `confirm:true`；不清 devices/settings/blobs（或明确 GC 策略） |
| `POST /api/management/mobile/chats/stream` | 聊天 SSE | `device` | 见 5.4 |
| `POST /api/management/mobile/chats/:id/summarize` | 生成/刷新摘要 | `device` | v2 调用模型桥；失败保留旧摘要 |
| `PATCH/DELETE /api/management/mobile/chats/:chatId/nodes/:nodeId` | 编辑/删除分支节点 | `device` | 删除子树需明确返回新 activeLeafId |
| `POST /api/management/mobile/memories/extract` | 从会话抽取记忆 | `device` | 请求 `{chatId, mode?: 'local'|'model', model?}`；返回候选/已保存项，不覆盖手改内容 |
| `GET /api/management/mobile/backup` | 导出 JSON 备份 | `device` | 默认不包含设备 token/管理会话 |
| `POST /api/management/mobile/backup/import` | 导入 JSON/ZIP | `device` | staging + 校验 + 冲突策略；见 5.5 |
| `GET /api/management/mobile/blobs/:id` | 读取附件/头像 | `device` | 只读 content-addressed；`Content-Type` 白名单；不执行内容 |
| `POST /api/management/mobile/pairing-code` | 本机生成配对码 | 本机 `admin` | 5 分钟、单次、限流；不在日志打印 |
| `GET /api/management/mobile/devices` | 设备列表 | 本机 `admin` 或 `device:list` | 只返回公共设备字段 |
| `POST /api/management/mobile/devices/revoke` | 撤销设备 | 本机 `admin` | 同时撤销内部管理会话 |
| `POST /api/mobile/pair` | 设备配对 | 配对码 | 限流/Origin/Content-Type；成功设置 Cookie |
| `GET /api/mobile/session` | 检查设备会话 | 设备 Cookie | 未认证返回 `{authenticated:false}`，不泄露细节 |
| `POST /api/mobile/logout` | 设备退出/撤销 | 设备 Cookie | 清理内部会话和 Cookie |

### 5.3 需要新增/演进的移动路由

| 方法与路径 | 用途 | 请求/响应要点 |
|---|---|---|
| `GET /api/management/mobile/capabilities` | 设备可见能力与 scope | `{schemaVersion:2, scopes, features:{chat, tavern, ofm, localHub, plugins}, mobileGateway:{enabled,port,baseUrls}}`；不返回密钥 |
| `POST /api/management/mobile/chats/:id/group` | 配置群聊 | `{group: GroupConfig}`；成员必须存在、去重、至少 1 个、最多 32 个；返回 `ChatRecordV2` |
| `POST /api/management/mobile/library/characters/import` | 角色卡 JSON/PNG 导入 | `{format:'json'|'png', dataBase64, merge?: 'new'|'replace'}`；返回 `{card, warnings}`，不自动覆盖同名卡 |
| `GET /api/management/mobile/library/characters/:id/export?format=json|png` | 角色卡导出 | 返回 JSON 或 PNG；不包含本地路径/token；PNG 输出固定 V3 |
| `POST /api/management/mobile/library/lorebooks/:id/entries` | 单条世界书条目补丁/追加 | `{op:'upsert'|'remove', entry}`；避免每次传整本 2000 条 |
| `GET /api/management/mobile/search` | 跨库搜索 | `q`, `types`（chats/characters/lorebooks/memories/presets），`limit<=50`, `cursor`；返回摘要片段和 `ref`，不返回凭据 |
| `POST /api/management/mobile/search/rebuild` | 重建派生索引 | 本机/`device` 可选；返回 `{queued:true}` 或同步 `{indexedAt}`；不改变业务文件 |
| `POST /api/management/mobile/retrieval/search` | 记忆/RAG 检索适配 | `{query, topK, scope:'memories'|'rag'|'both'}`；内部委派 `retrieval-port.mjs`，无 owner 时 503 |
| `POST /api/management/mobile/retrieval/answer` | RAG 回答适配 | 同上；调用 Local Hub retrieval answer，不复制其实现；默认 `device` 不返回上游密钥 |
| `GET /api/management/mobile/chats/:id/summary` | 读取摘要元数据 | 可选；返回 `{summary, summaryUpdatedAt, summarySourceLeafId, summaryRevision, stale}` |

对现有 `management.mjs` 的桌面管理路由，**不新增手机端重复路由**；手机端若需要控制桌面设置，使用显式 `admin` scope 的现有路由，并由 gateway 的 `mobileRouteAllowlist` 逐条放行。未列入 allowlist 的 `/api/management/*` 一律 `403 MOBILE_FORBIDDEN`。

### 5.4 流式协议

#### A. 手机会话流：`POST /api/management/mobile/chats/stream`

请求：

```json
{
  "chatId": "chat_...",
  "parentId": "node_...",
  "action": "send",
  "model": "provider/model",
  "userText": "...",
  "attachments": [
    { "name": "image.png", "mime": "image/png", "size": 1234, "dataUrl": "data:image/png;base64,..." }
  ],
  "options": {
    "thinking": true,
    "reasoningEffort": "low",
    "search": false,
    "temperature": 0.7,
    "maxTokens": 2048
  },
  "overrides": {
    "characterId": null,
    "characterIds": [],
    "personaId": null,
    "lorebookIds": [],
    "presetId": null,
    "regexScriptIds": [],
    "authorNote": ""
  },
  "clientTurnId": "client-generated-id"
}
```

`action`：`send`、`regenerate`、`continue`。`parentId` 必须属于 `chatId`；`clientTurnId` 在 5 分钟内幂等，重复请求返回同一 `turnId`/已有节点，不能重复追加 user/assistant。

响应头：

```http
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-store
Connection: keep-alive
X-Accel-Buffering: no
X-Content-Type-Options: nosniff
```

事件顺序与格式（每个 `data` 是 JSON，事件名同时写在 `event:` 和 JSON `type` 中，兼容现有客户端）：

```text
event: start
data: {"type":"start","seq":1,"turnId":"turn_...","chatId":"chat_...","userNode":{...},"assistantNode":{...},"title":"..."}

event: status
data: {"type":"status","seq":2,"phase":"searching|reading|thinking|composing|saving","message":"..."}

event: sources
data: {"type":"sources","seq":3,"sources":[{"index":1,"title":"...","url":"https://...","snippet":"..."}]}

event: delta
data: {"type":"delta","seq":4,"content":"...","reasoning":"..."}

event: usage
data: {"type":"usage","seq":5,"input":100,"output":20,"reasoning":0,"total":120}

event: done
data: {"type":"done","seq":6,"status":"completed|cancelled|failed","nodeId":"node_...","chatId":"chat_...","activeLeafId":"node_...","title":"...","updatedAt":"..."}

data: [DONE]
```

规则：

- `start` 必须先于任何 `delta`；`done` 是唯一成功终态；`error` 是流内错误，若已经持久化 assistant 节点，必须带 `nodeId`，随后发送 `done(status:"failed")` 和 `[DONE]`，不能留下未结束的流。
- 取消：客户端 abort/关闭连接 -> 服务端 abort `runtime.complete` 的 `AbortSignal` -> 将已生成部分写入 assistant 节点并标记 `state: "cancelled"` -> 若连接仍可写，发 `done(status:"cancelled")` 与 `[DONE]`；已断开则只持久化，不尝试写网络。
- 心跳：每 15 秒写 `: ping\n\n`；心跳不是 JSON 事件，不计入 `seq`。
- 帧大小：单个 SSE 事件最大 256 KiB；单次 assistant 文本/推理累计上限建议 256000 字符（与 `entities.mjs` 对齐）；超限发 `error` + `MOBILE_BODY_TOO_LARGE`。
- 上游错误：只发送固定 `code` 和脱敏 `message`，不转发上游原始响应、headers、URL 查询串或凭据。`runtime.complete` 的 `finish` 中 `error/aborted` 映射为 `MOBILE_UPSTREAM_ERROR`/`MOBILE_CANCELLED`。
- 重连：聊天流不做事件重放；客户端收到断线后调用 `GET /chats/:id`，以 `activeLeafId`/节点 `state` 对齐；`clientTurnId` 防止用户重发产生重复节点。

#### B. Local Hub `/api/management/local-hub/llm/chat`

现有协议是 OpenAI chunk SSE：`POST` body `{modelId,messages,tools?,maxTokens?,temperature?}`，响应 `data: {"id","object":"chat.completion.chunk","choices":[...]}\n\n`，结束 `event: done|cancelled|error` + `data: [DONE]`。它**不保存会话**，仅用于 Local Studio playground；手机聊天不得用这个端点保存历史。

#### C. Local Hub `/api/management/local-hub/events`

统一 Job/状态事件流：

- 请求 `GET /events`，可用 `Last-Event-ID` 或 `?after=<bootId:sequence>`；
- 帧为 `id: <bootId>:<sequence>`、`event: <type>`、`data: <JSON>`；
- ring 容量 256，`LH_REPLAY_EXPIRED`（409）要求客户端重新拉 `/status`；
- 心跳 `: keepalive`；连接数上限 16（`events.mjs`），超限 `LH_RATE_LIMITED`。

### 5.5 错误码与 HTTP 映射

统一错误 envelope（新客户端同时兼容现有 `{error:string,code}`）：

```json
{
  "error": {
    "code": "MOBILE_INVALID_FIELD",
    "message": "human readable, localized",
    "details": { "field": "content" },
    "retryable": false
  },
  "requestId": "req_..."
}
```

| 错误码 | HTTP | 触发条件 |
|---|---:|---|
| `MOBILE_UNAUTHENTICATED` | 401 | 无/过期设备 Cookie 或设备 token 无效 |
| `MOBILE_PAIR_INVALID` | 401 | 配对码错误、过期、已使用 |
| `MOBILE_PAIR_RATE_LIMITED` | 429 | 配对尝试超过窗口限制 |
| `MOBILE_FORBIDDEN` | 403 | scope 不足或跨站/禁止的路径 |
| `MOBILE_NOT_FOUND` | 404 | 实体/路由不存在 |
| `MOBILE_METHOD_NOT_ALLOWED` | 405 | 方法不匹配 |
| `MOBILE_INVALID_REQUEST` / `MOBILE_INVALID_FIELD` / `MOBILE_INVALID_ID` / `MOBILE_INVALID_JSON` | 400 | 结构、字段、id、JSON 非法 |
| `MOBILE_INVALID_TREE` / `MOBILE_DUPLICATE_ID` | 400 | 分支树/重复 id |
| `MOBILE_INVALID_REGEX` | 400 | 正则 flags/pattern 非法 |
| `MOBILE_INVALID_BACKUP` / `MOBILE_IMPORT_CONFLICT` | 400/409 | 备份 schema 非法/冲突策略拒绝 |
| `MOBILE_EMPTY_MESSAGE` / `MOBILE_EMPTY_CHAT` / `MOBILE_MODEL_REQUIRED` / `MOBILE_CHAT_REQUIRED` | 400 | 发送/分支/模型前置条件不满足 |
| `MOBILE_REQUEST_TOO_LARGE` / `MOBILE_FIELD_TOO_LARGE` / `MOBILE_ATTACHMENT_TOO_LARGE` / `MOBILE_BLOB_TOO_LARGE` / `MOBILE_BLOB_QUOTA` / `MOBILE_BLOB_LIMIT` / `MOBILE_BACKUP_TOO_LARGE` / `MOBILE_STORE_TOO_LARGE` / `MOBILE_PROMPT_TOO_LARGE` | 413 | 各层大小/配额限制 |
| `MOBILE_UNSUPPORTED_MEDIA_TYPE` | 415 | Content-Type/MIME 不支持 |
| `MOBILE_UNSUPPORTED_ATTACHMENT` | 415 | 附件 MIME 不在白名单 |
| `MOBILE_NOT_SUPPORTED` | 501 | 当前宿主/模型/能力不支持 |
| `MOBILE_NOT_READY` | 503 | owner/模型/Local Hub 未就绪 |
| `MOBILE_STORAGE_UNSAFE` / `MOBILE_STORAGE_FAILED` | 500/503 | 路径/权限/磁盘/迁移失败 |
| `MOBILE_STORE_CLOSED` | 503 | 服务正在关闭 |
| `MOBILE_CANCELLED` | 499 | 用户取消/连接关闭 |
| `MOBILE_STREAM_TIMEOUT` | 504 | 生成超时 |
| `MOBILE_UPSTREAM_ERROR` / `MOBILE_INTERRUPTED` | 502 | 模型桥/上游失败或流中断 |
| `MOBILE_RATE_LIMITED` | 429 | 请求/流/搜索/配对限流 |
| `MOBILE_RETRIEVAL_UNAVAILABLE` / `MOBILE_SEARCH_UNAVAILABLE` | 503 | 复用端口不可用 |
| `MOBILE_CONSENT_REQUIRED` | 403 | 语音/外部服务/敏感操作缺少用户同意 |
| `MOBILE_SCHEMA_UNSUPPORTED` | 409 | 未知 schema 版本，拒绝静默降级 |

兼容约束：`packages/standalone/frontend/mobile/api.ts` 的 `MobileApiError` 当前从 `record.error` 或 `nested.message` 读取；服务端升级 envelope 时保留 `error.message` 与顶层 `code` 至少一个兼容字段，前端在 v2 阶段同时解析两种形状。

## 6. 安全边界

### 6.1 认证与最小权限

1. 设备记录默认 scope 为 `["chat","library"]`；`ofm:read` 只允许读取摘要/统计；`admin` 仅在本机管理页明确授权后才可授予，且可撤销。
2. `packages/standalone/mobile/gateway.mjs` 必须从 `managementAllowed`（当前任何 `/api/management/*` 都放行）改为显式 route allowlist；每个 allowlist 项绑定 scope。尤其禁止普通设备访问：
   - `/api/management/key`、`/key/rotate`、`/lan/key*`；
   - `/providers/*`、`/channels/rpc`、`/eac/*`；
   - `/plugins/secret`、`/plugins/install-local`、`/plugins/config` 的密钥字段；
   - `/native/rpc`、`/workbench/clients/*`、`/desktop-update/*`。
3. 经典页 iframe 是桌面能力代理，不是授权绕过；只有具备对应 scope 的路径才可加载。`classicAllowed` 不应在普通设备 scope 下无条件代理 `/` 与 `/index.html`。
4. 内部 `management.mobileSession(deviceId)` 仍只由 gateway 在 host 内部调用，不能从 HTTP 请求参数/请求头接受 `deviceId`；session 与设备撤销必须原子关联，撤销后旧 Cookie/旧内部 session 立即失效。

### 6.2 Cookie、CSRF、CSP

- `ofm_mobile`：`HttpOnly; SameSite=Lax; Path=/`；TLS 时 `Secure`；`Max-Age` 与设备 TTL 一致；不要在响应体返回 token。
- `/api/mobile/pair`、`/session`、`/logout` 检查 `Origin`（如存在）与 `Sec-Fetch-Site`，拒绝跨站；不返回 `Access-Control-Allow-Origin: *`。
- 保留 `gateway.mjs` 的 CSP：`default-src 'self'; script-src 'self'; ... frame-ancestors 'none'; base-uri 'none'; form-action 'self'`；插件 iframe 使用独立 sandbox，不能放宽为 `allow-same-origin`。
- 管理响应继续 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。

### 6.3 大小、路径和存储

| 对象 | 建议上限/约束 |
|---|---|
| JSON 控制请求 | 256 KiB（`mobile/settings` 等）；普通管理 body 沿用 `MAX_BODY_BYTES` |
| 库项文本 | 单字段按 `entities.mjs` 现有上限（如角色 32000 字符、世界书条目 32000 字符、记忆 8000 字符）；整请求不超过 2 MiB |
| 角色卡 JSON/PNG | JSON 4 MiB、PNG 8 MiB；PNG 只解析 card chunk |
| 聊天请求（含 base64 附件） | 24 MiB；附件数量 <= 16；单 blob <= 8 MiB |
| blob 配额 | 256 MiB、4096 个；超限 413，不静默淘汰现有附件 |
| 备份 | JSON 24 MiB；ZIP 解压总量 <= 256 MiB、文件数 <= 4096、压缩比 <= 100（可配置但必须有界） |
| Prompt | 512 KiB（`MAX_PROMPT_BYTES`）；历史深度/记忆预算截断，不发送超限请求 |
| 搜索 | query <= 8000 字符、topK <= 50；索引文档数量/正文大小有上限 |
| SSE | 单帧 <= 256 KiB；单连接超时/心跳/取消；连接数有界 |

路径规则：

- 客户端只能提交业务 id 和 content-addressed blob id，不能提交文件路径、目录、解压目标、tar/unzip 参数。
- `store.mjs` 以 `dataDir` 为绝对根，写入前校验 `path.dirname(file) === root`；使用 `lstat` 拒绝符号链接、硬链接和非常规文件；Windows 额外拒绝保留名、尾随点/空格、大小写冲突和 ADS 冒号。
- 导入/导出文件名由服务端生成并做 ASCII/Unicode 安全化；不使用用户提供的文件名作为落盘路径。
- 归档导入使用 staging + 白名单成员（`manifest.json`、`data/*.json`、`blobs/<sha256>`）；不执行解压出来的文件，不跟随链接，不覆盖已有文件。

### 6.4 SSRF、网络和外部内容

- 联网搜索/链接阅读复用 `packages/standalone/mobile/web.mjs` 的 `createMobileWebSearch` 和 `packages/local-hub/research/fetch.mjs` 的 `createResearchFetcher`；不要新增无策略 `fetch()`。
- 只允许 `https:` 公共主机；拒绝 loopback、RFC1918、link-local、multicast、unspecified、云元数据地址、IPv6 mapped loopback；DNS 解析后固定 IP，重定向手动逐跳复验，禁止 `file:`/`data:`/`javascript:`/带 userinfo 的 URL。
- 请求不携带 Cookie、Authorization、代理凭据或用户浏览器 headers；响应限制大小、超时、重定向次数和内容类型；解析出的来源 URL 必须再次规范化为 HTTPS。
- 图片/角色卡/附件只做字节校验和本地解析，不因导入而自动下载头像 URL 或外部资源。
- Local Hub 的 `research`、`retrieval`、`vision`、`voice`、`media` 继续使用各自的 owner 策略；手机端不得绕过 owner 直连上游。

### 6.5 凭据与隐私

- 设备 token 只存 hash；日志、错误 details、备份、搜索结果、事件 data 中不得出现 token、Cookie、`forwardKey`、`managementKey`、`standaloneLanKey`、provider API Key、QQ clientSecret。
- 现有 `GET /api/management/key` 返回完整 forward key，手机端 `mobileApi.apiKey()` 也调用它；目标契约应改为：默认只返回 masked hint，真实值仅本机页面在用户明确操作后显示/复制，或通过一次性 local-only reveal 路由，不能给普通配对设备。
- 管理会话 Cookie 使用 `SameSite=Strict`（桌面）和移动内部会话的独立 cookie name；不要在 URL 中放 bootstrap token 给手机网关。
- 备份默认不包含 devices 和管理密钥；导出文件在 UI 明确提示“包含会话原文和附件，请妥善保管”。

## 7. 前后端 TypeScript 类型草案

### 7.1 前端：`packages/standalone/frontend/mobile/types.ts`

```ts
export type MobileTab = 'chat' | 'tavern' | 'ofm' | 'me'
export type MobileSchemaVersion = 2

export type MobileScope = 'chat' | 'library' | 'ofm:read' | 'admin'

export interface MobileCapabilities {
  schemaVersion: MobileSchemaVersion
  scopes: MobileScope[]
  features: {
    chat: boolean
    tavern: boolean
    ofm: boolean
    localHub: boolean
    plugins: boolean
  }
  mobileGateway: {
    enabled: boolean
    running: boolean
    host: string
    port: number | null
    baseUrls: string[]
    error: string | null
  }
}

export type MobileSummary = {
  version: string
  baseUrl: string
  networkMode: string
  automaticRefresh: boolean
  settings: MobileServiceSettings
  catalog: MobileModel[]
  mobile?: MobileGatewayState
}

export interface ChatRecordV2 {
  schemaVersion: 2
  id: string
  title: string
  createdAt: string
  updatedAt: string
  lastMessageAt: string
  model: string | null
  mode: 'single' | 'group'
  group: GroupConfig | null
  characterId: string | null
  characterIds: string[]
  personaId: string | null
  lorebookIds: string[]
  presetId: string | null
  regexScriptIds: string[]
  activeLeafId: string | null
  nodes: MessageNodeV2[]
  summary: string
  summaryUpdatedAt: string | null
  summarySourceLeafId: string | null
  summaryRevision: number
  pinned: boolean
  archived: boolean
  folderId: string | null
  tags: string[]
  authorNote: string
  meta: Record<string, unknown>
}

export interface MessageNodeV2 {
  id: string
  parentId: string | null
  role: 'system' | 'user' | 'assistant'
  content: string
  reasoning: string
  attachments: BlobRef[]
  sources: SourceCitation[]
  state: 'done' | 'streaming' | 'cancelled' | 'error'
  model: string | null
  characterId: string | null
  speakerId: string | null
  reasoningEffort: string | null
  selectedChildId: string | null
  turnIndex: number
  usage?: Usage
  error: { code: string; message: string } | null
  createdAt: string
  updatedAt: string
}

export interface GroupConfig {
  schemaVersion: 1
  memberIds: string[]
  order: string[]
  turnStrategy: 'round_robin' | 'manual' | 'mention'
  maxTurnsPerRequest: number
  allowUserInterrupt: boolean
  autoContinue: boolean
  activeSpeakerId: string | null
}

export interface CharacterCardV2 {
  schemaVersion: 2
  id: string
  spec: 'ofm_mobile' | 'chara_card_v2' | 'chara_card_v3'
  specVersion: string
  name: string
  tagline: string
  description: string
  personality: string
  scenario: string
  firstMessage: string
  alternateGreetings: string[]
  systemPrompt: string
  postHistoryInstructions: string
  exampleDialogue: string
  creatorNotes: string
  creator: string
  characterVersion: string
  tags: string[]
  avatarBlobId: string | null
  favorite: boolean
  extensions: Record<string, unknown>
  characterBook: CharacterBookV2 | null
  createdAt: string
  updatedAt: string
}

export type CharacterBookV2 = {
  name?: string
  description?: string
  scan_depth?: number
  token_budget?: number
  recursive_scanning?: boolean
  entries: Array<Record<string, unknown>>
}

export interface LorebookV2 {
  schemaVersion: 2
  id: string
  name: string
  description: string
  entries: LoreEntryV2[]
  linkedCharacterIds: string[]
  createdAt: string
  updatedAt: string
}

export interface MemoryRecordV2 {
  schemaVersion: 2
  id: string
  type: 'fact' | 'preference' | 'event' | 'relation' | 'other'
  content: string
  keywords: string[]
  importance: number
  confidence: number
  pinned: boolean
  archived: boolean
  characterId: string | null
  sourceChatId: string | null
  sourceNodeIds: string[]
  retrievalDocumentId: string | null
  createdAt: string
  updatedAt: string
}

export type ChatStreamEventV2 =
  | { type: 'start'; seq: number; turnId: string; chatId: string; userNode: MessageNodeV2 | null; assistantNode: MessageNodeV2; title?: string }
  | { type: 'status'; seq: number; phase: 'searching' | 'reading' | 'thinking' | 'composing' | 'saving' | 'search_failed'; message?: string }
  | { type: 'sources'; seq: number; sources: SourceCitation[] }
  | { type: 'delta'; seq: number; content?: string; reasoning?: string }
  | { type: 'usage'; seq: number; input?: number; output?: number; reasoning?: number; total?: number }
  | { type: 'done'; seq: number; status: 'completed' | 'cancelled' | 'failed'; nodeId?: string; chatId: string; activeLeafId?: string; updatedAt?: string }
  | { type: 'error'; seq: number; code: string; message: string; nodeId?: string; retryable?: boolean }
```

客户端约束：

- `mobileApi` 不再在 `ChatTab` 中自行构造完整 `ChatRecord` 作为权威状态；乐观 UI 只保存临时草稿，收到 `start` 后用服务端节点替换。
- `packages/standalone/frontend/mobile/api.ts` 的 `streamChat` 应解析 `event` 名和 JSON `type`，遇到未知事件记录但不崩溃；断线后调用 `mobileApi.chat(id)` 对齐。
- `MeTab` 的偏好（theme/lang/motion）仍使用 `ofm-theme`/`ofm-lang`/`ofm-motion`，不进入 `/mobile/settings`。

### 7.2 服务端：`packages/standalone/mobile/contracts.d.ts`

```ts
export type MobileId = string
export type MobileScope = 'chat' | 'library' | 'ofm:read' | 'admin'

export interface MobileErrorEnvelope {
  error: {
    code: string
    message: string
    details?: Record<string, string | number | boolean>
    retryable?: boolean
  }
  requestId?: string
}

export interface MobileContext {
  dataDir: string
  store: MobileStorePort
  runtime: {
    complete(
      request: { model: string; openAi?: Record<string, unknown>; chat?: boolean; signal?: AbortSignal },
      onChunk?: (chunk: MobileChunk) => void,
    ): Promise<MobileOutcome>
  }
  localHub?: {
    handleRequest(req: unknown, res: unknown, options?: Record<string, unknown>): Promise<boolean>
    registry?: { module(id: string): unknown }
  }
  now?: () => number
  logger?: { warn(code: string): void }
}

export type MobileChunk =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'usage'; usage: Record<string, unknown> }
  | { type: 'finish'; reason?: { kind?: string } }

export interface MobileOutcome {
  text?: string
  reasoning?: string
  usage?: Record<string, unknown>
  error?: string
}

export interface MobileStorePort {
  read<T>(fn: (state: MobileStateV2) => T): Promise<T>
  write<T>(fn: (state: MobileStateV2) => T): Promise<T>
  readChat(id: MobileId): Promise<ChatRecordV2 | null>
  writeChat(chat: ChatRecordV2): Promise<void>
  deleteChat(id: MobileId): Promise<void>
  readBlob(id: string): { bytes: Buffer; size: number }
  putBlob(bytes: Buffer, meta: BlobMeta): BlobRef
}

export interface MobileStateV2 {
  schemaVersion: 2
  revision: number
  devices: DeviceRecord[]
  characters: CharacterCardV2[]
  personas: PersonaV2[]
  lorebooks: LorebookV2[]
  memories: MemoryRecordV2[]
  presets: PresetV2[]
  regexScripts: RegexScriptV2[]
  settings: MobileSettingsV2
  search: SearchState
}

export interface MobileSettingsV2 {
  schemaVersion: 2
  defaultModel: string
  defaultPresetId: string | null
  defaultPersonaId: string | null
  defaultCharacterId: string | null
  memoryEnabled: boolean
  autoMemory: boolean
  memoryMode: 'local' | 'model'
  memoryTopK: number
  memoryBudget: number
  summaryMode: 'local' | 'model'
  historyDepth: number
  authorNote: string
  streaming: boolean
  haptics: boolean
  updatedAt: string
}
```

服务端运行时必须以 `contracts.mjs` 的 `assertKeys`/`boundedString`/`assertId` 等纯函数校验，不能把 `.d.ts` 当安全边界。`MobileStorePort` 的首期实现可以继续在 `store.mjs` 内提供 `read`/`write` 适配，迁移到按 chat 文件后保留同一端口给 `service.mjs`。

## 8. 测试清单

### 8.1 单元与契约

- [ ] `scripts/mobile-backend-test.mjs` 既有 15 项回归全部保持；新增 v2 迁移：v1 state + chats 数组 -> v2 文件布局 -> 重启可读；迁移失败保持 v1 不丢数据。
- [ ] `packages/standalone/mobile/entities.mjs`：V2/V3 字段映射、snake_case/camelCase、`character_book` 内嵌、重复 id、非法树、节点自环/孤儿、节点 `selectedChildId`、群聊成员同步。
- [ ] `packages/standalone/mobile/card.mjs`：JSON/PNG card 解析/导出 round-trip；未知 extensions 保留但有界；非法 base64、超限、路径、非 card PNG、重复 name 的 merge 策略。
- [ ] `packages/standalone/mobile/prompt.mjs`：世界书 `position`/`depth`/`order`/`group`/`probability`/`selectiveLogic`、记忆 topK/budget/pinned/character 过滤、预设 marker 顺序、prompt/output regex 顺序与长度上限。
- [ ] `packages/standalone/mobile/group.mjs`：轮询、手动、mention 三种策略；至少 1 成员、最多 32 成员；发言者记录到 assistant 节点；用户打断不产生孤儿节点。
- [ ] `packages/standalone/mobile/summary.mjs`：`runtime.complete` 的 `onChunk` 只接收白名单 chunk；空回复/上游错误保留旧摘要；取消不写半成品摘要；输出截断到契约上限。
- [ ] `packages/standalone/mobile/search-service.mjs`：跨集合搜索、排序稳定、分页 cursor、索引重建幂等、索引文件删除后自动重建、删除实体后搜索结果不残留。
- [ ] `packages/standalone/mobile/backup-service.mjs`：JSON v1/v2 导入、ZIP 安全成员、CRC/大小/压缩比、冲突策略、失败 staging 清理、导出不包含 devices/token/密钥。

### 8.2 HTTP/鉴权/安全

- [ ] `POST /api/mobile/pair`：5 分钟 TTL、单次使用、重放失败、按 remote 限流、只存 token hash、Cookie 属性、Origin/Sec-Fetch-Site 拒绝跨站。
- [ ] 设备 scope：普通设备只能访问 chat/library/ofm:read；`/key`、`/lan/key`、providers、plugins secret、native RPC、desktop update 全部 403；撤销设备后 Cookie、内部 session、经典 iframe 同时失效。
- [ ] `management.mjs` 的 `mobileSession()`/`revokeMobileSessions()`：会话上限、关闭时清理、不能通过请求参数伪造 deviceId。
- [ ] 统一 body 限制：无 Content-Type、错误 Content-Type、chunked 超限、声明 Content-Length 超限、JSON 非对象、数组/原型污染键。
- [ ] 路径/存储：`../`、绝对路径、Windows 保留名、尾随点、符号链接、大小写冲突、ADS、超长文件名、blob hash 不匹配。
- [ ] SSRF：`http://127.0.0.1`、`https://10.0.0.1`、`https://[::1]`、link-local、云元数据、DNS rebinding、重定向到私网、`file:`、带 userinfo 的 URL；搜索结果中的失败不阻断无搜索回答。
- [ ] 凭据脱敏：错误 details、日志、SSE error、备份、搜索结果、插件页 bridge 均不出现 token/API Key/clientSecret。
- [ ] 内容安全：Markdown XSS（`javascript:`、raw HTML、危险 URL）、SVG 头像、PDF/文本附件 MIME 伪装、超长正则回溯。

### 8.3 流式与恢复

- [ ] `send`：事件顺序 `start -> status/delta/usage -> done -> [DONE]`；首字节前错误返回非 200；首字节后错误只发 `error`/`done`，不泄露上游原文。
- [ ] `regenerate`：同一 parent 下新增 assistant 分支，不覆盖旧分支；`continue` 不重复 user 节点；`selectedChildId` 与 `activeLeafId` 一致。
- [ ] 取消/关闭连接：`runtime.complete` 收到 AbortSignal；assistant 节点保存 `cancelled` 和已生成部分；无重复节点/无悬空 `streaming` 状态。
- [ ] 超时/上游异常：`MOBILE_STREAM_TIMEOUT`/`MOBILE_UPSTREAM_ERROR`，旧内容仍可读取；重连后 `GET /chats/:id` 能对齐。
- [ ] 幂等：相同 `clientTurnId` 重试不重复发送；不同 `clientTurnId` 才产生新回合；并发同一 chat 的写操作由 store 队列串行化。
- [ ] Local Hub 集成：`/llm/chat` 仍能消费 OpenAI chunk；`/events` 的 `Last-Event-ID`/`after` 重放和 `LH_REPLAY_EXPIRED` 正常；手机端不把 `/llm/chat` 写入手机会话。

### 8.4 移动 UI/端到端

- [ ] 四栏：`chat/tavern/ofm/me` 均有可加载组件；`shell.tsx` 的 import 与文件树一致；键盘打开隐藏底栏、关闭恢复；safe-area；320/390/768 宽度。
- [ ] 对话：历史搜索、新建、重命名、删除、消息分支切换、编辑重发、重新生成、继续、取消、附件、模型选择、思考/联网开关、摘要刷新。
- [ ] 酒馆：角色 V2/V3 JSON/PNG 导入导出、人格、世界书条目/位置/顺序、记忆 CRUD/抽取、预设、正则、群聊创建/发言、JSON/ZIP 备份。
- [ ] OFM：仪表盘、模型默认/测试、用量筛选、连接手机配对/设备撤销、服务设置只读/授权操作；Local Studio 18 页可从控制台进入。
- [ ] 我的：数据/备份、隐私/安全、关于、退出；不出现重复的 API Key/设置入口。
- [ ] 插件页：列表来自 `summary.plugins.pages`，sandbox/CSP/bridge 正常；核心页不能被插件覆盖；手机不支持页明确降级而不是白屏。
- [ ] 回归：`scripts/standalone-frontend-test.mjs`、`scripts/standalone-react-ui-test.mjs`、`scripts/mobile-backend-test.mjs` 以及 Local Hub 现有测试不回归。

## 9. 分阶段实现顺序与最小切片

### 阶段 0：契约和权限底座（最小切片）

目标：不改 UI，先把“谁能访问什么、数据怎么升级、错误怎么返回”固定。

1. 新增 `packages/standalone/mobile/contracts.mjs` 与 `contracts.d.ts`：版本、limits、错误码、DTO 校验、requestId；保留现有 `MobileError` 形状兼容。
2. `store.mjs` 加 `MOBILE_SCHEMA_VERSION=2` 与 `migrateV1ToV2()`，先不切换所有 UI；加 `readChat/writeChat` 适配，保留 v1 API。
3. `gateway.mjs` 加 scope allowlist 和 Origin 检查；`management.mjs` 的 `mobileSession(deviceId, scopes)` 支持默认最小 scope；补充撤销/过期测试。
4. 新增 `GET /api/management/mobile/capabilities`；前端 `api.ts` 先读取能力，不改变现有页面行为。

验收：配对设备只能访问 chat/library/ofm:read；v1 数据无损迁移；既有 `scripts/mobile-backend-test.mjs` 通过；无 UI 破坏。

### 阶段 1：对话闭环（最小可交付）

1. `ChatRecordV2`/`MessageNodeV2` + 分支树校验 + `clientTurnId` 幂等；`POST /chats/stream` 增加 `turnId/seq`、取消持久化、帧大小限制。
2. `summary.mjs` 用 `runtime.complete(onChunk)` 做模型摘要，失败回退 `localTitle`；`POST /chats/:id/summarize` 保持旧响应字段并增加 `summaryRevision`。
3. 附件上传校验统一走 `contracts.mjs`；修复/补齐 `MeTab` 接线（确认文件归属后再改，不覆盖并行修改）。
4. 统一 `mobileApi` 的流事件解析；断线后调用 `GET /chats/:id` 对齐。

验收：发送/重生成/继续/取消/分支/摘要/附件在 390px 与 320px 可用；无重复 assistant 节点；旧 v1 会话可读。

### 阶段 2：酒馆与服务端数据完整性

1. `card.mjs` + 角色卡 JSON/PNG 导入/导出路由；服务端校验 V2/V3；`CharacterCardV2` 存储 `characterBook`。
2. `LorebookV2` 条目补丁路由；`prompt.mjs` 实现 `position`/`depth`/`order`/`group` 语义。
3. `memoryMode: local|model`；`extractMemories` 支持模型候选，保留用户手动编辑和冲突策略；`retrieval-port.mjs` 复用 Local Hub RAG。
4. `GroupConfig` + `group.mjs`：群聊创建/编辑、轮询/手动/mention、speaker 写入节点；提示词按成员/当前 speaker 组装。
5. `PresetV2`/`RegexScriptV2` 扩展字段；服务端正则执行上限；JSON/ZIP 备份升级。

验收：角色卡 V2/V3 导入导出、世界书条目行为、记忆抽取、群聊回合、备份 round-trip 均有服务端测试；不复制 AGPL 代码。

### 阶段 3：OFM 与“我的”原生化

1. 移动 OFM 继续使用 `summary/stats/models/refresh/test`；为 `ModelsView` 增加可见性/默认模型/渠道只读说明，不开放全局写操作。
2. `ConnectView` 改为 scope 感知：普通设备只看到配对、设备列表、撤销、掩码 API Key；管理员 scope 才显示真实密钥/轮换/服务设置。
3. “我的”只做数据备份、隐私安全、关于、退出；API Key 与移动业务设置保留单一入口，避免和 OFM/连接页重复。
4. `updates` 保持桌面专属；手机端显示“由宿主管理”或隐藏。

验收：手机端 OFM 不再依赖 iframe 即可完成概览/模型/用量/连接；桌面专属/管理员操作在 UI 与服务端都被 scope 拦截。

### 阶段 4：Local Hub 原生入口与插件页

1. 通过 `retrieval-port.mjs` 复用 `packages/local-hub/retrieval`；手机端增加统一搜索/记忆检索，不新建 RAG 存储。
2. 把 Local Hub 18 页按风险分组：`overview/models/chat/retrieval/monitor` 先做移动原生只读/轻操作；`media/voice/vision` 做移动采集入口；`router/review/guard/research/structured/agents/channels/benchmarks/settings` 保留经典 iframe，逐步替换。
3. 插件页：`ConsoleView` 只显示 `summary.plugins.pages`；按 `mobile` 支持级别展示，iframe 保持 sandbox/CSP；插件 RPC 走 scope allowlist。
4. 将 `/api/management/local-hub/llm/chat` 作为 Local Studio playground 保留，不写入手机 chats；手机聊天仍走阶段 1 的 mobile stream。

验收：Local Hub 状态/任务/检索可移动访问；长任务可取消/重试；插件页不绕过权限；桌面和手机仍共享 Local Hub owner。

### 阶段 5：迁移、发布与真实设备验收

1. 迁移/回滚演练：v1 -> v2、ZIP 导入失败、磁盘满、只读目录、进程中断。
2. 真实局域网设备：配对、撤销、设备过期、离线重连、SSE 断线、后台恢复；只在受信任 LAN 开启，显示明文 HTTP 风险提示。
3. 真实模型桥验收：`runtime.complete` 的 core/channel 路径、取消、超时、usage、reasoning；Local Hub `/llm/chat` 与 `/events` 分开验证。
4. 观察指标（不泄露内容）：请求数、错误码、流时长、取消率、存储配额、搜索延迟；日志只记固定 code/requestId。

验收：四栏功能矩阵无“假完成”；每个功能明确“已有源码/已接入口/已验证真实上游”；没有重复业务存储、没有前端直接持久化、没有绕过 owner 的网络请求。

## 10. 关键缺口清单（实现前必须确认）

1. **权限过大**：`packages/standalone/mobile/gateway.mjs` 当前代理全部 `/api/management/*`，配对设备可触达密钥、供应商、插件 secret、native RPC、桌面更新。必须先做 scope allowlist。
2. **`MeTab` 接线**：`shell.tsx` 引用 `./me/MeTab`，盘点时文件缺失；确认并行工作树是否已补，未补则四栏无法构建。
3. **存储 v2 未实现**：当前 `state.json` 仍为 `schemaVersion:1` 且 chats 内嵌，16 MiB 上限无法支撑完整会话/附件元数据；需迁移到按 chat 文件布局。
4. **角色卡服务端权威缺失**：V2/V3 解析/导出主要在 `frontend/mobile/tavern/character-card.ts`；服务端需 `card.mjs`，否则导入/API 客户端不可信。
5. **世界书语义未生效**：`entities.mjs` 已存字段，`prompt.mjs` 尚未实现 position/depth/group 的插入语义。
6. **摘要/记忆不是模型能力**：`service.mjs` 的 `summarize()`/`extractMemories()` 是本地启发式；需 `summary.mjs` 复用 `runtime.complete` 并保留回退。
7. **群聊是轮询占位**：`service.mjs` 用 assistant 数量取模，`prompt.mjs` 只用第一个角色；需 `GroupConfig`/`group.mjs` 和 speaker 级节点。
8. **搜索无统一索引**：当前只查 chat 标题/节点；需 `search-service.mjs`，复用 retrieval tokenizer/BM25，不复制算法。
9. **备份只有 JSON**：无安全 ZIP、无角色卡 PNG、无冲突策略；需 `backup-service.mjs` 与 staging。
10. **Local Hub 18 页大多 iframe**：`ConsoleView.tsx`/`classic.tsx` 只是过渡；需按风险分批原生化，并保持 Local Hub owner 不变。
11. **API Key 返回策略**：`GET /api/management/key` 与 `mobileApi.apiKey()` 当前可向手机返回真实 forward key；目标契约应默认掩码、admin/local-only reveal。
12. **本地模型/检索耦合**：手机 `mobile/web.mjs` 已复用 Local Hub 的搜索/fetch；RAG/记忆仍需显式 `retrieval-port`，避免在 mobile 内复制 chunk/BM25/embedding。

