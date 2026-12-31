# Batch D — Zed / Copilot (JetBrains) / Qwen Code / Kimi Code / Droid / Cline

上游：Magpie `internal/agent` @ `3bf298e7`（MIT）。逐文件对照 `zed.go`、`zed_credential_*.go`、
`copilotjetbrains.go`、`qwen.go`、`kimi.go`、`droid.go`、`cline.go` 及其调用的 helper
（`agentKeyAt`/`keyAt`、`gatewayV1`、`vscodeURL`、`sharedModels`、`unknownWindow`、`droidWants`、
`clineKept`、`KimiDir`、`qwenCustoms` 等）。

产物：`packages/standalone/agent-adapters/adapters/<id>.mjs` + `tests/<id>.test.mjs`。
本轮未改 `registry.mjs` / `runtime.mjs` / `helpers.mjs` / UI，注册留给主控。

## 一览

| 客户端 | id | 上游 | 写入文件 | 格式 |
| --- | --- | --- | --- | --- |
| Zed | `zed` | `zed.go`, `zed_credential_windows.go`, `zed_credential_other.go` | `<zed dir>/settings.json` + 系统凭据库 | jsonc |
| Copilot (JetBrains) | `copilot-jetbrains` | `copilotjetbrains.go` | `.../github-copilot/byok.json` | json |
| Qwen Code | `qwen` | `qwen.go` | `$QWEN_HOME` 或 `~/.qwen` 的 `settings.json` | jsonc |
| Kimi Code | `kimi` | `kimi.go`, `kimi_secondary.go` | `<kimi dir>/config.toml` | toml |
| Droid | `droid` | `droid.go` | `$FACTORY_HOME_OVERRIDE` 或 `~/.factory` 的 `settings.json` | json |
| Cline | `cline` | `cline.go` | `providers.json`、`models.json`、（有扩展状态时）`globalState.json`、`secrets.json` | json |

## 共同约定

- 坏配置不写：每个适配器先用 `readConfig` 解析全部目标文件，解析失败即
  `ADAPTER_CONFIG_MALFORMED`，一个字节都不动（Cline 四个文件全部先读后写）。
- 快照还原：写入前 `snapshotFile`，`apply` 返回 `[{ file, format, before }]`；断连由 runtime
  反向 `restoreFile` 还原原始字节，连接时新建的文件被删除。Go 用 stash 记录"magpie 写之前的值"，
  JS 侧等价且更强：快照是字节级还原。
- 保留未知键：编辑走 `editConfig` 的文本级改写，JSONC 注释、用户的其它 provider/模型、同名对象里
  的未知字段都保留；只替换 magpie 自己的那一条（Qwen 的 `envKey`、Kimi 的 `models."magpie/..."`、
  Droid 的 `custom:magpie/...`、Cline 的 `openai-compatible` 槽位、Copilot 的 `magpie-*` 三个键）。
- 没有模型目录：本移植的 `ctx` 只给 `model`/`gateway`，没有 Magpie 的 catalog。凡"模型自身属性"
  （上下文窗口、输出上限、images、thinking 等级、baseModelId）一律取上游对未知模型的兜底，或干脆
  不写；绝不为未知模型编造能力。各节列出具体取舍。
- 错误码：`ADAPTER_UNSUPPORTED`、`ADAPTER_KEYCHAIN_FAILED`、`ADAPTER_CONFIG_MALFORMED`、
  `ADAPTER_GATEWAY_UNAVAILABLE`、`ADAPTER_MODEL_INVALID`；密钥不出现在任何错误或日志里。

## Zed

`settings.json` 位置与 Go 一致：`$MAGPIE_ZED_CONFIG_DIR`（绝对路径）优先；macOS `~/.config/zed`；
Windows `%APPDATA%\Zed`（无 `APPDATA` 时 `<home>/AppData/Roaming/Zed`）；Linux `$XDG_CONFIG_HOME/zed`
（否则 `~/.config/zed`）。macOS 上 Go 忽略 XDG，本移植同样忽略。

写入：

```
language_models.openai_compatible.magpie.api_url             = <gateway>/v1
language_models.openai_compatible.magpie.available_models[]  = 见下
agent.default_model                                          = {provider:"magpie", model:<model>}
```

