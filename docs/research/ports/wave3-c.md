# Wave 3-C 移植报告：T3 Code / OpenMausBot / AtomCode / OpenHanako / Avibe / Kun / Nowledge Mem

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮只新增
`adapters/t3code.mjs`、`adapters/openmausbot.mjs`、`adapters/atomcode.mjs`、
`adapters/hanako.mjs`、`adapters/avibe.mjs`、`adapters/kun.mjs`、
`adapters/nowledge-mem.mjs` 及对应测试与本报告；未修改 registry、runtime、
helpers、UI，未执行 git 写操作，未联网。需要主控在 registry 里登记的 id：
`t3code`、`openmausbot`、`atomcode`、`hanako`、`avibe`、`kun`、
`nowledge-mem`。

文件名说明：`nowledge-mem.mjs` 用的是 Go 的 id（`nowledge-mem`），上游文件名
是 `nowledgemem.go`；其余文件与 id 同名。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| `t3code` | 已实现（Claude Code 实例） | `<T3CODE_HOME 或 ~/.t3>/userdata/settings.json` | `~/.t3` 目录，或 macOS 的 `T3 Code.app` / `T3 Code (Alpha).app` |
| `openmausbot` | 已实现 | `<OMB_DATA_DIR 或 ~/.openmausbot>/config.json` | 数据目录，或 OpenMausBot.app，或 `%LOCALAPPDATA%\Programs\openmausbot\OpenMausBot.exe` |
| `atomcode` | 已实现 | `<ATOMCODE_HOME 或 ~/.atomcode>/config.toml` | 配置文件、agent 自建目录，或 PATH 上的 `atomcode` |
| `hanako` | 已实现（含 sealed catalog 的插件路径） | `provider-catalog.json`、`agents/<id>/config.yaml`，必要时更新/移除 `provider-plugins/magpie/` | `provider-catalog.json`，或 agent 自建目录 |
| `avibe` | 拒绝（`ADAPTER_UNSUPPORTED`） | 不写；路径 `config/config.json` | Avibe home 目录 |
| `kun` | 拒绝（`ADAPTER_UNSUPPORTED`） | 不写；路径 `model-connections.v2.json` | 数据目录，或 Kun 桌面应用 |
| `nowledge-mem` | 拒绝（`ADAPTER_UNSUPPORTED`） | 不写；路径 `remote_llm.json` | 配置目录，或 Nowledge Mem.app |

## T3 Code

源：`t3code.go`（`t3Base` 85、`t3code` 123、`t3App` 201、`t3InstanceJSON`
219、`t3Merged` 298、`t3Capabilities` 352、`t3CodexArgs` 412、
`t3CodexJSON` 429）。

- 路径：`appdir.T3Code`（`internal/appdir/t3code.go`）——`$T3CODE_HOME` 支持
  `~` / `~/...`（相对路径按未设置处理），否则 `~/.t3`；设置文件为
  `userdata/settings.json`。
- 写入 `providerInstances.magpie`：
  `{driver:"claudeAgent", displayName:"magpie", enabled:true,
  environment:[{name,value,sensitive:false}…],
  config:{customModels:[{slug,name}], binaryPath?, homePath?}}`。
  环境变量依次为 `ANTHROPIC_BASE_URL`（gateway 源站，无尾斜杠）、
  `ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_AUTO_MODE_SERVER:"0"`、
  `ENABLE_TOOL_SEARCH:"true"`，全部 `sensitive:false`（与 Go 的
  `t3InstanceJSON` 一致）。
  - `CLAUDE_CODE_AUTO_MODE_SERVER` 是 Go 的 `claudeReviewEnv`
    （`claude.go:366`）：Go 只在“Claude Code 能触达的每个模型都确定会回传
    审阅结果”时不写；本移植没有 catalog 可判（`claudeReviewed`
    `claude.go:398` 读 provider 目录），按 Go 对未知模型的答案写 `"0"`。
  - `ENABLE_TOOL_SEARCH` 是 `claudeSearchEnv`（`claude.go:382`），Go
    对所有模型都写 `"true"`；用户在实例上自己设过则以用户的为准。
- 合并（`t3Merged`）：`displayName`（非空）、`enabled`（布尔）保留用户的；
  `config` 里 Go 不写的键（`autoCompactWindow`、`launchArgs` 等）保留；
  `environment` 里除 `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`/
  `CLAUDE_CODE_AUTO_MODE_SERVER` 之外的条目保留，但
  `agentenv.ClaudeProviders`（Bedrock/Vertex/Foundry/Anthropic AWS/
  Anthropic Google Cloud/Mantle，`agentenv.go:196`）会被丢掉——它们会把
  Magpie 的实例带到别的云。用户设了 `ENABLE_TOOL_SEARCH` 时先删掉我们的
  再追加用户的。`customModels` 永远是 Magpie 的。
