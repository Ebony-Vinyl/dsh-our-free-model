# 实现结构与内核细节

本文件承接 README 里的工程细节：模块划分、几个架构决定、思考强度两种控制方式的实测依据、三个会消耗调试时间的内核行为、按响应体形状分流的原因、速度栏留空的原因，以及长思考截断后的自动恢复。README 只保留使用者需要知道的部分。

## 实现结构

```
index.js Host 半身：适配器注册、清单与可用性探测、设置/用量存储、
 webServer 路由、转发端口生命周期、公告/升级/热重载接线
adapter/ 内核接缝：全包唯一允许 import @deepseek-ai/* 的位置
 （kernel.js：attribution User-Agent，失败降级为字面量）
src/adapter.js 结构性 LlmAdapter：providerInfo、listModels、resolveModel、
 prepareCall、stream、providerRetryPolicy
src/upstream.js 网关身份：凭据、session/request id 铸造、工具指纹、按线协议选端点
src/stream.js 三种线协议解码（chat / messages / responses）归一为 harness StreamChunk，
 并做不相交的 token 计数
src/messages.js harness 消息 -> 各线协议形态，外加工具调用配对修复
src/effort.js 思考档位 -> 输出预算
src/forward.js 独立的 OpenAI 兼容监听器（另含 Anthropic Messages 端点）
src/providers/registry.json 聚合车道注册表：77 家提供商的分类、认证、线协议与端点
src/providers/index.js 注册表读取与 provider/model 复合 id 解析
src/aggregate.js 聚合车道：清单行、凭据解析、Key 脱敏、列表探测、按线协议发送
src/anthropic.js /v1/messages 的 Anthropic Messages 编解码与本地 token 估算
src/token-saver/index.js 压缩管线：提示词注入 -> 工具输出压缩，按字节留痕、失败开放
src/token-saver/inject.js chat / messages / responses 三线的幂等注入与撤销
src/token-saver/prompts.js caveman / ponytail 两族提示词与档位
src/token-saver/compact/ 工具输出过滤器：git diff/status/log、grep、find、ls、tree、
 构建日志、编号转储、搜索清单、重复日志行
src/local-optimize.js 五个本地应答：额度探测、命令前缀、会话标题、建议模式、文件路径
src/combos.js 降级链：虚拟清单行、两种策略、容量取交集
src/route/classify.js 全车道统一的失败词汇与冷却策略
src/trust.js 插件路由的请求信任围栏（connection 服务桥 + 结构化围栏）
index.js SSE 推送枢纽（createPushHub，原 src/push.js 已并入）：版本公告到达、更新可用、升级完成
src/feed.js 版本更新后的 GitHub 发布产物公告、反馈客户端与旧手工公告解析器（运行时不再轮询手工公告）
src/updater.js 应用内升级：清单校验、SHA-256 分级校验、备份、原子替换、回滚
src/reload.js 自热重载：镜像内核 HMR 的缓存清除 + 重导入 + 重注册 + 回滚序列
client.js 浏览器半身：手写 ModuleLoader bundle，无构建步骤
```

几个值得了解的架构决定：

**一个适配器，两条 provider 路由。** harness 的模型选择器严格按 provider 路由分组，
而清单的线格式中并不存在 group / tag / badge 字段。因此要呈现独立的 region-limited
标题，唯一方式是再注册一条路由；又由于客户端会丢弃空分组，一旦地区限制解除，
两个分组会自动合并为一个。

**以结构化方式实现适配器，不 import @deepseek-ai/dsh-llm。** 内核从不执行 instanceof
检查，因此鸭子类型即可满足。这使插件不必将依赖固定在特定内核版本上，也是同一份代码能同时
运行于多个内核系列的原因。`adapter/kernel.js` 仅对 attribution helper 做可失败的延迟导入；
注册、模型目录、消息和流均通过宿主 `ctx` 的结构化契约接入，不新增运行时硬依赖。

### 内核兼容矩阵（2026-12-28）