`available_models` 每项：`name=<model>`、`display_name=<model>`、`max_tokens=128000`、
`capabilities{tools:true, images:false, parallel_tool_calls:false, prompt_cache_key:false,
chat_completions:true}`。`max_tokens` 必填（Zed 要求每个自定义模型有窗口），取
`unknownWindow(128000)`；`images` 未知按 false；不写 `reasoning_effort`（Zed 会因此不显示 thinking
开关，好过显示模型并不支持的等级），也不写 `max_output_tokens`。同名的旧条目里用户改过的
`reasoning_effort` 保留（Go 同样保留），其它 magpie 模型条目原样留下而不是整表重写。

API key 走系统凭据库，不写 settings.json：

- Windows：`CredWriteW` 写 `zed:url=<url>`，`UserName="Bearer"`，blob 为 UTF-8 密钥（不是 UTF-16，
  见 `zed_credential_windows.go`），`CRED_TYPE_GENERIC=1`、`CRED_PERSIST_LOCAL_MACHINE=2`。Node 没有
  FFI，因此由 `powershell.exe -File <临时 .ps1>` 的 `Add-Type` 内联 P/Invoke 完成；密钥只经 stdin 的
  JSON(base64) 传递，不进命令行、不进日志，脚本本身不含密钥，用完即删所在临时目录。
  本机实测通过：读回 `type=1 persist=2 user=Bearer size=16 utf8=match`，随后 `CredDeleteW` 删除
  （`ERROR_NOT_FOUND=1168`），测试靶名已清理。
- macOS：`/usr/bin/security add-internet-password -U [-T <Zed.app>...] -T /usr/bin/security
  -s <url> -a Bearer -w <key>`，与 `zed_credential_other.go` 同参数；找不到 `Zed.app` 时不加 `-T`
  （首次访问由系统弹窗授权），不像 Go 那样直接失败。
- Linux：需要 D-Bus Secret Service，本 Node 运行时没有客户端，平台判定为不支持，`apply` 抛
  `ADAPTER_UNSUPPORTED`，不留下一个 Zed 无法鉴权的 settings.json。
- 凭据先写、settings.json 后写：凭据失败时设置文件保持原样（等价于上游
  `TestZedCredentialFailureLeavesSettings`，测试里有对应断言）。
- `ctx.keychain` 是测试注入点：runtime 不传，生产一律走上面的平台实现；测试用它把真实凭据库挡在外面。
- 断连不删凭据：Go 的流程同样从不删除（`Fields.Set` 的 native 分支只还原 setting），且
  `runtime.disconnect` 只回放文件快照，没有适配器钩子。残留条目等价于上游行为，见"后续"。

检测：`settings.json` 存在，或 PATH 上有 `zed`/`zeditor`/`zed-editor`（Windows 按 PATHEXT 补扩展名）。

## Copilot (JetBrains)

`byok.json`：绝对 `$XDG_CONFIG_HOME/github-copilot/byok.json`；Windows
`<home>/AppData/Local/github-copilot/byok.json`（Go 用 home 而不是 LOCALAPPDATA）；其它
`~/.config/github-copilot/byok.json`。

写入三个键（键名即 Go 的 `magpieID + suffix`）：

```
"magpie-provider-config" = {"groupName":"magpie","apiType":"chatCompletions"}
"magpie-api-key"         = <gateway key>      # 语言服务器把 BYOK 密钥明文存这里
"magpie-models-config"   = {"<model>": {deploymentUrl:<gateway>/v1/chat/completions,
                            isRegistered:true, isCustomModel:true,
                            modelCapabilities:{name, maxInputTokens:128000, maxOutputTokens:16000,
                            toolCalling:true, vision:false}}}
```

`maxInputTokens`/`maxOutputTokens` 是语言服务器对自定义端点的默认窗口与 `min(16000, window/4)`；
`vision:false` 因为目录未知。用户在 Manage Models 里隐藏过的模型（`isRegistered:false`）保持隐藏
（Go 同样）。其它 provider、其它模型条目、未知键原样保留。

检测：某个 IDE 装了 `github-copilot-intellij` 插件（macOS/Windows 在 IDE 配置目录的 `plugins/`，
Linux 在 IDE 数据目录本身；vendor 为 `JetBrains` 与 `Google`），或 `magpie-provider-config` 已写入；
另外把 PATH 上的 `idea`/`pycharm`/`goland` 也算作在场证据。

## Qwen Code

`settings.json`：绝对 `$QWEN_HOME`，否则 `~/.qwen`。格式用 jsonc：Qwen（Gemini CLI 分支）的 settings
允许注释，Go 读取时也先 `jsonc.ToJSONInPlace`。

写入：

