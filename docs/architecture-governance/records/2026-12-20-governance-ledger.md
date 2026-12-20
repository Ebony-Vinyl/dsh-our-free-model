# 2026-12-20 分支工程治理台账

> 本台账随修复批次更新；未验证事项不得从台账删除或提前标为 VERIFIED。

## 范围与基线

- 工作仓：`dsh-our-free-model`
- 工作分支：`fix/restore-standalone-splash`
- 起始提交：`8ae1422f`（图片确认基线）
- 治理代码范围：周五前最后主线 `1943df91` 到当前 `HEAD` 的全部变更，以及分支本地 `4cfcb887`、`18c26eb4`、`8ae1422f` 的合并结果。
- 保护边界：不触碰未跟踪的 `.zcode/`，不触碰 `ofm-extensions` 的未提交工作，不提交、不推送、不发布。
- 说明：本台账只记录有代码、调用链或测试证据的发现。`FIXED` 表示修改已落地但尚未完成对应验证；`VERIFIED` 必须有可复用的验证结果。

## 修改前基线

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| workflows + memory 直接测试 | 55/55 通过 | `.verify/governance-20261220/baseline-workflows-memory.log` |
| code-review + guard 直接测试 | 63/63 通过 | `.verify/governance-20261220/baseline-code-review-guard.log` |
| research/retrieval/review/router/structured/vision | 140/140 通过 | `.verify/governance-20261220/baseline-neighbor-modules.log` |
| agent-sessions 套件 | 通过 | `.verify/governance-20261220/baseline-agent-sessions-workbench.log` |
| workbench-library | 通过 | `.verify/governance-20261220/baseline-agent-sessions-workbench.log` |
| workbench-management | 失败：provider 期望 76，实际 120 | `.verify/governance-20261220/baseline-agent-sessions-workbench.log` |
| standalone-frontend | 通过 | `.verify/governance-20261220/baseline-standalone-frontend.log` |
| root typecheck / standalone typecheck | 均通过 | `.verify/governance-20261220/baseline-root-typecheck.log`、`baseline-standalone-typecheck.log` |
| architecture-governance | 失败：未批准的 localStorage 键 | `.verify/governance-20261220/baseline-architecture-governance.log` |
| nvidia-catalog-test | 失败：活动 registry 已无 `nvidia_nim` | `.verify/governance-20261220/baseline-nvidia-catalog.log` |
| nvidia-ports 测试 | 失败，且模块已是孤立实现 | `.verify/governance-20261220/baseline-nvidia-ports.log` |

## 台账