离线契约覆盖 `@deepseek-ai/dsh-llm` **0.2.2-rc.5**、**0.3.0-rc.1**、**0.4.0-alpha.1**、**0.4.0-rc.1**、**0.4.0-rc.2** 和 **0.4.1-alpha.1**。
宿主提供成套内核依赖。`llm`、`commands`、`credentials` 已声明的 `^0.4.0-alpha.1` 范围包含 RC，
Cordis `^4.0.2` 和 Schemastery `^3.18.4` 分别包含 4.3.0 和 3.21.0。npm 默认按预发布版本的主、次、补丁号匹配，
根包与锁文件分别追加 `^0.4.1-alpha.1`、`^4.3.1-alpha.1` 和 `^3.21.1-alpha.1`。
开发用 `dsh-llm-legacy` 及其 overrides 保留 0.1.5-rc.2。

RC 的 `dsh-app-boot.evaluatePluginCompatibility()` 优先检查 `engines.dsh`，缺省时才检查
`@deepseek-ai/dsh` 和 `@deepseek-ai/dsh-*` 的 peer。它不检查 Cordis 和 Schemastery，
这两项通过独立安装与运行实测确认。

| 接口 | 0.2.2-rc.5 → 0.3.0-rc.1 | 插件处理 |
| --- | --- | --- |
| `exports`、根 `lib/types/index.d.ts` | **破坏性**：删除 `./brand` 子路径，根导出删除 `normalizeApiKey`、`assertUsableApiKey` 及 API Key 类型 | 当前插件与渠道包不消费被删除项；标识符构造器仍由根模块导出 |
| `imageRequestTarget()` | **破坏性**：返回预算字段从 `maxBytes` 改为 `maxImageBytes` / `imageTargetBytes`；方法签名引用外部 attachment 类型，单看签名看不出差异 | 结构化适配器补齐此方法，同时返回两套字段，尺寸和预算保留归一化原图值；不按版本号分支 |
| `lib/types/types.d.ts` | 补充品牌类型重导出；更新图片估算与 system prompt 能力说明，GenerateOptions / StreamChunk 结构保持兼容 | 继续使用结构化消息和事件；不声明新增的原生 system prompt 更新能力 |
| `lib/types/message.d.ts` | 新增 system prompt `complete` / `reset` / `sections` 元数据和 `extractTextContent`、图片预算助手的子路径导出 | 已有内容投影不依赖这些来源元数据；不从根模块假定取得新增助手 |
| `lib/types/assistant-stream.d.ts` | 品牌类型的导入位置调整，流记录与事件契约未变 | 用真实子路径运行时验证流压缩及展开往返 |
| `./remote` / `./typert` | 两份 `.d.ts` 分别逐字相同；remote JS 仅来源位置变化，host JS 的反射元数据新增目录查询方法、system prompt 类型及新版图片目标类型 | 不依赖 Typert 内部反射布局；本次未启动 IPC |
| `LlmRuntime` | 新增 `isModelInCatalog()`；注册 handle 的 `replace()` / disposer 和 `llm/adapters-updated` 均保留 | 真实运行时验证注册、替换、事件、释放、目录、准备及流派发 |

0.3.0-rc.1 → 0.4.0-alpha.1 的比较结果：

| 接口 | 0.3.0-rc.1 → 0.4.0-alpha.1 | 插件处理 |
| --- | --- | --- |
| 根导出表、`./message`、`./assistant-stream` | 根 `lib/index.js` 导出表逐字相同，`message` 与 `assistant-stream` 的 `.d.ts` / `.js` 字节相同，OFM 使用的运行时导出全部保留 | 无需改动插件或渠道包，真实运行时逐一核验导出与流往返 |
| `lib/types/brand.d.ts`、`index.d.ts`、`types.d.ts` | **新增（兼容）**：`ProviderTraceId` 品牌类型、`LlmFailure.traceId`、`LlmErrorOptions.traceId`、finish 的 `requestId` / `traceId`、`max-tokens` 的 `maxTokens`，并新增 `output-cap` 子模块 | 均为可选字段，OFM 按 `reason.kind` 判断终止原因，不依赖新字段；`ProviderTraceId` 仅导出类型，没有构造器 |
| `LlmRuntime.adapterStream()` | **行为新增**：请求声明 `maxTokens` 且模型声明 `contextWindow` 时，按估算输入把发给适配器的 `maxTokens` 下调（留出四分之一余量、上限 32,768、下限 1,024），并在 `max-tokens` 终止原因上标注实际下调值 | 结构化适配器读取 `options.maxTokens` 与上下文窗口，兼容该行为，不按版本号分支 |