```
modelProviders.openai += {baseUrl:<gateway>/v1, envKey:"MAGPIE_QWEN_API_KEY", id:<model>, name:<model>}
env.MAGPIE_QWEN_API_KEY = <gateway key>
security.auth.selectedType = "openai"
model.name = <model>
model.baseUrl = <gateway>/v1
```

用户自己的 `modelProviders.openai` 条目排在前、原样保留；`envKey` 为 `MAGPIE_QWEN_API_KEY` 的条目
视为 magpie 的，替换而不是重复追加。变量名保持 qwen 专用——shell 或 `~/.qwen/.env` 里的同名变量
优先级更高，通用名容易被遮蔽（上游注释的理由）。断连靠快照还原默认模型与 auth 类型，等价于 Go 的
stash。

检测：`settings.json` 存在，或 `QWEN_HOME` 已设，或 PATH 上有 `qwen`。

## Kimi Code

目录按 `kimiDir`：`$KIMI_CODE_HOME` → `~/.kimi-code`（存在）→ `$KIMI_SHARE_DIR`（legacy）→
`~/.kimi`（存在，legacy）→ 默认 `~/.kimi-code`。文件 `config.toml`。

写入：

```
default_model = "magpie/<model>"
[providers.magpie]  type="kimi", base_url=<gateway>/v1, api_key=<key>
[models."magpie/<model>"]  provider="magpie", model=<model>, max_context_size=128000
                            capabilities=["tool_use"]      # 仅 Kimi Code 2.x
```

`max_context_size` 取 `kimiContext`（128000）——Kimi 必须被告知窗口；`display_name` 只在目录里有
显示名且不同于 id 时才写，未知就不写；`max_output_size`、`support_efforts`/`default_effort`
（thinking 等级）与 `always_thinking`/`image_in`/`dynamically_loaded_tools` 一律不写：无法从模型 id
判断就不断言。kimi-cli（legacy）对 `tool_use` 没有对应单词且会拒绝，故只在 2.x 写。

写入顺序：`default_model` → provider → model 表。Go 因 Kimi 拒绝"default_model 指向缺失 provider"
而按 provider → models → default 分步落盘；这里单次原子写不会产生半份文档，把 top-level 键放在
第一张表之前更干净。文件末尾无换行时先补一个换行（编辑器的 top-level 插入不自己补）。

检测：`config.toml` 存在，或 `KIMI_CODE_HOME`/`KIMI_SHARE_DIR` 已设，或 PATH 上有 `kimi`。

## Droid

`settings.json`：绝对 `$FACTORY_HOME_OVERRIDE`，否则 `<home>/.factory`。

写入：

```
customModels += {model:<model>, id:"custom:magpie/<model>", displayName:<model>,
                 baseUrl:<gateway>/v1 或 <gateway>, apiKey:<key>, provider:<p>, noImageSupport:true}
sessionDefaultSettings.model = "custom:magpie/<model>"
```

`provider` 按 `droidWants`（droid 自己按 `model` 名判定，会在会话启动时对"名字像 OpenAI/Claude 却
在别的 provider 上"的模型告警）：`gpt[-_.]?<digit>`/`codex`/`o<1-9>` → `openai`；
`claude|haiku|sonnet|opus` → `anthropic`；否则 `generic-chat-completion-api`。`baseUrl` 随 provider：
Anthropic 只给 origin（它自己加 `/v1`），其余 `origin + /v1`（OpenAI SDK 拼路径）。
`noImageSupport:true` 必写（droid 对 Chat Completions 自定义模型默认"不能看图"）。
`maxContextLimit`/`maxOutputTokens`/`reasoningEffort`/`baseModelId` 全部省略：目录未知时给 Droid 自己
的默认，而不是编一个数字或等级。用户自己的 `customModels` 在前且不动，旧 `custom:magpie/...` 条目被
替换；`~/.factory/config.json`（旧 `custom_models`）与 Go 一样不碰。

检测：`settings.json` 存在，或 `FACTORY_HOME_OVERRIDE` 已设，或 PATH 上有 `droid`。

## Cline

目录：绝对 `$CLINE_DIR`（否则 `~/.cline`），数据目录绝对 `$CLINE_DATA_DIR`（否则 `<dir>/data`）。

写入：