| ID | 模块 | 问题、根因与影响 | 严重度 | 方案 / 负责人 | 状态 | 验证与结果 |
| --- | --- | --- | --- | --- | --- | --- |
| GOV-UI-01 | 治理门 / 独立端前端 | 新增 `ofm-workflow-plan-model`、`ofm-agent-graph-*`、`ofm-code-review-workspace` 未批准；变量间接传键未被 AST 门识别；当前 `architecture-governance` 必失败。 | P1 | 明确 UI 偏好边界，更新白名单、README/ADR，并扩大门禁识别；主控。 | VERIFIED | ADR-0005、README 与门禁更新；architecture-governance 20/20 通过，常量键/删除对照有效。 |
| TEST-REG-01 | 测试基础设施 | 新增 18 个 Local Hub 测试和 1 个 EAC 脚本测试未进入 `test-all`/CI；注册门只扫描 `src/plugin-platform/tests`。 | P1 | 注册已验证套件，扩展注册门到新增模块范围并加删除对照；主控。 | VERIFIED | 新增 21 个套件；注册门 26/26；代表套件与删除对照通过。 |
| NV-01 | provider / 测试 | 合并后遗留 `nvidia_nim` 活动测试与孤立 `nvidia-ports.mjs`；测试失败且不在分发包。 | P2 | 删除失效测试与孤立模块，保留历史能力清单证据；主控。 | VERIFIED | 三个失效文件已删除；生产引用检查仅剩通用 runtime-ports 测试夹具。 |
| TEST-PROVIDER-01 | workbench-management | 测试硬编码 76 个 provider，registry 权威已为 122（排除暂停/本机项后为 120）。 | P2 | 从 registry 与排除规则推导预期，不降低对具体项的断言；主控。 | VERIFIED | `workbench-management` 11 个集成组通过。 |
| WF-SANDBOX-01 | workflows sandbox | Worker+VM 注入宿主对象，`vars.constructor.constructor` 可逃逸取得 Node 权限；违背无进程/文件/网络承诺。 | P1 | 移除所有宿主对象/函数注入，只在 VM realm 内解析数据与序列化结果，补逃逸负向测试；主控。 | VERIFIED | sandbox 5/5 通过；三条原型链逃逸均失败，正常同步/异步 code 节点通过。 |
| AUTH-MGMT-01 | standalone management | `forwardKey` Bearer 可调用未列入特权清单的敏感写接口与密钥读取接口，可能外泄对话/读取 LAN Key；默认放行模型。 | P1 | 改为显式 Bearer 安全白名单，其余管理 API 默认要求特权会话；补三角色权限矩阵；主控。 | VERIFIED | `workbench-management` 与 `standalone-management` 25/25 通过；Bearer/非特权会话敏感路由 403。 |
| CR-GIT-01 | code-review / git | 所有 Git 调用未覆盖 `core.fsmonitor`，不可信仓库配置可触发命令；`status` 失败还被当成 clean。 | P1 | 统一加入 `-c core.fsmonitor=false`，错误显式化，补真实仓库回归；主控。 | FIXED | 所有 git 调用统一覆盖，`workspaces-local` 9/9 通过；状态失败返回 `GIT_STATUS_FAILED`。 |
| CR-UNTRACKED-01 | code-review | OFM 审查使用 `git diff`，未跟踪文件虽在 status 中可见却不会进入 diff，空 diff 被误报 `no_changes`。 | P1 | 有界收集未跟踪文件并生成只读 diff，不写 index；补真实 Git 测试；主控。 | INVESTIGATING | 仅未跟踪文件/无 HEAD/忽略文件测试通过。 |
| CR-GITLAB-FIX-01 | code-review / GitLab | GitLab MR 的 `review.id` 未持久化，修复提示路由必然 404。 | P1 | 提供基于 MR 重读的无持久化修复提示路径并接前端；主控。 | INVESTIGATING | GitLab fake 流程返回提示，不再查本地 store。 |
| CR-STORE-01 | code-review store | workspace/review 缓存先改后写，写失败留下幽灵状态；与 workspace store 同时存在重复事务模式。 | P2 | 统一 copy-on-write + 成功提交；补写失败回滚测试；主控。 | INVESTIGATING | 注入 write 失败后读取仍为旧值。 |
| MEM-SHARD-01 | memory store | 每次 persist/context 都生成新分片且不回收旧代际；删除后旧明文仍在，磁盘无界增长。 | P1 | 基于 retrieval 的 sweep 模式增加受控清理，保留 v1 兼容；主控。 | INVESTIGATING | 连续保存/召回/删除后仅保留 reachable 分片。 |
| MEM-EXPORT-01 | memory / 前端 | 导出固定最多 20 页且不检查 `nextOffset`，长记忆静默截断仍报成功。 | P1 | 循环到 `nextOffset` 消失并校验进展/总数，补超 20 页测试；主控。 | INVESTIGATING | 长文本导出数量与 ID 完整。 |
| MEM-PAGE-01 | memory UI | 只取前 200 条且搜索仅过滤客户端子集，旧记忆不可见并产生假阴性。 | P2 | 将筛选与分页交给后端，加加载更多/竞态保护；主控。 | INVESTIGATING | >200 条与长文本分页契约验证。 |
| MEM-SCOPE-01 | memory validation | project scope 不要求 project；改为 global 后保留旧 project；前端无法显式清空。 | P2 | 建立 scope/project 不变量并兼容历史异常记录；主控。 | INVESTIGATING | 创建、转换、清空和统计测试通过。 |
| MCP-PORT-01 | mcp mount | binding 地址绑定启动端口，换端口后恢复/启停/撤销均失败且无法自助修复。 | P2 | 将 address 作为已校验派生字段迁移，保持 capability 与路径边界；主控。 | INVESTIGATING | 换 origin 后恢复与撤销测试通过。 |
| MCP-ATOMIC-01 | mcp mount | 变更 binding 失败时先关闭旧实例，文件回滚但旧服务仍 404。 | P2 | 先构造/验证新实例再替换，失败不破坏旧实例；主控。 | INVESTIGATING | 故障注入后旧 endpoint 仍可调用。 |
| MCP-DISABLE-01 | workflows MCP | 停用先删客户端配置再删服务，removeService 失败时状态分叉且无补偿。 | P2 | 保存原资源快照并补偿回滚；主控。 | INVESTIGATING | removeService 故障后原配置仍在。 |
| MEM-EMBED-01 | memory | 生产入口未注入 embedding，能力声明与实际不符；若接线会在全局锁内做网络请求。 | P3 | 明确未实现边界或安全接线方案；主控。 | DISCOVERED | 能力快照、文档和真实入口一致。 |
| MEM-DISTILL-01 | memory distill | 输入契约允许 64K，实际静默截到 48K，且无截断提示。 | P3 | 统一上限或返回截断元数据；主控。 | INVESTIGATING | 边界输入行为与提示一致。 |
| AGENT-CACHE-01 | agent-sessions | 每轮快照把复用缓存的 `at` 推到当前时刻，6 秒轮询永远命中旧缓存，图谱不更新。 | P1 | 仅实际扫描项更新缓存时间；补轮询修改会话测试；主控。 | INVESTIGATING | 连续轮询可见新节点。 |
| AGENT-TIME-01 | agent-sessions | 文件解析缓存只按 mtime/size，冻结依赖 `now` 的 running/waiting 状态，永不超时。 | P1 | 缓存时间无关事实或在读取时按当前时钟重算；主控。 | INVESTIGATING | 不改文件仅推进时钟，状态变为 interrupted。 |
| AGENT-LIFECYCLE-01 | workbench CLI plan | plan 子进程/临时含密钥 profile 不受 dispose 管理，取消/超时/关闭可留进程与凭据；读输出无大小上限。 | P2 | 跟踪并等待所有 plan 子进程，安全清理暂存，限制输出；主控。 | INVESTIGATING | 关闭后无子进程/目录残留。 |
| AGENT-ZCODE-PATH-01 | agent-sessions ZCode | metadata 的 outputFile/taskOutputFile 未限制在允许根目录，可读取任意可读文本并进入预览。 | P2 | realpath + 根目录约束 + 普通文件/大小限制；主控。 | INVESTIGATING | 目录外与符号链接均被忽略。 |
| AGENT-ZCODE-TURN-01 | agent-sessions ZCode | 多轮查询无排序，状态取任意已完成行而非最新轮，token 只汇总 LIMIT 子集。 | P2 | 明确排序 + 全量 SUM 聚合；主控。 | INVESTIGATING | 多轮/乱序/超限测试通过。 |
| AGENT-STALE-01 | agent-sessions VS Code/Trae | 持久化 `running:true` 不看活跃窗口，崩溃后永久显示运行中。 | P2 | running 需 recent 或进程存活，否则 interrupted；主控。 | INVESTIGATING | 陈旧标志测试通过。 |
| AGENT-IDLE-01 | agent-sessions | 已安装未启动占位节点用 `now` 排序，抢占真实会话项目首屏。 | P2 | 占位节点用 lastLaunchedAt 且排在真实会话之后；主控。 | INVESTIGATING | 空闲占位与真实会话排序测试通过。 |
| AGENT-TOKEN-01 | agent-sessions | `addTokens` 忽略仅含 total 的用量，Cursor/VS Code token 丢失。 | P2 | 将 reported 纳入非空判断，允许只累加总量；主控。 | INVESTIGATING | total-only 单测与适配器断言通过。 |
| AGENT-LAUNCH-01 | workbench / workflows | `launching` 未暴露给调用方，MCP 配置可在客户端启动中修改。 | P2 | 暴露并统一检查 running/launching；主控。 | INVESTIGATING | 启动中配置请求被拒绝。 |
| AGENT-WALK-01 | agent-sessions | 目录枚举时先截到 960 条再按 mtime 排序，可能丢最新文件并同步阻塞主线程。 | P2 | 目录内有界选最新并加预算/异步扫描；主控。 | INVESTIGATING | 超限目录仍选中最新文件。 |
| SEC-HEADROOM-REDIRECT-01 | token-saver | Headroom 请求默认跟随跨源 307/308，完整对话可能被重放至新目标。 | P1 | `redirect:'error'`、协议校验、响应上限；主控。 | VERIFIED | `headroom-test` 通过；307 目标零请求，probe 同样拒绝重定向。 |
| SEC-HEADROOM-VALIDATE-01 | token-saver | OpenAI Chat 回写只检查 messages 是数组，可被删空/重排/注入；违背 fail-open。 | P1 | 先验证数量、角色与关键结构，全部通过再一次性替换；主控。 | VERIFIED | `headroom-test` 通过；空数组、重排、额外字段、清空内容与工具消息均保持原请求。 |
| SEC-WORKBENCH-RM-01 | workbench | Node 24 Windows 中文路径下递归 `fs.rmSync` 可崩溃，修复遗漏该调用点。 | P1 | 改用 `src/safe-remove.mjs` 的 removeSync 并加静态门；主控。 | VERIFIED | `workbench-test` 18/18 通过；plan 输出读取亦增加路径/类型/大小约束。 |
| SEC-RETRY-AFTER-01 | channel-pack | 任意长数字 Retry-After 可溢出为 Infinity，与主仓安全整数语义不一致。 | P2 | 安全整数校验并补边界测试；主控。 | INVESTIGATING | 极大数/边界值测试通过。 |
| SEC-PROXY-ECHO-01 | management / egress | 无效代理 URL 错误可能回显凭据并写入日志。 | P3 | 固定错误原因，不回显原始 URL 凭据；主控。 | INVESTIGATING | 含凭据错误输出已脱敏。 |
| CR-TIMER-01 | code-review UI | 自动恢复定时器只在 Usage 页初始化，刷新/离开后不再 tick。 | P2 | 挂载时读取状态并恢复 tick；主控。 | INVESTIGATING | 重新挂载后到点恢复一次。 |
| CR-RACE-01 | code-review UI | 切换工作区/MR 后旧请求与 job 完成可覆盖当前状态。 | P2 | generation/AbortController 校验目标；主控。 | INVESTIGATING | 乱序响应不串页。 |
| CR-DIFF-LIMIT-01 | code-review git/exec | 16 MiB `maxBuffer` 先杀进程，已设计的 diff 截断无法生效。 | P2 | 流式有界读取并提前终止，或显式处理 maxBuffer 为截断；主控。 | INVESTIGATING | 大 diff 返回 truncated 而不是失败。 |
| CR-REPLY-01 | code-review UI | GitLab 回复失败仍关闭编辑并清空草稿。 | P2 | 失败时保留正文/编辑态；主控。 | INVESTIGATING | 失败场景草稿仍在。 |
| CR-PRIVACY-01 | code-review | 隐私清洗只覆盖 Windows 反斜杠路径，POSIX/正斜杠绝对路径可进入持久化结果。 | P2 | 按 workspace 根与跨平台路径模式脱敏；主控。 | VERIFIED | `safeText` 结构化扫描支持跨平台/空格/UNC/`file:` 前缀与定界符保真；`reviews` 15/15、6 个 code-review 套件 50/50；未参与修改的独立复审 PASS。 |
| CR-HOST-01 | code-review GitLab | `localhost.`/`127.1` 等主机形式绕过 loopback 拦截。 | P2 | 统一主机归一化后判定 loopback/private；主控。 | INVESTIGATING | 尾点/缩写地址均被拒绝。 |
| CR-FINDINGS-01 | code-review | 达到 120 条 finding 后提前停止读取，完成事件未读到而误报 incomplete。 | P2 | 达到上限只停止追加，不停止扫描终态并记录 omitted；主控。 | INVESTIGATING | 121 finding + complete 判已完成。 |
| CR-MINOR-01 | code-review | Windows `.cmd/.bat` shim 不可发现、错误文案/ reason 覆盖不全。 | P3 | 在无 shell 注入前提下补 shim 发现与本地化映射；主控。 | DISCOVERED | Windows 安装路径与英文错误测试。 |
| CR-MINOR-02 | code-review UI | 全局 timer 取消可能使用当前 MR 而非 timer 所属 MR；复制失败仍关闭弹窗。 | P3 | timer 携带完整目标；复制失败保持弹窗；主控。 | DISCOVERED | timer/复制失败测试。 |
| CR-MINOR-03 | code-review | 工作区列表最多 128 个并发 Git 进程；损坏历史行未过滤。 | P3 | 限流/缓存状态；加载时过滤坏行；主控。 | DISCOVERED | 并发上限与坏行恢复测试。 |
| WF-STORE-01 | workflows store | workflow/run 在持久化前改内存，写失败后 API 报错但内存保留幽灵状态；run 写未统一串行。 | P2 | draft 持久化成功后再提交内存，run 操作统一串行；主控。 | VERIFIED | `store.test` 通过；写失败后名称/revision 与列表保持旧值。 |
| WF-START-01 | workflows engine | `startRun` 先加入 active，`createRun` 失败时不清理，遗留 queued 幽灵 run。 | P3 | createRun 成功后再登记或清理解锁；主控。 | VERIFIED | `engine.test` 通过；初始持久化失败后 `active()===0` 且无 run 记录。 |
| WF-DTO-PRIVATE-01 | workflows / api | 私有工作流长文档、路径、URL 或 `headers` 输入被公共 DTO 门拒绝；响应 500 发生在保存或启动 run 之后，可导致重试重复副作用。 | P1 | 提取共享 `privateJson`，工作流路由显式私有响应，保持事务提交与响应预算一致；主控。 | VERIFIED | 新 API 集成测试：17K 代码、Windows 路径、localhost URL、headers 输入均 200 且只创建 1 个 run。 |
| WF-RETRIEVAL-01 | retrieval / workflows | retrieval 未注册 `ctx.shared.retrieval`，真实知识节点与 RAG 模板必然 `KNOWLEDGE_UNAVAILABLE`。 | P1 | 注册 `search`/`answer` host 并在 close 清理；主控。 | VERIFIED | `retrieval module` 11/11 通过，真实 shared host 查询文档并关闭清理。 |
| WF-OUTPUT-01 | workflows schema | `output.value` 仅允许字符串，UI/AI/两个内置模板使用的对象输出无法运行。 | P1 | 接受规范化 JSON 对象/数组/标量并限制 UTF-8 字节；主控。 | VERIFIED | schema 13/13；6 个内置模板带默认模型全部通过 forRun 校验。 |
| WF-TEMPLATE-DATA-01 | workflows templates / approval | 多 Agent 模板从 condition/approval 读取已丢失的文本；审批不透传数据，最终 implementation 为空。 | P1 | Fixer 引用 `node.review.text`；审批透传上游对象并由控制字段覆盖；主控。 | VERIFIED | 真实模板执行至审批，批准后输出完整 implementation。 |
| WF-HISTORY-01 | workflows store | run 历史按索引 0 删除终态，错误淘汰最新 run 而非最旧。 | P2 | 从尾部淘汰最旧终态；测试改用真实 queued→succeeded 生命周期校验首尾 ID；主控。 | VERIFIED | `store.test` 13/13 通过，保留 run-104..run-5。 |
| WF-TRACE-01 | workflows agent | `toolTrace.input` 持久化完整工具参数，绕过 hint 脱敏并写入 run。 | P1 | trace 仅保留 step/name/hint/callId/isError；主控。 | VERIFIED | activity 测试检查完整 run/node/events，无 authorization/SECRET_TOKEN。 |
| WF-LOOP-VALID-01 | workflows schema / executor | loop 内步骤未做语义校验、until 未编译、itemVar 未绑定到模板变量。 | P2 | 递归复用节点配置校验、编译 until、动态绑定 itemVar；主控。 | VERIFIED | schema 与 engine 测试通过，`section` 模板变量正确输出。 |
| WF-FRACTION-01 | workflows settings | maxConcurrency/timeoutMs 小数被保留，1.5 实际允许 2 并发。 | P2 | 设置值按整数边界规范化；主控。 | VERIFIED | schema 测试：1.5→1、1500.9→1500。 |
| WF-SWITCH-ID-01 | workflows schema | switch case id 校验允许 48 字符，而端口只支持 32 字符。 | P2 | 统一 32 字符 case id 规则；主控。 | VERIFIED | 33 字符 case id 校验失败。 |
| WF-OUTPUTKEY-01 | workflows schema | outputKey 可重复或与其他节点 id 冲突，导致输出覆盖。 | P2 | 建图时统一校验节点 id 与显式 outputKey 命名空间；主控。 | VERIFIED | 重复 outputKey 与跨节点冲突均被拒绝。 |
| WF-CANCEL-PUBLISH-01 | workflows engine | run.cancelled 未发布 workflow 更新事件，列表页收不到取消终态。 | P3 | 将 run.cancelled 加入发布白名单；主控。 | FIXED | 代码路径已更新，随引擎套件回归。 |
| RUNTIME-PARTIAL-01 | runtime-ports | 上游已有部分文本后报错/中止时被误报成功；取消可能返回残缺内容。 | P1 | error/failure 均判失败，ABORTED 映射取消；主控。 | VERIFIED | `runtime-ports.test` 4/4；text+error、text+ABORTED 均拒绝。 |

