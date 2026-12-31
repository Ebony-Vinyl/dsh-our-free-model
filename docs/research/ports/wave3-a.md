# Wave 3-A 移植报告：kigi / grokApp / zcode / pencil / paseo / openPencil / openBot

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。
目标：`packages/standalone/agent-adapters/`。本轮只新增
`adapters/{kigi,grokapp,zcode,pencil,paseo,openpencil,openbot}.mjs`、
`tests/{kigi,grokapp,zcode,pencil,paseo,openpencil,openbot}.test.mjs`
和本报告；未修改 registry、runtime、helpers、UI。七个客户端都有可写的
本地配置文件或安全的 keyless 通道，因此没有 `ADAPTER_UNSUPPORTED`。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| kigi | 已实现（无 catalog 的子集） | `$KIGI_SHARE_DIR/config.toml`（绝对路径），否则 `~/.kigi/config.toml` | 配置文件 / `~/.kigi` 目录（`agentDir`） |
| grok-app | 已实现（无 catalog 的子集） | `$GROK_APP_HOME/agent-home/config.toml`，否则 App 数据目录 | App 数据目录 |
| zcode | 已实现（无 catalog 的子集，双文件） | `<data>/.zcode/v2/config.json`、`provider_config.json` | `config.json` / `.zcode` 目录 |
| pencil | 已实现（无 catalog 的子集） | `~/.pencil/models.json` | `~/.pencil` / macOS `Pencil.app`、`pen.dev.app` |
| paseo | 已实现（只列模型，无 endpoint 字段） | `$PASEO_HOME/config.json`，否则 `~/.paseo/config.json` | `~/.paseo` 目录 |
| openpencil | 已实现（无 catalog 的子集） | `<config_dir>/openpencil/settings.json` | 配置目录 / `~/.openpencil` / app |
| openbot | 已实现（无 catalog 的子集，keyless） | `<userData>/openbot-custom-providers-v1.json` | userData 目录 / app |

所有适配器：先读并校验所有目标文件，再取快照；坏 JSON/TOML 在第一次写入前
以 `ADAPTER_CONFIG_MALFORMED` / `ADAPTER_CONFIG_SCHEMA` /
`ADAPTER_CONFIG_UNSUPPORTED` 拒绝，文件保持原字节；未知键保留；断开由
runtime 的 journal 快照按原字节恢复（connect 新建的文件被删除）。密钥只写
客户端配置或 0600 的 journal，不进入日志与错误文本。

## kigi

- 证据：`kigi.go` 的 `kigi()`、`kigiIn()`、`kigiKind`，以及被它复用的
  `grok.go` `grokLikeIn()`、`grokModelTable`、`grokTable` 形状。
- 路径：`KIGI_SHARE_DIR` 只在是绝对路径时生效（Go 的 `place.getenv` 不读
  相对路径），否则 `~/.kigi`。
- 写入：`[model."magpie/<provider>/<model>"]` 写入 `model`、`name`、
  `base_url = <gateway>/v1`、`api_key`、`api_backend = "chat_completions"`；
  `[models] default = "magpie/<provider>/<model>"`；`[features] campaigns = false`
  （与 `grokLikeIn` 的 `ownDefault` 一致，避免远程 campaign 覆盖默认模型）。
- 保留：用户自己的 `[model.*]` 表、注释、magpie 表里用户加的
  `context_window` / `auto_compact_threshold_percent` / `name`。
- 未移植：catalog 的 `context_window`、`auto_compact_threshold_percent`、
  `reasoning_efforts`，以及 `kigiOwnOptions`（模型选择器属于 UI/catalog）。
  没有窗口时 Kigi 用自己的 85% 压缩规则。

## grok-app

- 证据：`grokapp.go` 的 `grokApp()`、`grokAppDir()`、`grokAppRead()`、
  `wire()`、`grokAppWant()`。
- 路径：`GROK_APP_HOME`（trim 后非空），否则按 `grokAppDir` 的
  `directories` 规则：macOS `~/Library/Application Support/com.grokapp.grok-app`、
  Windows `%APPDATA%\grokapp\grok-app\data`、Linux `$XDG_DATA_HOME/grok-app`；
  再按 App 的 fallback 目录（`~/.grok-app`、`%APPDATA%\grok-app`）找已存在的
  一个，否则用默认。
- 写入：只写 `[model.magpie]` channel：`model`、`base_url`、`name = "magpie"`、
  `api_key`、`api_backend = "chat_completions"`、`app_provider_mode = "generic"`、
  `app_models`（JSON 字符串，选中模型一项）、`app_efforts = "[]"`、
  `supports_reasoning_effort = false`（bare bool）。
- **不写 `[models] default`**：这个键是 App 的 route，Go 也刻意不把它设成
  magpie；用户要在 Settings › Account 里按 Use。