- `binaryPath` / `homePath` 从 T3 自己的 Claude 实例
  （`providerInstances.claudeAgent.config.<k>`）取，取不到再退回旧键
  `providers.claudeAgent.<k>`（`t3InstanceJSON`），沿用 Go。
- 未写 `providerInstances.magpie-codex`：它的 `launchArgs` 可以照抄，但它
  指向的模型目录（`magpie-codex-models.json`）由 `internal/codexcat` 渲染，
  每个条目必须带 Codex 自己的 instructions（`base_instructions` 或
  `model_messages.instructions_template`），否则 Codex 会拒绝整份目录
  （`codexcat.go` 的 `Prompt`/`bundled`，33–55 行；`CatalogAt` 212、
  `entriesAt` 398）。这份
  prompt 是嵌在 Go 二进制里的 OpenAI 文本（约 0.5 MB），本仓库不携带，也
  没有 Magpie 的模型目录，写不出合法目录，所以不写；旧 Magpie 留下的
  `magpie-codex` 实例原样不动，断开时整份文件字节还原。取舍与 Zed 移植
  “不带 catalog 就写 Go 的兜底值”同一原则。
- `customModels` 不带 `capabilities`（`t3Capabilities` 352 需要模型的
  efforts）；效果等同 Go 对“既没有 effort 也没有 thinking”的模型：T3 不显示
  Reasoning/Thinking，也不发送 effort。
- 未应用的模型拼写：`provider.ClaudeSpelled`（`internal/provider/claudedash.go:88`）
  与 `claude1MFor`（`claude.go:2994`），两者都需要 Magpie 的 served-model
  列表；选中的 id 原样写入。
- 坏配置先拒：JSON 解析失败、`providerInstances` 不是对象都抛
  `ADAPTER_CONFIG_MALFORMED`，磁盘字节不变；空文件按 Go 的“还没有设置”处理，
  写成新 JSON，断开时还原成空。

## OpenMausBot

源：`openmausbot.go`（`openMausBot` 136、`ombDir` 195、`ombWindowsApp`
205、`ombInstanceJSON` 231、`ombMerged` 289、`ombWire` 418、`ombUnwire`
451；`ombModelID` 108、`ombRouting` 113、`ombFleet` 72）。

- 路径：`$OMB_DATA_DIR`（去掉首尾空白后必须是绝对路径，OpenMausBot 自己
  也按原样使用）否则 `~/.openmausbot`；文件 `config.json`。
- 写入 `instances.magpie`：`{driver:"claudeAgent", displayName:"magpie",
  access:"custom", config:{configDir:<dir>/providers/magpie,
  requireApiKey:true, endpointModels:[<model>], cli?},
  environment:{ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY,
  ANTHROPIC_MODEL}}`。`cli` 取用户自己的第一个（按 id 排序）没有
  `endpointModels` 的 claudeAgent 实例的 `config.cli`（`inheritedCli`）。
- 文件里没有 engines（`instances` 缺失或为空对象）时，把 OpenMausBot 的
  默认 fleet（27 个引擎，`ombFleet`）连同 `magpie` 一起写入——照
  `persistableInstanceConfigs` 的行为，否则只写 `instances.magpie` 会把别的
  引擎全删掉。断开由 journal 还原原字节，fleet 自然消失（等价 `ombUnwire`）。
- 合并（`ombMerged`）：`displayName` 只要有就保留用户的；`environment` 里
  `ombRouting`（BASE_URL/AUTH_TOKEN/API_KEY/CUSTOM_HEADERS/Bedrock/Vertex/
  Foundry）归 Magpie，其余字符串条目保留；`ANTHROPIC_MODEL` 只在仍被列出时
  保留。`config` 内 Go 不写的键（以及 `icon`/`hidden`/`enabled` 等顶层键）
  保留，`endpointModels` 归 Magpie。
- 模型 id 必须匹配 `CLAUDE_MODEL_ID`
  `(?i)^[a-z0-9][a-z0-9._:/-]*(?:\[1m\])?$`；不匹配时 Go 的列表会空，
  `ombInstanceJSON` 返回 nil 并拒绝写，本移植抛 `ADAPTER_MODEL_INVALID`，
  文件不动。