## 专项补充发现

以下条目由周五主线各专项调查提交，均已给出源码/调用链证据；尚未修改的保持 DISCOVERED/INVESTIGATING，不因后续汇报而删除。

| ID | 模块 | 问题与影响 | 严重度 | 方案 / 负责人 | 状态 |
| --- | --- | --- | --- | --- | --- |
| TEST-REG-02 | 测试基础设施 | 旧 Local Hub 模块（guard/research/retrieval/review/router/vision）仍有约 37 个测试文件未进统一入口；上述新模块接入后仍有历史盲区。 | P2 | 按模块评估超时与夹具后补齐注册/显式豁免，并扩大门禁；主控。 | DISCOVERED |
| WF-ACTIVE-01 | workflows engine | 全局活动 run 无上限，可同时启动任意数量 run（每个再并发多个模型/Worker）。 | P2 | 增加全局 run 配额/有界拒绝或排队，并测试并发上限；主控。 | DISCOVERED |
| WF-RUN-BUDGET-01 | workflows store | run 输出预算按字符硬编码、未按 UTF-8 字节；历史可能撑破 8 MiB；持久化失败仍被吞掉。 | P2 | 用共享字节预算裁剪/淘汰并暴露持久化失败；主控。 | INVESTIGATING |
| WF-CONTRACT-01 | workflows contract | `approval.noteRequired` 未执行；trigger required 未校验；loop 步骤模型判定已补但其他配置契约仍与 UI 双维护。 | P2 | 建立单一配置/执行契约并用正反向量测试；主控。 | INVESTIGATING |
| WF-JSON-MODE-01 | workflows / runtime | `llm.json`/`json:true` 在 runtime-ports 与 core completion 被丢弃，强制 JSON 输出无效。 | P2 | 明确映射到支持协议的 response_format，或不支持时显式拒绝；主控。 | DISCOVERED |
| WF-MCP-SAVE-01 | mcp workflows | `ofm-workflows/save` 更新时仍强制 name，只改 graph 的 Agent 更新会被拒绝。 | P2 | 按 create/update 分支校验必填字段并补 MCP 回归；主控。 | DISCOVERED |
| WF-MCP-ERROR-01 | mcp workflows | 规划错误 details.reason 被折叠为 WORKFLOW_UNAVAILABLE，诊断信息丢失。 | P3 | 将安全 reason 投影到公开错误并测试；主控。 | DISCOVERED |
| LIB-SCOPED-01 | workflows MCP / Library | Library UI 为 scoped MCP 资源显示可编辑/删除，但 API 对带 clientId 资源固定返回 409。 | P2 | 在 UI/API 表达 scoped 资源只读边界或提供绑定级操作；主控。 | DISCOVERED |
| LHN-STRUCTURED-LIMIT-01 | structured | `/structured/validate`/`predict` 使用默认 64KiB，合法大 envelope 被入口拒绝而非按 schema 上限处理。 | P2 | 为路由声明有界 maxBodyBytes 并在 schema 层限制总大小；主控。 | DISCOVERED |
| LHN-GUARD-AUDIT-01 | guard | 500 条审计记录 × 64 长类别可能超过公共 DTO 256KiB，审计接口自锁 500。 | P3 | 审计类别/记录预算化并分页；主控。 | DISCOVERED |
| LHN-NVIDIA-DOCS-01 | docs / capability | 文档仍宣称 NVIDIA 默认接线，实际默认工厂无端口且路由暂停，测试使用 EAC fixture。 | P3 | 随 NVIDIA 孤儿清理同步修正文档与能力证据表述；主控。 | INVESTIGATING |
| LHN-DUP-LIFECYCLE-01 | local-hub | `shared/product.mjs` 与 `standalone/service.mjs` 各有一份近似异步生命周期，存在修复漂移风险。 | P3 | 先梳理差异，无法等价时登记协议边界，不直接合并；主控。 | DISCOVERED |
| FE-WF-DIRTY-01 | workflows UI | 自动保存未等待/未校验结果，切换页面或工作流会静默丢弃未保存修改。 | P1 | 切换/卸载前 flush 并拒绝失败切换，增加请求代际保护；主控（避免与其他 UI 优化冲突）。 | DISCOVERED |
| FE-NAV-01 | standalone navigation | 旧本地模型中心/多模态入口从侧栏消失但页面与已登记 UI 测试仍依赖，同名插件保留路由保护不完整。 | P1 | 需与当前 UI 优化工作协调后决定保留或迁移；主控暂不触碰 UI 导航。 | DISCOVERED |
| FE-STUDIO-WF-01 | embedded Studio | 内嵌 Studio 的 workflow 导航目标不被宿主处理，点击后静默无跳转。 | P2 | 增加明确宿主消息契约或在不可用宿主禁用入口；主控待协调。 | DISCOVERED |
| FE-AGENT-POLL-01 | agent UI | 顶栏在全部页面每 12 秒触发完整扫描，Agents 页又重复挂载 summary/graph 轮询。 | P2 | 顶栏按可见性/低成本缓存，页面复用结果；主控待协调。 | DISCOVERED |
| FE-LAN-KEY-01 | connection UI | LAN 关闭再开启后可能沿用 `lanKeyShown=true` 自动显示密钥，绕过重新查看。 | P2 | 在 running/enabled 变 false 时清空 key 与 shown 状态；主控待协调。 | DISCOVERED |
| FE-I18N-01 | standalone i18n | workflowError 固定中文、local-models 缺失 `local.saved` 键。 | P3 | 补英文字典与错误映射；主控待协调。 | DISCOVERED |
| CH-TRAE-ROTATE-01 | TRAE adapter | HTTP 429 换号与流内 4008/4011 换号是两套不衔接状态机；混合故障无法继续换号或读错响应；末次失败账号不记限流。 | P1 | 统一为每账号一次循环，先记录限流再换号；补双向混合故障测试；主控。 | DISCOVERED |
| CH-PRODUCT-CAPS-01 | native product models | 目录把不同账号 context/maxOutput/vision/effort 独立取极值，且无能力候选时仍回退并把图片/高 effort 发给低能力账号。 | P2 | 目录选择完整兼容能力集合或在无匹配时拒绝；hooks 后重算 criteria；主控。 | DISCOVERED |
| CH-TRAE-CATALOG-01 | TRAE catalog | 目录刷新固定前 8 账号、串行 30s/账号且部分失败整表替换，缺 uid 账号退回旧端点。 | P2 | 全账号有界并发/总截止，保留已知快照并明确缺 uid 回退或拒绝；主控。 | DISCOVERED |
| CH-TRAE-MARK-01 | TRAE adapter | 最后一次 HTTP 失败账号永不写入 modelRateLimits，下次立即重选。 | P3 | 响应失败当轮立即记录；主控。 | DISCOVERED |
| CH-SUB-META-01 | subscription adapter | `effortDefault` 用未过滤原始 efforts 校验，归一化后可能不在可选列表。 | P3 | 用归一化 efforts 校验并检查 reasoning 显式禁用；主控。 | DISCOVERED |
| CH-COMBO-01 | combos | 嵌套组合的 missingModels 用原始成员 id 对比叶子模型，成功解析的嵌套组合仍被误报缺失。 | P3 | 按解析树记录未解析原始成员；主控。 | DISCOVERED |