0.4.0-rc.1 的接入要点与旧版兼容性

| 接口 | RC 契约 | OFM 接入 |
| --- | --- | --- |
| `dsh-llm/types` | 类型重导出增加 `ContextFormed`、`SystemMessage`、`LlmCallConfig` 等，运行时没有 `LlmRuntime` | 结构化适配器不依赖该子路径，渠道包继续从根模块读取运行时符号 |
| Cordis 关联服务 | DSH 0.4.0-alpha.1 配套的 Cordis 4.2.2-alpha.3 已采用 `connection:authentication` 并通过 P19 归一点号键，4.3.0 延续此行为 | `src/trust.js` 优先选新键，只有旧键时选旧键。都未发布时，有 `reflect.namespace` 则等待冒号键，否则等待点号键。始终只注册一个鉴权 fiber，随宿主服务释放和重绑 |
| HTTP 准入 | `connection.admit()` 在调用方的作用域读取关联服务 | 有连接时遵守宿主决定，鉴权异常返回 503。缺少连接时保留结构检查，已由宿主授权的路由仍校验 owner 与取消信号 |
| 可选 `loader` | 未挂载加载器时，DSH 0.2.2、0.3.0 与 0.4.0-rc.1 的插件作用域直读 `ctx.loader` 都可能抛错。RC 挂载真实加载器时可正常读取 | 状态查询、启动监听和热重载统一通过 `hostLoader()` 按需读取。无安全缓存时仍须重启 |
| 事件与计时器 | `on` / `once` 的第三参数为选项对象，计时器使用 `std:timer` 命名空间 | 入口监听器只传事件与回调，后台定时器沿用原生 `setTimeout` 和 effect 释放，不新增依赖 |

宿主接线仍只强依赖 `llm`。`webServer` 和 `credentials` / `commands` / `llm` 分别由
独立的 `ctx.inject()` fiber 延迟挂载，`ctx.on()`、`ctx.effect()` 管理事件和释放。
账号桥通过 `ctx.get('accountPool')` 按需查询可选服务，避免从仅注入 `llm` 的父 fiber
直读 `ctx.accountPool` 被 Cordis 拒绝。凭据仍由渠道适配器调用 scoped
`ctx.credentials.resolve(credentialRef)`，不另建文件读取路径。

| DSH | Cordis / Schemastery | 热重载和释放 | 启用子代理且手工列表为空 |
| --- | --- | --- | --- |
| 0.4.0-rc.2 | 4.3.0 / 3.21.0 | `registry.plugin`、`uid`，释放后为 null | 拒绝，即使有默认模型 |
| 0.4.1-alpha.1 | 4.3.1-alpha.1 / 3.21.1-alpha.1 | 优先 `registry.use`、`id`、`isDisposed`，兼容旧 API | 缺省 `allowParentModel` 时拒绝，显式 true 或 false 都允许 |

无匹配 loader 条目时按 `rawConfig ?? _config` 保留配置。两个缺失的标识不会匹配。
Alpha 的默认路由与父路由由宿主在调用时合并，OFM 不写入手工列表。显式 false 且无默认模型时，
宿主仍加入可用的父路由。释放时注册失败会清理路由并透传 NOT_LIVE、DISPOSED 或旧版 INACTIVE_EFFECT。

离线复验：把六个按上方版本命名的 `dsh-llm-<版本>.tgz` 放在仓库 `.verify/dsh-kernel/`，执行
`node --test scripts/dsh-kernel-contract-test.mjs`。脚本校验 SHA-256 后在该目录内临时
解包并清理，不安装依赖、不联网；由于 CI 不携带这些 tarball，该矩阵不加入通用测试入口。缺包仅跳过对应版本，完整验证应为 13 项通过、0 项跳过。
本次输入摘要如下：