```
data/settings/models.json    providers["openai-compatible"] = {provider:{name:"magpie",
                               baseUrl:<gateway>/v1, defaultModelId:<model>}, models:{<model>:{...}}}
data/settings/providers.json providers["openai-compatible"] = {settings:{provider, apiKey, model,
                               baseUrl, headers:{"User-Agent":"cline"}, reasoning?}, updatedAt,
                               tokenSource:"manual"}
                             lastUsedProvider = "openai-compatible"
data/globalState.json        （仅当文件已存在）act/planModeApiProvider="openai"、
                               act/planModeOpenAiModelId=<model>、openAiBaseUrl=<gateway>/v1、
                               openAiHeaders={"User-Agent":"cline"}，删除 act/planModeOpenAiModelInfo
data/secrets.json            （同上）openAiApiKey = <key>
```

`models.json` 里 magpie 槽位的未知 provider 字段（protocol、client、capabilities、modelsSourceUrl）
与每个模型上用户加的覆盖字段保留；magpie 不再写的模型随其设置一起移除（与 `clineKept` 一致）。
`reasoning` 承接"当前在用 provider"的 `settings.reasoning`：`{enabled:false}` → `{enabled:false}`，
有 effort → `{enabled:true, effort}`（Go 的 `clineEffort`/`clineReasoning`）。`updatedAt` 用
`toISOString()`，格式与 Go 的 `2006-01-02T15:04:05.000Z` 相同（毫秒 + Z）。`User-Agent: cline`
是因为 Cline 的请求只报 AI SDK 的名字。没有 `globalState.json` 就不创建扩展状态与 secrets
（Go 的 `wireState` 同样早退）。

四个文件全部先读、全部先快照，写入中途失败会反向还原已写的文件再抛错。

检测：`providers.json` 存在，或 `CLINE_DIR`/`CLINE_DATA_DIR` 已设，或 PATH 上有 `cline`。

## 与上游的已知差异

| 位置 | 差异 | 理由 |
| --- | --- | --- |
| 全部 | 只写被选中的模型，不写整个 catalog | 本移植没有 `sharedModels`；规则 6 允许"选中模型 + 客户端必需字段" |
| 全部 | 模型窗口/输出上限/thinking 等级缺失时取兜底或不写 | 不为未知模型编造能力，宁可让客户端用自己的默认 |
| Zed | Linux 拒绝连接 | 无 D-Bus Secret Service 客户端；拒绝好过写一个无法鉴权的 settings |
| Zed | macOS 找不到 `Zed.app` 时不加 `-T` 而继续 | Go 直接报错；`security` 不加 `-T` 仍能创建条目（首次访问弹窗） |
| Zed | 断连不删除凭据条目 | runtime 无断连钩子；Go 同样从不删除 |
| Zed | 保留 `available_models` 里其它模型条目 | Go 整表按目录重写；这里不销毁用户可见的其它 magpie 模型 |
| Qwen | 用 jsonc 解析而非纯 JSON | Qwen 的 settings 允许注释，Go 读取时也先转 JSON |
| Kimi | `default_model` 写在文件最前 | 单次原子写不需要 Go 的"provider 先、default 后"顺序 |
| Droid | 不保留用户在 magpie 条目上手改的字段 | 没有 Go 的 `droidKept` 写入记录可比对；条目整体由 magpie 决定 |
| Cline | 先写 secrets 后写 state | 与 Go 顺序相反，内容等价；两者都在同一快照集合里 |

## 验证

```
node --test "packages/standalone/agent-adapters/tests/*.test.mjs"
```

本批 38 个用例全绿（全目录 69 个用例同时通过）。注意 Node 24 下 `node --test <目录>` 会把目录当
模块执行而报 `MODULE_NOT_FOUND`，需用 glob 或显式文件列表；`ADAPTER_SPEC.md` 里写的目录形式在本机
不可用，建议主控一并更新文档。

覆盖：连接写入精确字段、断连后字节完全一致（或新建文件被删除）、坏配置字节不变、无关键/其它
provider/注释在连接后仍在、平台与 env 路径分支、检测证据、Zed 无凭据库时 `ADAPTER_UNSUPPORTED`
（且不写文件）、凭据失败不写 settings、Kimi legacy 不写 `tool_use`、Cline 四文件同时还原。

## 后续（留给主控）

1. `registry.mjs` 注册六个适配器（本批未改）。
2. 若要按目录下发窗口/输出/thinking，需要把 catalog 元数据接进 `ctx`；当前字段名已按上游预留。
3. 若要让 Zed 断连时清理凭据，需要在 `runtime.disconnect` 或适配器上开一个钩子（当前接口没有）。
4. Zed 的 Windows 凭据写入依赖 PowerShell；若运行时不允许起子进程，应把该平台降级为
   `ADAPTER_UNSUPPORTED`，而不是改回写 settings.json。