## 调查状态

- 截至本记录：构建/合并、记忆/MCP、Agent 会话、安全可靠性、Code Review、工作流、Local Hub 邻接、独立端行为、渠道/TRAE，以及周五主线“更新/安装/核心运行”专项均已返回证据。
- 下列“最终状态汇总”覆盖所有状态变化与第二轮/第三轮独立复审新增问题；原表保留调查历史，未完成项不得因汇总而删除。

## 最终治理状态汇总（2026-12-20）

> 验证证据根目录为 `.verify/governance-20261220/`；前端交互项目若未执行真实浏览器 E2E，标为 `FIXED` 并披露边界，不冒充 `VERIFIED`。

| ID | 模块 | 最终状态 | 结论与验证证据 |
| --- | --- | --- | --- |
| GOV-UI-01 | 治理门 | VERIFIED | ADR-0005、白名单与 AST 门更新；最终 `architecture-governance` 20/20 通过，前端 146 文件检查通过。 |
| TEST-REG-01 / TEST-REG-02 | 测试注册 | VERIFIED | 旧 Local Hub 测试补齐；当前 `54/54` 注册、0 豁免，新增测试已进入 `test-all`。 |
| NV-01 / TEST-PROVIDER-01 | 清理与测试 | VERIFIED | NVIDIA 孤儿文件已删；provider 预期由 registry 推导；`workbench-management` 11/11 集成组通过。 |
| WF-SANDBOX-01 | workflows sandbox | VERIFIED | 干净 VM realm、无宿主对象注入；逃逸负向、超时、超大日志/结果测试通过，工作流套件 61+ 通过。 |
| AUTH-MGMT-01 / AUTH-COMPAT-01 | standalone 管理权限 | VERIFIED | 默认拒绝未知管理路由；兼容只保留摘要/统计/模型可见性/渠道只读/EAC 日常接口；敏感设置字段、LAN/Key、Token Saver、渠道凭据导出/写操作、gateway 切换要求特权会话；`standalone-management` 27/27、`standalone-channels` 24/24、`workbench-management` 11/11。 |
| CR-GIT-01 / CR-UNTRACKED-01 | code-review Git | VERIFIED | `core.fsmonitor=false` 全调用覆盖；未跟踪文件有界只读 diff、空文件/无换行/忽略文件、ls-files 失败显式化；Code Review 60/60 通过。 |
| CR-GITLAB-FIX-01 | code-review GitLab | VERIFIED | 新增 `/code-review/gitlab/fix-prompt` 重读 MR 路径并接前端；GitLab 测试 13/13 通过。 |
| CR-STORE-01 | code-review store | VERIFIED | workspace/review copy-on-write 成功后提交；写失败回滚测试通过。 |
| CR-DIFF-LIMIT-01 / CR-PRIVACY-01 / CR-HOST-01 / CR-FINDINGS-01 / CR-EDGE-01 | code-review 后端 | VERIFIED | 17 MiB 流式截断、跨平台/空格/前缀/UNC 路径脱敏与定界符保真、loopback 别名、121 findings 截断披露、无换行/空 diff、ls-files 失败均通过真实测试；`reviews` 15/15、code-review 6 套件 60/60，独立复审 PASS。 |
| CR-TIMER-01 / CR-RACE-01 / CR-REPLY-01 / CR-STARTLOCK-01 / CR-FIX-TARGET-01 / CR-STATUS-UI-01 / CR-MINOR-02 | code-review UI | FIXED | 定时恢复、代际/目标隔离、启动锁与跨工作区任务跟踪、回复草稿、分 pane fix-prompt、statusError、timer 目标与复制失败均经纯函数/接线测试和 typecheck；未执行真实浏览器 E2E。 |
| CR-MINOR-01 / CR-MINOR-03 | code-review 剩余项 | VERIFIED | Windows `.cmd/.bat` 仅发现不执行（`CLI_SHIM_UNSUPPORTED`），保持 `shell:false`；工作区列表并发上限 4（≤8 Git 进程）、坏行/非法 UTF-8/重复 id/64 上限过滤、取消与超时透传；`node --test` 60/60、6 套件 60/60；独立复审 PASS。 |
| MEM-SHARD-01 / MEM-EXPORT-01 / MEM-PAGE-01 / MEM-SCOPE-01 / MEM-DISTILL-01 | memory | VERIFIED | 分片清理/失败重试、导出 revision/去重/超 20 页、后端筛选分页、project/global 不变量、64K/48K 截断元数据；memory 21/21 通过。 |
| MEM-EXPORT-REV-01 / MEM-CLEANUP-RETRY-01 / MEM-IMPORT-SCOPE-01 | memory 复审 | VERIFIED | 跨页 revision 变化拒绝、清理失败 snapshot 标记与下轮重试、用户导入缺 project 拒绝且旧存储兼容；memory 21/21。 |
| MEM-EMBED-01 | memory | VERIFIED | 生产 registry 无 embedding 注入，默认 lexical-only、`vectorEnabled:false`、仅 `memory.recall`/`memory.distill`；修正文档并锁定 default/injected 测试；memory 21/21、retrieval 28/28、workflow 25/25；独立复审 PASS。 |
| MCP-PORT-01 / MCP-ATOMIC-01 / MCP-DISABLE-01 / MCP-INSTANTIATE-01 | MCP | VERIFIED | 端口迁移、实例先建后换、workflows 停用真实回执补偿、已持久化无 live record 时实例化并真实 endpoint 验证；MCP 7/7、workflows MCP 通过。 |
| AGENT-CACHE-01 / AGENT-TIME-01 / AGENT-STALE-01 / AGENT-IDLE-01 / AGENT-TOKEN-01 / AGENT-LAUNCH-01 | agent-sessions | VERIFIED | 轮询改由真实 TTL、状态缓存按活跃边界、VSCode/Trae stale 不用 source 级 live、总 token 累加、idle 占位排序、launching 暴露；`agent-sessions` 13 checks 通过。 |
| AGENT-ZCODE-PATH-01 / AGENT-ZCODE-TURN-01 | ZCode | VERIFIED | realpath 根目录约束；最新 turn 排序 + 全表 SUM，207 行/乱序测试通过。 |
| AGENT-LIFECYCLE-01 / AGENT-POSIX-PLAN-01 / AGENT-LAUNCH-RACE-01 | workbench 生命周期 | VERIFIED | 计划子进程/临时 profile 跟踪、Windows 进程树与 POSIX 进程组、dispose/launch 竞态和安全清理；`workbench` 24 checks 通过。 |
| AGENT-WALK-01 / AGENT-WALK-02 / AGENT-CACHE-BOUNDARY-01 | agent-sessions 性能 | VERIFIED | walkFiles 完整遍历 + top-N、真实边界缓存；4100 文件边界测试与轮询缓存测试通过；超大目录同步阻塞作为残余性能风险披露。 |
| SEC-HEADROOM-REDIRECT-01 / VALIDATE-01 / ATOMIC-01 / MEDIA-01 / CRED-01 | token-saver | VERIFIED | 重定向拒绝、响应上限、Chat/Anthropic/Responses 原子回写、Responses 图片/附件整段跳过、凭据 URL 拒绝与错误脱敏；`headroom-test` 35/35、`aggregate-wiring` 通过；生成物已重建并一致。 |
| SEC-WORKBENCH-RM-01 / SEC-PROXY-ECHO-01 / SEC-RETRY-AFTER-01 | 安全收尾 | VERIFIED | 安全递归删除、代理 URL 固定错误、Retry-After 安全整数；`standalone-management` 27/27、`lane-exit-test` 24、`headroom-test` 通过。 |
| SEC-BROWSER-01 | production-browser | VERIFIED | 浏览器 profile 安全清理/失败 fail-closed、退出竞态、CDP 端口与 token 校验；native production-auth 21/21、safe-remove 通过；真实 Chrome E2E 未跑，已披露。 |
| WF-STORE-01 / WF-START-01 / WF-OUTPUT-01 / WF-TEMPLATE-DATA-01 / WF-HISTORY-01 / WF-TRACE-01 / WF-LOOP-VALID-01 / WF-FRACTION-01 / WF-SWITCH-ID-01 / WF-OUTPUTKEY-01 / WF-CANCEL-PUBLISH-01 | workflows 基础 | VERIFIED | 事务/启动清理/输出对象/模板/历史/脱敏/loop/设置整数/case id/outputKey/取消事件；工作流套件 61+ 通过。 |
| WF-ACTIVE-01 / WF-RUN-BUDGET-01 / WF-CONTRACT-01 / WF-JSON-MODE-01 / WF-MCP-SAVE-01 / WF-MCP-ERROR-01 | workflows 后端 | VERIFIED | 全局活动上限、UTF-8 字节预算与目标 run 保护/失败终态、noteRequired/required 校验、JSON 显式拒绝、MCP save/error 投影；工作流与 MCP 78/78 通过。 |
| WF-APPROVAL-UI-01 / WF-VALIDATION-UI-01 / WF-JSON-DIRTY-01 / FE-WF-DIRTY-01 / FE-I18N-01 | workflows UI | FIXED | 审批必填类型/运行面板/窄屏、校验错误与告警映射、JsonArea 外部更新重置、组件外草稿/重载等待、i18n；`standalone-workflows` 18/18、typecheck 通过；真实 Edge smoke 已覆盖草稿保存恢复与必填审批关键路径，其余交互仍非全面浏览器 E2E。 |
| LIB-SCOPED-01 | Library / MCP | FIXED | scoped 资源在 UI 标记只读、禁开关/隐藏编辑删除；`workbench-library` 20 checks 通过；未跑浏览器 E2E。 |
| LHN-STRUCTURED-LIMIT-01 / LHN-GUARD-AUDIT-01 / LHN-NVIDIA-DOCS-01 | Local Hub 邻接 | VERIFIED | structured 192KiB/行/节点上限、guard 审计预算化、NVIDIA 文档纠正；structured 24/24、guard 34/34。 |
| CH-TRAE-ROTATE-01 / CH-TRAE-MARK-01 / CH-PRODUCT-CAPS-01 / CH-TRAE-CATALOG-01 / CH-SUB-META-01 | 渠道/TRAE | VERIFIED | 统一 HTTP/SSE 换号状态机、末次失败限流、能力集合匹配/hook 重算、全账号并发/截止/快照、effort 归一化；渠道 24/24、product-models 39/39、渠道源码/产物检查通过；`memory_mcp` 独立复审 PASS。 |
| CH-COMBO-01 | combos | WONT_FIX | 复核确认 compact 成员保留原始 id，未复现误报；新增 quota-routing 回归断言锁定行为。 |
| RT-08-PACK | package/updater | VERIFIED | `vendor/ofm-native` 改为不可变 `active.json`+4 合并归档清单；`npm pack --dry-run` packed=449、native=4、active=1、bad=0；`build-legacy-payload --check` 通过。 |
| RT-01-CACHE | builtin cache | VERIFIED | 无 `.code` verifier 大写 token 识别、`.code` 补齐、隔离缓存失败恢复与孤儿 `.invalid-*` 启动清理；缓存重建/坏归档/额外文件/异步清理测试通过。 |
| RT-02-UPGRADE | upgrade-files | VERIFIED | 源码检出完整 `package.json#files` 白名单，支持 `**/` 零级、字符类、花括号、否定与缺省目录空匹配；`updater-test` 与 factory-contract 8/8 通过。 |
| RT-03-INIT / RT-06-PREV / RT-07-ACL | native lifecycle | VERIFIED | 禁用→同进程启用初始化、幂等/失败回滚、digest 无匹配 fail-closed、`.previous` 清理、Windows ACL 瞬时失败重试；candidate-installation 9/9（含真实升级/启用耗时）通过。残留下：市场新包/运行中 update-rollback 的 live-auth-adapter rebinding 仍按既有边界披露。 |
| FE-NAV-01 / FE-STUDIO-WF-01 / FE-AGENT-POLL-01 / FE-LAN-KEY-01 | 独立端 UI 协调项 | DISCOVERED | 涉及另一项 UI 优化/导航布局，未在本轮直接改写 `shell.tsx`/共享样式；已登记待协调，不冒充已验证。 |
| LHN-DUP-LIFECYCLE-01 | Local Hub 生命周期 | WONT_FIX | 独立审计确认 `shared/product.mjs` 与 `standalone/service.mjs` 在 EAC 音频/eacAccess、`onStartupStage`、资源所有权和关闭顺序上不等价，不直接合并；保留两份包装器并登记协议边界，相关清理缺陷另行修复。 |
| TEST-WIN-EXIT-01 | 测试基础设施 | VERIFIED | `gateway-disconnect` 9/9 后由 `process.exit()` 触发 Windows libuv 关闭断言；改为 `process.exitCode` 自然退出，直接运行与 `test-all --only gateway-disconnect` 均 9/9 通过。 |
| TEST-WIN-CLEANUP-01 | 测试基础设施 | VERIFIED | `local-hub-connectors-protocol` 在完整回归的一次临时目录清理中遇到 Windows `ENOTEMPTY`；按仓库既有清理模式增加有限重试，suite 7/7 复核通过。 |
| TEST-DL-TIMEOUT-01 | 测试基础设施 | VERIFIED | 修复下载测试第 10 项 `Promise.race` 防挂死、server close 顺序与 Windows `fs.rm` 有限重试；连续 5 轮 standalone + 10 轮 runner 通过，独立复审 PASS。 |
| LHN-CLEANUP-01 / LHN-CLOSE-PARTIAL-01 | standalone service 清理 | VERIFIED | 启动失败 catch 逐项 fail-safe（含 `egressChanges`/`egressRelay`）并保留原错；`close()` 并发启动全部 closer、等待 relay/egress 链、收集首错且 finally 释放 stores/lock；`plugin-studio.test` 7/7、`standalone-lan` 27/27；独立复审 PASS。 |
| LHN-EXT-DISPOSE-01 | extensions 生命周期 | VERIFIED | runtime lifecycle abort 覆盖 registry/cover/pageRpc/install；remount/startExtension/restartExtension 纳入跟踪并在 dispose 后 late sweep，mutation 入口补停止守卫；`extensions-test`、`standalone-test` 24/24 自然退出、plugins 57/57；独立复审 PASS。 |
| FE-EDGE-01 | 真实浏览器验证 | VERIFIED | Microsoft Edge 159 + Playwright 1.65.1 离线运行：`standalone-react` exit 0、`standalone-login` exit 0、`optional-workbench` 3/3、当前构建产物页面 smoke 11/11（工作流保存恢复/必填审批、Code Review、Memory；截图与 JSON 在 `.verify/governance-20261220/edge-ui*`）；其余 UI 测试漂移见残余风险。 |
| TEST-UI-DRIFT-01 | 独立端 UI 测试 | DISCOVERED | 在 clean HEAD 已存在的测试/夹具漂移（`client-async-locale-ui`、`workbench-dialog-state`、`standalone-model-row`、`standalone-multimodal-ui`、`eac-router-ui`）在真实 Edge 下暴露；不由本轮修改引入，受保护 UI 未改，需与另一项 UI 优化协调处理。 |