- 0.2.2-rc.5：`3ec97fce9c4f53404277cedcc192c8dc0205c94fcb4d8a87672f44f1b56e13f7`
- 0.3.0-rc.1：`c613d628ee856e580518ddfd750849dea909c47fbc5c80416e5eeb24b586adae`
- 0.4.0-alpha.1：`031e2e4ce3ec168aad3f75a888e8984e6b3aea468db156d03ae216f5e7b38e4d`
- 0.4.0-rc.1：`69a4e858268bcc602545144f3fdebb0982248585beacabe36468e7b38b513b6e`
- 0.4.0-rc.2：`05ee454f8e5671a4f18fa9017b5e6e46e7c6c37ce0bd17048fb0016ef4dd4875`
- 0.4.1-alpha.1：`126eea85bd381ab29493220d431d7f98717f2edbbda47175ee2396f4bdbbc5f8`

验证边界：测试执行真实 LlmRuntime / LlmAdapter 方法、真实渠道 bundle，以及 message /
assistant-stream 子路径模块；外部 `dsh-error` 错误基类使用最小 shim，Cordis 注入、effect
和事件使用最小宿主，省略 Typert 服务构造与传输。渠道包的 Cordis / 凭据品牌构造 /
配置 schema 使用测试替身，实际凭据解析由内存服务承接。测试覆盖缺少可选服务时插件可加载、
web 服务延迟挂载、账号池查询、TRAE 请求读取 `TRAE_ACCESS_TOKEN` 后因无凭据终止。
当前产品入口及渠道包虽声明 `commands`，没有实际命令注册调用；测试的命令注册由显式
fixture 消费者验证注入和清理，不能作为产品 slash command 验收。

#### 真实 RC 和 Alpha 宿主复验

在仓库根用 Bash 执行，临时导出已提交的插件。宿主依赖装在导出目录的上级，避免解析到开发依赖。
安装需要访问 npm，测试使用独立 HOME 和空凭据，结束后删除临时目录。

```bash
(
  set -eu
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  mkdir "$work/plugin" "$work/home"
  git archive HEAD | tar -xf - -C "$work/plugin"
  cd "$work"
  export HOME="$PWD/home" DSH_HOME="$PWD/home/dsh" npm_config_cache="$PWD/cache"
  echo '{"private":true}' > package.json
  # 复验 Alpha 时将下行改为 v=0.4.1-alpha.1 c=4.3.1-alpha.1 s=3.21.1-alpha.1
  v=0.4.0-rc.2 c=4.3.0 s=3.21.0
  npm install --ignore-scripts --no-audit --no-fund --save-exact \
    @deepseek-ai/{dsh-llm,dsh-app-boot,dsh-client-connection,dsh-commands,dsh-credentials,dsh-plugin-market-index}@"$v" \
    @deepseek-ai/cordis@"$c" @deepseek-ai/schemastery@"$s"
  node --test plugin/scripts/dsh-rc-host-test.mjs
  NODE_PATH="$PWD/node_modules" node plugin/scripts/dsh-market-index-test.mjs --require-validator
)
```

Node 26.15.0 实测兼容评估无未满足项，故意不兼容的对照被拒。真实 Cordis、LlmRuntime、
CommandRuntime 与 client-connection 延迟装配成功。仅提供 llm 时注册两条路由。内存 webServer
接收两条 OFM 路由，`/summary` 无凭据返回 401，错误 Host 返回 403，测试验证器返回宿主 owner
时为 200，撤销后恢复 401。渠道包挂载后，TRAE 通过空 CredentialProvider 读取
`TRAE_ACCESS_TOKEN`，以 `MISSING_CREDENTIAL` 终止。卸载后 OFM 路由和模型注册均清空。
另用 Cordis 4.0.4、4.2.1、4.3.0 与测试连接服务验证延迟挂载、移除、重绑和释放。
未启动桌面端或真实 Web 监听，未验证真实登录、凭据持久化、附件编码、IPC 或外部模型对话。

**使用自有 JSON 存储，不接入 settings seam。** settings 注册 API 在两版内核间不一致；
私有 JSON 存储行为一致，且转发 Key 存放于 0600 权限文件中，不进入任何共享设置文档。

**Token 压缩跑在唯一收口上，且失败开放。** 提示词注入与工具输出压缩在 payload 完成全部
改写之后执行——指纹改名、档位补丁、密封车道的节奏提示都已落定——收口在 `payloadFor()`：
适配器自己的派发与本地网关（它同样经适配器发起）都从这唯一一处经过，因此每条车道、每一段
恢复请求都同样压缩。每一步都失败开放：压缩器抛错就跳过，过滤器抛错就原样放行，形态不认识
就不动——一个请求绝不能因为一个「本来是为了让它更便宜」的环节而失败。