- 保留：用户自己的 channel、`[models]` 其它键、注释，以及 channel 里 magpie
  不拥有的未知键。`context_window` / `app_supports_vision` 删除：本移植没有
  catalog 的窗口与图片能力，写一个猜测值会让 App 误判。
- 未移植：catalog 的 `app_models` 全量列表、每个模型的 contextWindow /
  supportsVision / efforts，以及 `releaseRoute`（旧 magpie 把 route 设成
  magpie 时的一次性恢复）和 route stash。连接语义下 route 始终不动。

## zcode

- 证据：`zcode.go` 的 `zcode()`、`zcodeProviderJSON()`、`zcodeRules()`、
  `zcodeFormat()`、`zcodeRuleFormat()`、`zcodeKept()`、`onAnotherMachine()`；
  路径来自 `internal/appdir/zcode.go` 的 `ZCodeHomeOn()`、`ZCodeDataIn()`。
- 路径：ZCode 读取的 home 在 Windows 上优先 `$HOME`（必须是 rooted，且传入
  home 等于 `USERPROFILE`），否则用给定 home；`setting.json` 的
  `dataBaseDir` 是绝对路径时，`.zcode` 数据目录随之移动。两处都与 Go 一致。
- 写入两个文件：
  - `config.json` 的 `provider.magpie`：`name`、`kind`（由格式映射）、
    `enabled`（用户关掉则保持 false）、`source = "custom"`、
    `options.apiKey` / `options.baseURL`、`models.<model>`。
  - `provider_config.json`：`schemaVersion`（缺省/ null 时写 1）、
    `providerConfigRules.providerRules` 中的 magpie 规则（原位替换）、
    `modelConfigRules.providerModelRules`。
- 格式：`anthropic-messages` / `openai-chat-completions` / `openai-responses`
  三种；从 `config.json` 的 `kind` 或 `provider_config.json` 的 `api.type`
  读取，两个都有且不同时较新的文件胜出，缺省为 Anthropic Messages。地址、
  key、格式与模型列表始终是 magpie 的；`providerName`、`logo`、
  `visibility`、`api.headers`、`access.apiKeyManagementUrl` 等用户设置保留。
- 手工规则：用户在 ZCode 里给选中模型建了 `manualProviderModelRules` 时，
  不再写同模型的 `providerModelRules`，与 Go 的 `byHand` 一致。
- 双文件原子性：两个文件都读、都校验、都算好文本后才取快照并写入；第二个
  写入失败时按快照回滚两个文件。
- 未移植：catalog 的窗口（用 Go 的 `unknownWindow(200000)`）、输出上限
  （不写，ZCode 用自己的 32000）、reasoning levels / `optionSpecs`、
  `supportsNativeWebSearch`（需要 Go 的 stash 判断“用户是否在 ZCode 里取消
  勾选”，本 runtime 没有 stash）、NAS/远程地址保留（`zcodeKept` /
  `onAnotherMachine`；connect 本来就写本机 gateway）。
- 安全门：`schemaVersion` 存在且不是 1（也不是 null）时拒绝
  `ADAPTER_CONFIG_UNSUPPORTED`，不往未知 schema 里塞规则。

## pencil

- 证据：`pencil.go` 的 `pencil()`、`pencilProviderJSON()`、
  `pencilApp()`，以及被它调用的 `agents.go` `piModelJSON()`。
- 路径：`~/.pencil/models.json`。
- 写入：`providers.magpie = { name, baseUrl: <gateway>/v1,
  api: "openai-completions", apiKey, models: [...] }`；每个模型带 Pencil
  自己会写的字段：`id`、`name`、`reasoning`、`input`、`cost`、
  `contextWindow`、`maxTokens`、`compat`。
- 没有 catalog 时按 Go 对未知模型的默认值写：`reasoning: false`、
  `input: ["text"]`、`contextWindow: 128000`、`maxTokens: 16384`、
  四项 cost 为 0、`compat: {}`。
- 保留：用户的其它 provider、Pencil 的顶层键；重连只替换 `providers.magpie`。
- 未移植：catalog 的图片输入、窗口、输出、价格与 thinking levels；
  `reasoning` 因此是 false。

## paseo

- 证据：`paseo.go` 的 `paseo()`、`paseoModels()`、`paseoWrite()`、
  `paseoList()`、`paseoOurs()`。
- 路径：`PASEO_HOME`，否则 `~/.paseo`；文件 `config.json`。
- 写入：`agents.providers.claude.additionalModels` 中追加
  `{ id: <ClaudeSpelled(model)>, label: <model>, description: "via magpie" }`。
  用户自己的条目保持原位并排在前面；magpie 的旧条目（description 为
  `via magpie` 或以 ` · via magpie` 结尾）先被替换，重连不叠加。id 已被用户
  自己列出时不重复追加。
- Paseo 不写 endpoint，也不需要 key：它只把模型 id 交给 Claude Code，真正的
  接线在 Claude Code 的 settings.json。因此适配器不伪造地址。
