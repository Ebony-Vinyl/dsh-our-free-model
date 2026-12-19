# OFM 项目状态记忆

## 2026-12-20 工作流任务规划、Agent CLI/MCP 与界面重做（本地，未提交）

在 2026-12-19 渠道/工作流/记忆/代码审查增量之上，本轮完成用户追加的“自由选择规划 AI、在 Agent 里调用 CLI/MCP 生成计划并进入任务依赖视图”，并按反馈收敛视觉：去掉左侧竖线与叠层栏，卡片改为黑色描边的大圆角，重做设置面板布局。

### 本轮落地

| 位置 | 内容 | 验证 |
| --- | --- | --- |
| `packages/local-hub/workflows/{ai,tasks,markdown,schema,store,index}.mjs` | 工作流 Markdown 文档、任务难度/状态/依赖 DAG、`settings.defaultModel` 继承；`/workflow-ai/tasks`、`/workflow-ai/recommend-model`（自由选择执行推荐的 AI 与保留预设）、`/workflows/markdown/convert`；API 与 CLI 共用方案解析、校验及一次修复 | 工作流 38/38（新增 3 项） |
| `packages/standalone/workbench.mjs`、`packages/local-hub/workflows/index.mjs` | `POST /workflow-ai/cli-plan`：Codex/Claude/Gemini CLI 在隔离只读临时 profile 中按所选模型生成方案，结束清理临时 profile，支持取消/超时与固定错误映射 | `workbench-test` 18/18（新增 CLI plan 覆盖）；`agent-planning.test.mjs` |
| `packages/local-hub/mcp/{workflows,mount,bridge,binding-client}.mjs`、`packages/local-hub/workflows/mcp-resources.mjs` | `ofm-workflows` MCP 工具：`plan` / `list` / `get` / `save` / `set_task_status`；接入现有认证 MCP mount 与 stdio bridge；`POST /workflow-ai/agent-mcp` 一键为 CLI 配置或停用 `ofm-workflows` MCP（保留已有 mouth/eyes 等作用域资源） | MCP mount + workflows 测试 2/2、工作流测试 |
| `packages/standalone/frontend/agents.tsx`、`cli-plan-dialog.tsx` | Agent 页每个 CLI 客户端提供「生成计划」与「MCP」入口；弹窗支持自由选择规划模型、MD 导入、依赖图预览、创建工作流并打开任务视图；MCP 模式支持一键配置、状态展示与指令复制 | `agent-plan-mcp-smoke.mjs` 11 项 |
| `packages/standalone/frontend/workflows/*` | Workflow Studio 布局重做：合并顶栏、侧栏可收起、检查器改为悬浮卡片且任务视图无选中时不占位；卡片统一大圆角 + 黑色描边，移除任务卡/计划节点左侧竖条；重做设置分区、任务卡、画布节点、文档区与依赖图；MCP 创建事件自动打开任务视图 | `workflow-planning-smoke` 10 项、`modal-centering-smoke` 6 项、`icon-ui-smoke` 10 项、`ui-smoke` |
| `packages/standalone/frontend/components/shell.tsx`、`system/shell.css`、`workbench.css` | 移除侧栏选中态左侧竖条与列表行悬停/运行竖条，保留滑行高亮；列表容器统一圆角黑描边 | `icon-ui-smoke` 10 项 |
| `packages/standalone/frontend/components/workbench-dialog.tsx`、`management-transport.ts` | 弹窗支持自定义宽度；透传 Local Hub `details.reason` 以显示精确本地化错误 | `typecheck`、浏览器 smoke |

### 已执行验证（截至本轮）

- `npm --prefix packages/standalone run typecheck`、`node scripts/build-standalone-ui.mjs` 与 `--check`（34 个本地资源）通过。
- `node scripts/standalone-frontend-test.mjs` 通过；`node scripts/workbench-test.mjs` 18/18。
- `workflows` 38/38、MCP mount + workflows 2/2、`integration-ports` 5/5、`standalone` 3/3 通过（Windows 下 `standalone.test.mjs` 首次可能因本机引擎探测耗时遇到 10s 请求超时，复跑通过）。
- 浏览器：`workflow-planning-smoke.mjs` 10 项、`agent-plan-mcp-smoke.mjs` 11 项（含弹窗居中、检查器关闭/重开、侧栏收起/展开、MCP 工具调用与视图自动打开）、`modal-centering-smoke.mjs` 6 项、`icon-ui-smoke.mjs` 10 项、`ui-smoke.mjs` 均通过。
- 未执行任何 commit、push、发布或远端操作；所有改动保持本地未提交。

## 2026-12-19 渠道扩展、工作流、记忆与代码审查（本地，未提交）