**combo 是一条虚拟清单行，降级在适配器里解析。** 链路以 `channel:'combo'` 加一串真实模型
id 并入合并后的清单，因此选择器照常广播它、本地网关照常按名调用它；链的展开与推进判定发生
在适配器的 `runStream()` 内，于是两个调用方都不必知道降级这件事。

## 思考强度：档位菜单与预算阶梯

**两类模型，两种控制。**

声明了思考档位的模型（清单里的 `reasoning_options` 给出 `effort.values`）走**档位菜单**：
选中的档位按原值下发到上游的 `reasoning_effort` 字段，与 EAC / Kilo 渠道同款。这是 2026-10-17
的复测结论——早期（2026-09-24）该车道确实忽略这个字段，但现在它**会校验**：发一个集合外的
取值直接回 `400 invalid_value` 并列出可接受集合（`none|minimal|low|medium|high|xhigh|max`），
而思考量随档位真实变化（`deepseek-v4.1-flash-free` 三次采样中位数：none 0 / low 793 /
high 700 / xhigh 1405 / max 1906）。因此菜单只列出该模型自己声明过的档位；模型没声明
「关闭」档（如 GLM 5.3 Flash，其 `none` 实测关不掉思考）就不提供 Off 档。

没有档位菜单的模型（清单只给 `toggle` 或 `budget_tokens`，或压根没有 `reasoning_options`）
保留**预算阶梯**：思考强度实现为硬性输出 token 上限，该上限确实产生约束——留痕的思考 token
随档位单调上升。对一个上游表达不了档位的模型，编一档等于谎报能力，所以这里不编。

模型的窗口与输出上限按 9router / models.dev 的口径取（`limit.context` / `limit.output`、
`modalities.input`）；上游清单本身只公布 id，不含任何能力字段。

## 三个实际消耗过调试时间的内核行为

此处列出是因为编写 provider 插件时通常会遇到：

**providerRetryPolicy() 会被原样保存并使用。** 两版内核均不解析其返回值，而退避调度器读取的是
顶层的 initialDelayMs / maxDelayMs / jitterRatio。将这三项嵌套在 backoff:{} 中，
调度器读到 undefined，于是 undefined \* 2ⁿ = NaN，而持久会话日志会直接拒绝非有限数值——
一个本可恢复的瞬时故障因此导致整轮对话报废。应返回已解析完毕的扁平策略。

**一次被中断的工具调用会永久污染该会话。** 缺少对应结果的工具调用在重放时，上游返回
400 invalid_request_error，此后该会话中的每一次请求都会失败。本插件在发送前修复配对，
三种线协议共用同一处修复逻辑。

**未在 inject 中声明的服务，属性直读会抛错（与返回 undefined 不同）；而 ctx.get() 在服务
"尚未被 provide 出来"时返回 undefined。** 这两条本轮各自触发过一次问题：将 inject 缩减为仅剩
llm 之后，typeof ctx.interval === 'function' 直接抛出 cannot get property "timer" without inject（ctx.interval 是 timer 服务上的 mixin），插件在所有 composition 中
均不再激活；改用 ctx.get('webServer') 后返回 undefined——原因不在于缺少 web
server，而在于插件先于 web 半身加载——导致设置页路由全部未注册。正确做法是
ctx.inject(deps, callback)：为所需服务开启一条独立的 fiber 使其待命，
避免在加载瞬间做一次性判断。

## 为什么按 body 的形状而不是 Content-Type 读响应

该车道会在高负载下以 200 + application/json 返回完整的 SSE 帧序列。旧实现依赖 header，
于是 await response.text() 将整条流读成字符串、JSON.parse 失败、整轮报废——而该
错误对象携带 status: 200，还会使可用性探测将完全可用的模型判为"不可路由"，
使其在下拉框中消失一轮。当前实现先嗅探首块（≤4 KB）按形状分流，再将已读取的字节
重新注入流中，实时性不受影响；src/http.js 的 sniffBody 为唯一判据。

## 为什么速度那一栏会显示 —