- 差异：`endpointModels` 只有本次连接选中的一个模型（Go 写为 OpenMausBot
  选的全部模型）；id 原样（不做 `ClaudeSpelled`/`[1m]`）；密钥用 runtime 的
  `gateway.key`（Go 用 `agentKeyAt("openmausbot")`）；Go 在非 Windows 上
  OpenMausBot 运行期间拒绝改动（`ombRunning`+`Running` 进程探测），OFM 契约
  没有进程探测，连接始终允许。

## AtomCode

源：`atomcode.go`（`atomcodeIn` 57、`atomcodeTablesAt` 302、
`atomcodeExistingEfforts` 436、`atomcodeSupportedEfforts` 452；
`atomcodeContext` 41）。

- 路径：`$ATOMCODE_HOME`（必须是绝对路径）否则 `~/.atomcode`；文件
  `config.toml`。
- 写入：
  - `[provider_accounts."magpie"]`：`provider="openai-compatible"`、
    `base_url=<gateway>/v1`、`api_key=<key>`（与 `atomcodeTablesAt` 的
    account 表一致）。
  - `[models."magpie/<model>"]`：`account="magpie"`、`model=<model>`、
    `context_window=128000`、`supports_vision=false`；表上已有
    `reasoning_effort` 时保留（`atomcodeExistingEfforts`）。
  - 顶层 `default_provider` 与 `default_model` 都指向 `magpie/<model>`
    （`setDefaults`）。
- Magpie 自己的表先整体删掉再重写（Go 的 `SetTOMLTablesMatching`）：旧
  `[models."magpie/…"]` 和 account 表里的旧键不会留在旁边；用户的
  account/model 表逐字保留，靠 `parseToml` 的表路径识别。
- 差异：没有 catalog，所以不写 `max_tokens`、`reasoning_effort_levels`、
  `supports_vision=true`（Go 对未知窗口的模型也不写 `max_tokens`）；
  表头写成 `[provider_accounts.magpie]`（bare key）而不是
  `[provider_accounts."magpie"]`，TOML 语义相同；密钥用 `gateway.key`
  （Go 用 `agentKey`）。
- 坏配置先拒：`readConfig(...,'toml')` 在第一次写之前解析，任何解析失败都
  抛 `ADAPTER_CONFIG_MALFORMED`，字节不变。

## OpenHanako

源：`hanako.go`（`hanakoHome` 61、`hanako` 75、`hanakoAgent` 192、
`hanakoProvider` 235、`hanakoPlugin` 245、`hanakoSealed` 281、
`hanakoSave` 318、`hanakoRemove` 353、`hanakoSavePlugin` 399、
`hanakoDeleted` 414、`hanakoChat` 425）。

- 路径：`$HANA_HOME`（`~`/`~/...` 解析，否则绝对路径）否则 `~/.hanako`；
  catalog 为 `provider-catalog.json`。agent 取 `user/preferences.json` 的
  `primaryAgent`（有 `agents/<id>/config.yaml` 才认），否则 `agents/` 下按
  名字排序的第一个有配置的。
- 写入 catalog 的 `providers.magpie`：
  `{display_name:"magpie", base_url:<gateway>/v1, api:"openai-completions",
  api_key:<key>, models:[{id,name,image:false,reasoning:false}]}`；catalog
  为空时先按 Go 的 `{"catalogVersion": 2, "providers": {}}` 起头。
  `meta.deletedProviders` 里如果有 `magpie` 就删掉它（否则 OpenHanako
  启动时会从 models.json 把它带回来）。
- `agents/<id>/config.yaml` 写 `models.chat = {id:<model>, provider:magpie}`。
  这是本 adapter 内的“块映射”编辑器：只改 `models.chat` 这几行，保留注释、
  其它键和 CRLF；对 tab 缩进、锚点/别名/标签、多文档、`models` 是 flow
  映射的写法拒绝（`ADAPTER_UNSUPPORTED`），写好后再读回校验才落盘。
- sealed catalog（内容以 `HANA-SECRET-` 开头）永不写：只更新
  `provider-plugins/magpie/providers/magpie.json` 的 `displayName`、
  `defaultBaseUrl`、`defaultApi`、`models`（密钥留在 sealed catalog 里），
  与 `hanakoSavePlugin` 相同；没有这个插件文件时抛
  `ADAPTER_UNSUPPORTED`（只有运行中的 OpenHanako 能加）。
- 普通 catalog 写入后，`provider-plugins/magpie/` 整个移除（老 Magpie 或
  OpenHanako 迁过去的旧定义会与新模型并存）；移除前逐个文件快照并作为
  entries 返回，断开时按字节重建。用户的其它插件目录不动。