本轮在既有 OFM 模型聚合、智能路由、本地模型和资源库基础上，完成以下增量；未复制 Agent2API/Agent2Providers 的 AGPL-3.0-only 代码，Magpie 与 Orca CodeRabbit 仅参考协议/交互并按 OFM 架构重写。

### 已落地

| 位置 | 内容 | 验证 |
| --- | --- | --- |
| `src/providers/registry.json` | Provider 注册表 78 → **122** 个 provider，**864** 个模型 ID；保留 NVIDIA 目录 | `registry-test` 122/864 通过，`aggregate-test` 通过 |
| `config/production-candidate-profile.json`、`vendor/ofm-native/active.json` | 默认生产候选 bundle 22 → **62 包**：全部 **59 个渠道贡献扩展包**（含搜索/计算工具包）+ 3 个记忆/中间件包；digest `fe8bfd3d…86591` | `desktop-engine-resources-test` 隔离加载并校验 62 个锁定包通过 |
| `packages/local-hub/workflows/`、`packages/standalone/frontend/workflows/` | 16 类节点、图校验、并行/条件/switch/循环/审批/取消/超时/重试、SSE、历史、AI 生成、6 个模板；无限画布、端口连线、分组、对齐、撤销重做、自动保存与运行监控 | 工作流 29/29；真实独立服务端到端通过 |
| `packages/local-hub/memory/`、`memory-panel.tsx` | 记忆 CRUD、词法/可选向量的搜索、上下文注入、AI 蒸馏、导入导出、分页与分片持久化；资源库新增「记忆」页签；蒸馏必须选择 OFM 模型 | 记忆 14/14；API 与浏览器 AI 蒸馏通过 |
| `packages/local-hub/code-review/`、`packages/standalone/frontend/code-review/` | CodeRabbit CLI 本地审查、OFM 模型回退（自动模式可选首个统一模型）、GitLab MR 处理、finding 忽略/修复提示、命令暂停/恢复、历史与配额页 | 代码审查 30/30；浏览器页面与持久化 smoke 通过 |
| `packages/local-hub/shared/runtime-ports.mjs`、`registry.mjs` | 工作流/记忆/知识库统一复用 `runtime.complete` 与模型目录；嵌入失败时知识库降级为词法检索，不再因未配置 NVIDIA 阻断文档写入 | 端口 4/4；检索 19/19；端到端 LLM/Agent/知识库/记忆通过 |
| `packages/standalone/frontend/system/icons.tsx`、`icons.css`、`components/shell.tsx` | 全站图标由 Lucide 迁移至 MIT Phosphor Icons（移除 `lucide-react`）；统一 regular/duotone 层级、36 类语义悬停微动效、侧栏滑行选中高亮、Local Studio 页头图标与工作流/代码审查/设置/概览重点图标；保留减弱动效与应用内动效开关 | typecheck、frontend-test、icon-ui-smoke、ui-smoke、modal-centering-smoke 通过 |
| `docs/local-hub/workflows-memory-code-review.md` | 新模块契约、路由、验证边界说明 | 文档 |

### 关键修复

- 修复工作流记忆蒸馏、知识库回答把 `signal` 放进受校验输入体的问题，并确保取消信号从宿主端口正确传递。
- 修复知识库问答仍走 NVIDIA 专用端口的问题，改为统一 OFM 运行时；无 NVIDIA 嵌入配置时文档仍可写入与词法检索。
- 修复资源库「AI 蒸馏」没有模型选择导致生产环境必然失败的问题，并补上模型选择与无模型提示。
- 修复桌面资源打包漏带 `packages/standalone/embeddings-forward.mjs` 与 `src/providers/nvidia-capabilities.json` 的问题。
- 修复 Code Review「自动」模型在统一运行时下未解析默认模型的问题。
- 根治原生 `<dialog>` 被 Tailwind preflight 清零 `margin` 后集体飞到左上角的问题：在公共层恢复 `dialog:modal` 的 `position:fixed; inset:0; margin:auto`，并加静态回归断言；浏览器实测免责声明、资源编辑、记忆编辑/蒸馏、工作流运行/AI 六类弹窗均居中。
- 用 Phosphor Icons 与自研公共动效层替换全站 Lucide：单层 SVG 保持既有 `> svg` 布局契约，导航使用 duotone 叠层与几何滑行高亮，所有动效受 `prefers-reduced-motion` 与 `data-motion="off"` 双重门控。

### 已执行验证（截至本轮）