### 残余风险与未验证边界

- 真实浏览器验证已使用 Microsoft Edge 159 + Playwright 1.65.1 离线完成：`standalone-react`、`standalone-login` exit 0，`optional-workbench` 3/3，当前构建页面 smoke 11/11（Workflows 草稿保存恢复/必填审批、Code Review、Memory；证据在 `.verify/governance-20261220/edge-ui*`）；未对所有页面做全面 E2E。HEAD 既有的 `client-async-locale-ui`、`workbench-dialog-state`、`standalone-model-row`、`standalone-multimodal-ui`、`eac-router-ui` 测试/夹具漂移及 Kaspersky 注入导致的 `eac-discovery` 失败未作为本模块回归，受保护 UI 未改。
- `walkFiles` 完整遍历 5000 文件实测约 0.9 秒同步阻塞事件循环；已改为 top-N 内存有界，异步化需要管理路由契约联动，列为后续性能项。
- `production-browser` 所在主机已有 Edge，并已用于离线 UI 验收；其可见浏览器授权路径仍未做真实端到端，只通过可注入子进程与 CDP 夹具验证。
- Marketplace 新包的 live-auth-adapter rebinding、UI 导航协调项、Retrieval 页面在无 embedding 生产环境仍显示 hybrid/vector 文案，以及上述既有 UI 测试漂移仍开放，未隐藏。
- Workflow 终态持久化失败时在线订阅者会收到 `run.failed`，但磁盘保留最后一次成功快照；Memory 在写入中途失败留下的新孤儿分片要等下一次成功 persist/重启 load 才回收；均作为低概率残余风险保留。
- `safeText` 使用结构化 token 路径扫描而非文件系统判断；未参与修改的独立复审已完成并 PASS（无新增 P1/P2），但自由文本中“深层多词路径末段 vs 普通 prose”仍有固有歧义：例如 `Open C:/Users/Jane Doe is missing` 可能保留 `Doe`、`Open /Users/JANE DOE` 可能保留 `DOE`，极端边界路径（`path:\\server\share\...`、`path://Users/...`、`\Users\alice\...`、`%USERPROFILE%\...`）仍未识别；反向偏保守的 `GET /api/v1/users/profile.json`、`//cdn.example.com/...` 仍会脱敏。以上均作为非阻断 P3 披露，不牺牲已修复的 prose 保真。性能方面，50k 闭定界符从 4.58s 降至独立复测约 7.7ms。
- 完整 contributor 回归首次运行 320/324；四项失败中 `standalone-lan`（测试会话权限适配）、`transition-upgrade`（222s 实测超出旧 120s 超时）、`magpie-windows-launcher`（288s 实测超出旧 180s 超时且离线 preload 会向被测子进程注入 `NODE_OPTIONS`）已修复并分别复跑通过，`release-package` 已在隔离临时索引下 6/6 通过。
- 最终完整 contributor 回归（覆盖全部产品代码变更，round2）为 **323/324**，日志为 `.verify/governance-20261220/full-contributor-governance-round2.log`；上一轮调查出的下载夹具死锁、Windows 清理竞争、gateway 退出断言及服务/扩展清理问题均已修复。唯一失败 `release-package` 因用户要求不提交生成文件且 `test-all` 有意剥离 `GIT_INDEX_FILE`，在直接进程 + 隔离临时索引下 **6/6** 通过（`release-package-governance-round2.log`），真实 `.git/index` 哈希未变。此后仅更新台账/文档，未再改变产品代码。