早期版本曾为一条实际仅 ~40 tok/s 的车道报告出 2 941 tok/s。问题不在网关——直连
读包的探针显示 64 个帧跨越 5.6 秒，确为增量投递——而在于分子与分母度量的不是同一段
时间：一次调用计费 422 个输出 token，其中 291 个是未流出任何帧的 reasoning token，
它们在第一个可见 token 之前即已生成完毕，而窗口起点正是该 token。以整段
以整段 completion 耗时除以答案文本落地所用秒数，无法反映解码速度。

因此当前实现仅在"能够容纳分子的那段时间"内输出速率：windowTokens() 将未流出的
reasoning token 从分子中剔除，decodeWindow() 拒绝过短以至于无法计时的窗口以及不真实的
高速率，看板与模型表均改为 Σtoken / Σ秒，不再对各次速率取平均——曾有一个 1 ms
的窗口将 26 次调用的均值抬高了三个数量级。因此答案集中在一两个大帧中落地的模型，
不具备可测量的输出速度，该栏显示 —。

## 长思考截断后的自动恢复（issue #12）

所有模型默认启用一次有界恢复，Chat Completions、Messages、Responses 三种上游协议
共用该行为。触发条件为：首段仅有非空思考、无正文且无工具调用，且上游在未发送正常
结束帧的情况下直接关闭流；或上游发送了正常 stop 收尾、但同样只有思考而无正文——宿主会将
此类「空停」回合判定为空响应，恢复流程会继续请求一次正文。以下情况不触发恢复：用户取消、
已输出正文或工具调用的正常结束、达到输出上限、明确的上游错误。

插件将已收到的思考作为检查点文本，与原始输入一起发起新请求，要求直接输出整理后的回答。
该机制基于检查点重新发起请求，与上游原生 resume 无关，也不会重放已显示的思考内容。恢复段禁用工具调用；已输出
正文或已开始调用工具的截断回合不执行恢复，以避免内容重复或工具重复执行。

为避免重复长思考，恢复提示要求结论优先、最多 800 词；此为提示层面的约束（非硬性 token
限制），模型可能不遵守。恢复属于降级回答，原始请求中的长篇或逐步分析可能被简化。

每个逻辑回合最多两次物理请求：原始请求加一次恢复。默认总时限 900 秒（15 分钟），恢复段最多
300 秒，且受剩余总时长约束；恢复输出上限 8192 tokens，并继续受用户与模型的上限
约束。首段已知的输出 tokens 会从原始预算中扣除，恢复预算不足 512 tokens 时不发起恢复。
检查点最多 131072 字符，且必须通过基于文本字节的保守上下文余量估算；该估算不计算图片
token，不等同于精确的 tokenizer 校验。超出限制即停止恢复，不会无限续接。恢复必须正常结束且
产生非空白正文方为成功；失败返回 STREAM_CUT，宿主不会将该回合整轮重发，用户取消
则保持 aborted / ABORTED。

可通过本机 settings.json 的 streamRecovery: false 关闭恢复；也可通过对象的 enabled
开关及数值限制收窄边界，数值只能低于或等于默认上限。默认不限制模型名单。

用量看板将物理请求与逻辑回合分开统计。上游请求数与请求失败数按实际发出的请求次数计数；
对话回合数、回合失败数与已恢复数按一次适配器调用的最终结果计数。例如首段中断、
续写成功会记为 2 次上游请求、1 次请求失败，同时记为 1 个对话回合、0 次回合失败、
1 次已恢复。每段样本仍包含恢复关联、段序号与 noUsage 等标记；通过 recoveryId
关联各段的 noUsage 以判断缺失情况。最终上报宿主的 usage 仅汇总上游实际报告的已知值；
缺少某段 usage 时，该值不等于整轮完整 token 总量。思考检查点不写入统计文件。

升级前的旧统计仅包含物理请求记录，迁移后展示的回合数与失败数为基于这些记录的推算值，
看板会明确标注；升级后的回合按最终结果精确记录。
请求数、回合数与 Token 总量为累计值；速度、首帧延迟与热力图使用本机保留的历史窗口。

已在一次真实 MiMo V2.6 Flash · Deep 请求中恢复成功；此前一次恢复曾在 480 秒
截止时失败。这不代表全部模型均已实测，也不保证每个长思考回合都能生成答案。