- `npm --prefix packages/standalone run typecheck`、`node scripts/build-standalone-ui.mjs` 与 `--check`（34 个本地资源）通过。
- `node scripts/standalone-frontend-test.mjs` 通过，并新增 Phosphor 引用、无 Lucide 残留、减弱动效/动效开关、侧栏滑行层的静态回归断言。
- `node scripts/registry-test.mjs`、`node scripts/aggregate-test.mjs`、`node scripts/factory-contract-test.mjs`（6/6）、`node scripts/desktop-engine-resources-test.mjs`（2/2，62 包锁定校验）通过。
- `workflows` 29/29、`memory` 14/14、`code-review` 30/30、`retrieval` 19/19、`runtime-ports` 4/4、合并的新模块套件 88/88 通过。
- `node scripts/standalone-channels-test.mjs` 24/24 通过。
- `.ofm-task-data/ofm-upgrade-2026-12-19/e2e-workflow-memory.mjs`：真实独立服务 + 本机 OpenAI 兼容上游，验证聚合路由、LLM 节点、Agent 计算器工具循环、知识库引用回答、工作流记忆蒸馏与直接记忆蒸馏全部通过。
- `.ofm-task-data/ofm-upgrade-2026-12-19/ui-smoke.mjs` 与 `ui-distill-smoke.mjs`：真实浏览器完成节点添加/拖拽/连线/运行、AI 面板、代码审查、GitLab 页、记忆新增/蒸馏与刷新持久化；无阻断性错误。
- `.ofm-task-data/ofm-upgrade-2026-12-19/modal-centering-smoke.mjs`：六类原生模态弹窗均验证距视口中心 ≤4px；`standalone-frontend-test` 增加 `dialog:modal` 公共几何回归断言。
- `.ofm-task-data/ofm-upgrade-2026-12-19/icon-ui-smoke.mjs`：真实浏览器确认概览 47 个图标全部为 Phosphor `0 0 256 256` 几何、19 个侧栏图标为 duotone、滑行高亮随悬停移动、离开后动效回落、Local Studio 页头图标随页面切换、工作流/代码审查图标层级与深色主题正常；随后复跑 `ui-smoke.mjs` 与 `modal-centering-smoke.mjs` 通过。

### 当前边界与下一步

- **未执行任何 commit、push、发布或远端提交**；工作区原有 NVIDIA、Local Hub、生成资源与 Trae 未提交改动均保留。
- 既有产品策略 `src/magpie-policy.js` 继续排除 WorkBuddy/CodeBuddy 与华为云/ModelArts/CodeArts/OfficeAce；未引入这些渠道。
- 非策略排除但尚无原生账号协议实现的渠道（如 DuMate、KukuAI、QuWork、ModelScope 账号计划等）未伪造为空渠道；需要单独按协议实现并真实账号验收。详见 `.ofm-task-data/ofm-upgrade-2026-12-19/CHANNEL_GAP.md`。
- Magpie 的资源库/记忆核心交互已适配到 OFM 现有资源库与 Memory 模块；Magpie 的自动提示词注入、完整外部记忆 MCP 服务、备份/同步、隐私脱敏与使用成本分析等更大范围能力未宣称全部等价，后续可按模块继续补齐。
- 真实 CodeRabbit CLI/GitLab 账号与真实上游账号验收仍为 `NOT_RUN`；fixture/本机上游通过不等同于这些外部服务已验证。
- `scripts/release-package-test.mjs` 依赖 Git 已跟踪文件；当前新增发布文件尚为未跟踪状态，因此在允许提交/暂存前该检查会因工作树与 Git 选择不一致而失败；未通过修改测试掩盖，也未改动 Git 索引。
- `node scripts/magpie-policy-test.mjs` 当前在 Magpie engine readiness 超时（环境依赖，非本轮策略代码改动）；没有反复重试或将其当作通过。

## 2026-12-12 NVIDIA 号池能力全量接入（本地，未提交）

在原有 embedding、retrieval、guard、structured 基础上，新增四个能力模块与一个安全审查页面，全部通过真实 HTTP 端到端验证。

| 位置 | 内容 | 验证 |
| --- | --- | --- |
| `packages/local-hub/router/` | 难度分类、三档路由、候选比较、历史 | 23 项测试 |
| `packages/local-hub/review/` | rubric 评分、逐条理由、三轮改进、真实升级标记 | 25 项测试 |
| `packages/local-hub/research/` | 计划、公网抓取、引用报告、SSRF 防护 | 20 项测试 |
| `packages/local-hub/vision/management.mjs` | describe/extract/compare，单图 4MiB、对比 2–4 张 | 8 项测试 |
| `packages/local-hub/guard/` | `/guard/pipeline` 快筛流水线、`/guard/audit` 审计 | 28 项测试 |
| `packages/local-hub/shared/web-search.mjs` | `cn.bing.com` 搜索端口，12 条上限，跳转解包 | 真实抓取通过 |
| `packages/local-hub/shared/nvidia-ports.mjs` | 十个宿主端口，统一 `reasoning_effort:max`、`max_tokens:8192` | 9 项测试 |
| `packages/local-hub/shared/tests/capability-wiring.test.mjs` | 经 Local Hub 管理 API 的六条端到端 | 6 项测试 |
| `packages/standalone/frontend/local-hub/pages/{router,review,guard,research,vision}.tsx` | 五个页面，双语，宽窄屏自适应 | 浏览器渲染通过 |
| `scripts/local-studio-capability-preview.mjs` | 真实浏览器截图与布局断言 | 通过 |