- 保留：`daemon`、`agents` 下的其它 provider、`env` 等所有其它键。
- 与 Go 的差异：`additionalModels` 存在但不是数组时 Go 会静默不写（
  `paseoList` 返回 ok=false），这里按 OFM 的坏配置规则拒绝
  `ADAPTER_CONFIG_SCHEMA`，避免“连接成功但什么都没写”。catalog 的 label 与
  `[1m]` 标记没有移植；label 用模型 id。

## openpencil

- 证据：`openpencil.go` 的 `openPencil()`、`openPencilDirOn()`、
  `openPencilEntry()`、`openPencilAgents()`、`openPencilWire()`。
- 路径：`dirs::config_dir()/openpencil/settings.json`：macOS
  `~/Library/Application Support/openpencil`、Windows
  `%APPDATA%\openpencil`、Linux `$XDG_CONFIG_HOME/openpencil`（否则
  `~/.config/openpencil`）。
- 检测：配置目录、`~/.openpencil`、macOS `OpenPencil.app`、Windows
  `%ProgramFiles%\OpenPencil\openpencil-desktop.exe`。
- 写入：`builtin_agents` 中 id 为 `magpie` 的条目：
  `preset: "custom"`、`display_name`（用户改过则保留）、`kind:
  "openai-compat"`、`api_key`、`model`、`base_url: <gateway>/v1`、
  `enabled`（用户关掉则保留 false）。只有一个模型时只写 `model`，不写
  `models`（OpenPencil 只在两个以上时写列表，v0.8.4 也只读 `model`）。
- 文件不存在时写 `{"version":1,"builtin_agents":[...]}`；`version` 存在且
  不是 1 时拒绝 `ADAPTER_CONFIG_UNSUPPORTED`（OpenPencil 会忽略整个文件，
  写进去只会“连接成功但客户端不读”）。
- 保留：所有其它设置、其它 agent、ACP agent、recent files、`chat_model`。
- 未移植：catalog 的多模型列表；OpenPencil 运行时的写入拒绝（Go 在
  非 Windows 用进程名判断，Node 适配器没有进程探测；Go 在 Windows 本身也
  只给 notice，不拒绝）。

## openbot

- 证据：`openbot.go` 的 `openBot()`、`openBotDirOn()`、`openBotEntry()`、
  `openBotProviders()`、`openBotWire()`、`openBotModelID`（
  `isAgentModel`）。
- 路径：Electron userData：macOS `~/Library/Application Support/OpenBot`、
  Windows `%APPDATA%\OpenBot`、Linux `$XDG_CONFIG_HOME/OpenBot`；文件
  `openbot-custom-providers-v1.json`。
- 写入：`providers` 中 id 为 `magpie` 的条目：
  `baseUrl: <gateway>/agent/openbot/v1`（keyless，路径让 gateway 把请求算作
  OpenBot 的）、`models: [{ id, name }]`、`secret: null`。用户给 magpie
  条目设的 `name`、`harness`、字符串 `secret` 保留。
- 模型 id 先按 Go 的 `isAgentModel` 过滤：`^[A-Za-z0-9._:/\[\],=-]+$`、
  id ≤128、`magpie/<id>` ≤160；不合格的 id 不写入（OpenBot 的列表解码
  fail-closed，写一个坏 id 会清空整个列表）。
- 文件不存在时写 `{"version":1,"providers":[...]}`；`version` 不是 1、
  `providers` 缺失或不是数组时拒绝，文件保持原字节。
- 未移植：catalog 的 contextWindow（未知就不写）；MCP 服务器的 SQLite
  存储（本适配器本来就不需要写 MCP）。

## 测试

`node --test packages/standalone/agent-adapters/tests/{kigi,grokapp,zcode,
pencil,paseo,openpencil,openbot}.test.mjs`：37/37 通过。每个适配器覆盖：
新文件 connect 的精确字段、已有用户键/注释保留、断开按字节恢复
（新建文件删除）、坏配置拒绝且字节不变；另有各自的环境变量/平台路径、
检测证据、ZCode 双文件格式与手工规则、OpenBot 模型过滤、Paseo 重连
不叠加、OpenPencil 版本门等用例。

全量 `node --test packages/standalone/agent-adapters/tests/*.test.mjs` 在本机
为 431 通过、2 失败、1 跳过；两个失败都在既有的 `obsidian.test.mjs`
（Copilot 模型 id 断言），与本轮新增文件无关，未改动。

## 未支持项汇总

本轮没有整客户端 `ADAPTER_UNSUPPORTED`。所有“少写”的部分都来自同一个
原因：OFM adapter 的 `ctx` 不带 Magpie 的 catalog（窗口、输出、图片、
reasoning levels）和 stash。适配器选择不伪造这些值，让客户端用自己的默认，
并在上面的逐项说明里标出。需要 catalog 的 UI 模型列表（Kigi/Grok App/
ZCode/OpenPencil 的全量模型 picker）也不在本轮文件适配器范围内。