- 没有 agent 时抛 `ADAPTER_TARGET_MISSING`（Go 的 “OpenHanako has no agent
  yet”），不写 catalog。
- 差异：models 不带 catalog 的 `context`/`maxOutput`/`image:true`/
  `reasoning:true`/`xhigh`（Go 对未知行的条目也就是 id/name/image:false/
  reasoning:false）；密钥用 `gateway.key`（Go 用 `agentKey("hanako")`）；
  OpenHanako 的本地 API（`PUT /api/config`、`PUT /api/agents/:id/config`、
  `GET /api/models`）没有使用——adapter 契约是同步的，等不到它 reload
  模型，运行中与关闭时都走文件；`models` 是 flow 映射时拒绝而不是整体重写。

## Avibe（拒绝）

源：`avibe.go`（`avibe` 63、`avibeHome` 172、`avibeOurs` 202、
`avibeAt` 277、`avibeClient.create` 387）。已移植检测与路径：`$AVIBE_HOME`
（`~` 解析/绝对路径）→ `~/.avibe` → 存在 `~/.vibe_remote` 时用它（3.0 之前
的 home，`paths.py`）；配置在 `config/config.json`。`apply` 抛
`ADAPTER_UNSUPPORTED`。

证据：

- 源码头注释（`avibe.go` 24–29）明确写：source 不能手写进 `config.json`，
  “each is checked whole, its key lives in the Model Hub's store under a
  credential_ref, and Avibe adds it to its agents' route chains as it is
  added”。
- Go 只能通过运行中的 Avibe 内部 API 改：`POST /internal/model-hub`
  `{"operation":"create_source"|"delete_source"|"refresh_source"}`，走
  `state/dispatch.sock`（POSIX）或 Windows 的
  `runtime/control-ipc/endpoint.json`（loopback 端口 + bearer token），
  见 `avibeAt` 277 与 `create` 387；source id 还要 stash 起来供断开时删除。
- 本 runtime 的 `apply` 是同步的（返回即结束，不等待 promise），journal 只
  还原文件，没有 stash；用 Node 的异步 HTTP/socket 无法在 `apply` 内完成
  创建，也无法在 disconnect 时删除 source。写文件则既没有 sealed key 也没有
  route chain，等于 Go 判定“不可能”的状态。

## Kun（拒绝）

源：`kun.go`（`kunDataDir` 69、`kunRead` 126、`kun` 196、
`kunClient.connect` 535、`kunClient.remove` 567）。已移植检测与路径：
`$KUN_DATA_DIR`（绝对路径）否则 `~/.kun/data`；registry
`model-connections.v2.json`；检测为数据目录或 Kun 桌面应用（macOS
`Kun.app`、Windows `%LOCALAPPDATA%\Programs\Kun\Kun.exe`、Linux
`/opt/Kun`）。`apply` 抛 `ADAPTER_UNSUPPORTED`。

证据：

- 源码头注释（`kun.go` 9–12）：registry 是权威，桌面端 `kun-settings.json`
  与 runtime 的 snapshot 只是投影，“a connection's key lives in Kun's
  protected credential store under a reference, so a connection can't be
  written into a file by hand”。
- Go 的写入全部走运行中 runtime 的 admin API（`runtime.json` 的 `baseUrl`
  + `runtimeToken`）：`POST /v1/model-connections/connect`、
  `PATCH /v1/model-connections/:id`、`POST /v1/model-connections/select`、
  `DELETE /v1/model-connections/:id`，默认 provider 是 Magpie 时还要走
  `provider-config/transactions/preview|commit`（`remove` 567）。
- 同步 `apply` + 只有文件 journal，没有 stash（连接 id、原默认 provider），
  无法创建也无法在断开时删除；写 registry 则缺 credential 引用，Kun 读不了。

## Nowledge Mem（拒绝）

源：`nowledgemem.go`（`memConfigDir` 74、`memRead` 143、`nowledgeMem` 155、
`memBody` 342、`memClient` 435）。已移植检测与路径：
`$NMEM_APP_CONFIG_DIR`（绝对路径）否则 macOS
`~/Library/Application Support/co.nowledge.mem.desktop`、Windows
`%APPDATA%\co.nowledge.mem.desktop`（APPDATA 必须是绝对路径，否则
`~/AppData/Roaming/...`）、Linux `$XDG_CONFIG_HOME`/`~/.config` 下的
`co.nowledge.mem.desktop`；文件 `remote_llm.json`。`apply` 抛
`ADAPTER_UNSUPPORTED`。