实测修正的关键事实：

- reasoning 模型在 `max_tokens:256` 时把预算全部用于隐藏推理，`content` 为空；统一改为 `reasoning_effort:"max"`、`max_tokens:8192`。
- 安全模型返回纯文本 `User Safety: safe`，不是 JSON；`normalizeSafetyResponse` 已支持该格式。
- 难度分类自报的 `band` 与 `score` 不一致，端口改为按分数重新推导档位。
- 号池出口代理 `172.17.0.1:18080` 失效，改用 `172.17.0.1:18082`。
- 路由成本单位改为 USD，`budget` 为单次请求上限；决策文案改为 `reasons[{code,values}]`，由前端本地化。

回归：`packages/local-hub` 351 项中 350 通过；唯一失败 `standalone.test.mjs` 的 60 秒超时在基线 worktree 同样复现，与本次改动无关。UI `typecheck` 与 `build` 通过（37 个本地资源）。

## 2026-12-12 NVIDIA 号池能力接入（本地，未提交）

范围：把服务器 NVIDIA 号池的可实测能力接入 OFM，并新增对外端口与 Local Hub 能力模块。语音线按用户要求暂停。

实测结论（服务器 202.189.51.40，出口 `172.17.0.1:18080`）：

- 号池 33 个模型条目中，13 个 chat、2 个 safety、2 个 embedding 可用；`/v1/audio/*` 全部 404，NVCF 音频函数 410，号池不含语音。
- embedding 实测：`nvidia/nemotron-3.5-embed-1b` 2048 维、`nvidia/nemotron-3.5-embed-8b` 4096 维，单条与批量 3 条均 200。
- `kumo-relational` 托管端点存在，envelope 六字段与 dtype 白名单已实测确认；关系预测要求 SDK 物化路径，手工请求可能被拒，故标记 `verified:false`。
- rerank、pplx-decider、paligemma 在当前号池 404 或格式未通过，未标记可用。

本轮落地：

| 位置 | 内容 | 验证 |
| --- | --- | --- |
| `src/forward.js`、`src/aggregate.js` | `/v1/embeddings`、`/embeddings` 路由与 `postAggregateJson` | 12 项测试通过 |
| `packages/standalone/embeddings-forward.mjs` | 模型类型与 verified 校验、provider id 剥离 | 端到端通过 |
| `src/providers/registry.json` | NVIDIA 42 条目录与 `kind` 标记 | 6 项测试通过 |
| `packages/local-hub/retrieval/` | BM25 + 向量 + RRF、引用、分片存储 | 18 项通过 |
| `packages/local-hub/guard/` | 安全分类、结构化路由决策、策略 | 21 项通过 |
| `packages/local-hub/structured/` | 表格预测 envelope 校验与转发 | 19 项通过 |
| `packages/local-hub/shared/nvidia-ports.mjs` | embed/chat/classify/decide 宿主端口 | 端到端通过 |
| `packages/local-hub/registry.mjs` | 注册 retrieval、guard、structured | 9 模块启动通过 |
| `packages/local-hub/store.mjs`、`contracts.mjs`、`api.mjs` | retrieval 区 16MiB 预算、错误 details 白名单 | 语法与行为验证通过 |
| `docs/local-hub/nvidia-capabilities.md` | 实测边界与请求契约 | — |
| `scripts/local-hub-capability-e2e.mjs` | 真实 HTTP 端到端 | 11 项通过 |

待办：

- `catalog/integrity.json` 与 `feed/manifest.json` 需用既有授权流程重签；本轮未读取密钥、未手改生成文件。
- `node scripts/catalog-test.mjs` 的 `source.revision` 失败是基线既有状态（`f20a8b0` vs `f58b937`），与本次改动无关。
- 一键配置目前仍只写 MCP 与 provider base URL；forward key 不写入 agent 配置，需用户自行注入。
- `scripts/ui-preview.mjs` 的 1226 行差异是会话前既有换行差异，本轮未改动。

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
| 当前用户任务 | 用户要求完成全部交付目标到计划终态。并发上限 **8**（用户硬要求） |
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
- **并发上限 8**（用户明确要求）。被停止/失败的任务若未落盘可原样重派；已落盘的半成品优先接续而非重写。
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