证据：

- 源码头注释（`nowledgemem.go` 12–16）：每个 key 在文件里加密
  （`api_key_enc`、`api_key_nonce`），“so the file is never written by
  magpie”。
- 变更只能走 Mem 后台 `127.0.0.1:14242` 的 HTTP API（`$NMEM_API_URL`）：
  `GET/POST /remote-llm/config`、`POST /remote-llm/activate`、
  `POST /remote-llm/provider/remove`、`POST /remote-llm/enabled`；
  `POST /remote-llm/config` 每次都把 provider 设为 active，left-out 的
  `temperature/max_tokens/timeout` 会回到 0.7/8192/60（`memBody` 342），
  所以每次都要整组重发，且需要 stash Mem 原来的 active provider / enabled /
  用户自己的 `magpie`。
- 同步 `apply` 没有 HTTP 客户端，journal 只还原文件，没有 stash；手写
  `remote_llm.json` 还得伪造加密字段，Mem 读不了。

## 未移植 / 无法等价的能力

| 能力 | 处理 | 原因 |
| --- | --- | --- |
| Magpie catalog（窗口、输出上限、图片、efforts、1M 标记、Claude 拼写） | 写 Go 对未知模型的兜底值或省略 | 本仓库不携带 catalog |
| Magpie per-agent token（`agentKey`） | 统一用 `gateway.key` | OFM runtime 只下发一个 key |
| `Sync` / `Check` / `Notice` / stash | 无 | adapter 契约里没有这些钩子；断开靠 journal |
| T3 Code 的 `magpie-codex` 实例与目录 | 不写，旧的不动 | codexcat 目录需要 Codex 自己的 instructions，本仓库没有 |
| T3 Code 的 Reasoning/Thinking 选择器 | 不写 `capabilities` | 需要 catalog 的 efforts |
| OpenMausBot 运行中拒绝改动 | 不实现 | 需要进程探测，契约里没有 |
| OpenMausBot 的模型列表重写（`KeepOpenMausBotListed`） | 无 | 没有后台巡检 |
| Avibe / Kun / Nowledge Mem 的运行时 API | `ADAPTER_UNSUPPORTED` | 同步 apply + 无 stash + 只有文件 journal（见各节证据） |
| OpenHanako 的本地 API（PUT /api/config 等） | 走文件 | 同步 apply 等不到模型 reload |
| OpenHanako sealed catalog 的增删 | 有插件文件时只更新插件；没有则拒绝 | 密钥 sealed，只有 OpenHanako 能写 |

## 测试

新增 `tests/t3code.test.mjs`（7）、`tests/openmausbot.test.mjs`（7）、
`tests/atomcode.test.mjs`（4）、`tests/hanako.test.mjs`（9）、
`tests/avibe.test.mjs`（2）、`tests/kun.test.mjs`（2）、
`tests/nowledge-mem.test.mjs`（2），共 33 个用例，覆盖：

- connect 的精确字段（T3 的实例/环境/合并、OpenMausBot 的 engine 与默认
  fleet、AtomCode 的 account/model 表与默认值、OpenHanako 的 catalog 与
  `models.chat`）；
- disconnect 后逐字节等于原文件，connect 新建的文件消失，被移除的
  OpenHanako 插件文件按字节重建；
- 坏配置（settings.json、config.json、config.toml、provider-catalog.json）
  字节不变且不产生其它写入；T3/OMB 的空文件按“还没有配置”处理；
- 用户未知键保留（T3 的 `accentColor`/`launchArgs`/环境、OMB 的
  `icon`/`hidden`/`config.note`、AtomCode 的 `AtomGit` 表、OpenHanako 的
  其它 provider/capabilities/注释）；
- 规则性行为：T3 丢掉 Bedrock 开关、用户的 `ENABLE_TOOL_SEARCH` 覆盖
  Magpie 的；OMB 的 `CLAUDE_MODEL_ID` 拒绝与 fleet 保留；AtomCode 的旧
  magpie 表被替换、`reasoning_effort` 保留；OpenHanako 的 sealed catalog
  与无 agent 拒绝、CRLF/无尾换行；
- 三个拒绝项的路径/检测，以及 `apply` 不动文件。

运行：

```
node --test "packages/standalone/agent-adapters/tests/*.test.mjs"
```

本轮 33 个用例全绿；全目录重跑 439 个用例 0 失败（首跑时 `openbot`/
`vscode` 出现过并行写入导致的 EPERM/占位符抖动，重跑通过，与本轮文件无关）。
