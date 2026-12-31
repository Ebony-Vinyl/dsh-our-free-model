# Wave 3-B 移植报告：craftAgents / obsidian / tuanjieCowork / newMax / liveAgent / raycast / kiroCrew

上游：Magpie `internal/agent`，pinned revision `3bf298e7`（MIT）。
工作树：`.ofm-work/wt-magpie-cut`。本轮只新增本批文件，未改 `registry.mjs`、
`runtime.mjs`、`helpers.mjs` 与 UI；两仓均未执行任何 git 操作，未联网。

逐文件对照：`craftagents.go`、`obsidian.go`、`tuanjiecowork.go`、`newmax.go`、
`liveagent.go`、`raycast.go`、`kirocrew.go`，以及它们调用的
`gateway.AgentURL` / `AgentPath`（`internal/gateway/agentpath.go`）、
`agentKeyAt` / `keyHolds`（`gatewaykey.go`）、`sameGateway`（`agents.go:1424`）、
`sharedModels`（`route.go:278`）、`desktopApp` / `macBundle` / `HasApp`
（`desktopapp.go`）、`stash` / `unstash`（`stash.go`）、`edit.SetJSON` /
`DelJSON` / `PatchJSON` / `Remove`（`internal/edit`）、
`sessions.LiveAgentDirIn`（`internal/sessions/liveagent.go:61`）、
`sessions.OpenUntouched`（`internal/sessions/cursor.go:195`）。

## 一览

| id | 上游 | 状态 | 写入文件 | 适配器 / 测试 |
| --- | --- | --- | --- | --- |
| `craft-agents` | `craftagents.go` | 已移植 | `config.json`（`llmConnections` + `defaultLlmConnection`） | `adapters/craft-agents.mjs` / `tests/craft-agents.test.mjs` |
| `obsidian` | `obsidian.go` | 已移植（每个 vault 一份） | `<vault>/.obsidian/plugins/copilot/data.json` × N | `adapters/obsidian.mjs` / `tests/obsidian.test.mjs` |
| `tuanjie-cowork` | `tuanjiecowork.go` | 已移植 | `~/.codely/settings.json` | `adapters/tuanjie-cowork.mjs` / `tests/tuanjie-cowork.test.mjs` |
| `newmax` | `newmax.go` | 已移植（SQLite） | `newmax.db` 的 `settings.app` 行 | `adapters/newmax.mjs` / `tests/newmax.test.mjs` |
| `liveagent` | `liveagent.go` | 已移植 | `config.json`（JSONC，`providers.magpie` 与默认选择） | `adapters/liveagent.mjs` / `tests/liveagent.test.mjs` |
| `raycast` | `raycast.go` | 已移植（YAML 行编辑） | `~/.config/raycast/ai/providers.yaml` | `adapters/raycast.mjs` / `tests/raycast.test.mjs` |
| `kirocrew` | `kirocrew.go` | `ADAPTER_UNSUPPORTED`（无 provider 字段，且缺跨适配器状态） | 不写 | `adapters/kirocrew.mjs` / `tests/kirocrew.test.mjs` |

## 共同约定

- **坏配置先拒**：每个适配器先把全部目标文件读出来、验完，再动第一个字节。
  语法错误抛 `ADAPTER_CONFIG_MALFORMED`；schema 冲突（`llmConnections` 不是数组、
  `providers` 不是对象/列表、`providerOrder` 不是字符串列表等）抛
  `ADAPTER_CONFIG_SCHEMA` 或 `CONFIG_SCHEMA_CONFLICT`；客户端还没建配置的
  （Craft 的 config.json、Tuanjie 的 settings.json 为空、NewMax 的 db、
  Obsidian 没有带 Copilot 的 vault）抛本轮新增的 `ADAPTER_CONFIG_MISSING`，
  消息说清要先打开哪个应用。
- **字节级恢复**：第一次写入前对每个文件 `snapshotFile`，`apply` 返回
  `[{ file, format, before }]`；disconnect 由 runtime 反向 `restoreFile` 还原
  原始字节，连接时新建的文件在恢复时删除。多文件批次（Obsidian 的多个 vault、
  NewMax 的 db 及已存在的 `-wal`）在任何一次写入失败时，把已经写过的文件按
  快照写回，不留半接线状态。
- **保留未知键**：编辑走 `editConfig` 的文本级改写，只动 magpie 自己的键；
  用户写在 magpie 条目里的键（Craft 的 `name`、Cowork 的 `roles`、NewMax 的
  `capabilities`、LiveAgent 的 `requestFormat`、Raycast 的
  `include_user_email` / `description`）在重连后仍在。
- **没有模型目录**：`ctx` 只有 `model` 与 `gateway`，没有 Magpie 的 catalog。
  所有“模型数组”只写选中的那一个（Obsidian 的 configuredModels、NewMax 的
  models/enabledModels、LiveAgent 的 models、Raycast 的 models、Craft 的
  models），模型自身属性（窗口、输出上限、images、thinking levels）不写或取
  上游对未知模型的兜底，不为未知模型编造能力。
- **密钥**：只写进客户端配置文件或 0600 的 journal，不进入日志和错误文本。
  Go 用 `agentKeyAt(id, gw)`（`gateway.TokenFor`）给 NewMax、LiveAgent、
  Raycast 写按客户端命名的密钥；本运行时只提供共享的 `ctx.gateway.key`
  （与已合入的 `pi.mjs`、qoder 一致），网关会把它们的请求计为匿名。
- **检测**：复刻 Go 的证据链——配置文件、配置目录、PATH 上的命令、应用包；
  Go 明确不看“裸目录”的一律不看（例如 `~/.kiro` 是 Kiro/kiro-cli 的，
  不当作 Kiro Crew）。PATH 按 `PATHEXT` 展开，但没有 Go 的
  `proc.FindTool`（注册表 PATH、npm/bun/mise 目录）。
- **没有 Sync**：本运行时只有 connect/disconnect，Go 的 `Sync`（把配置拉回
  magpie 想要的样子）没有对应入口；因此依赖 Sync 的“跨轮记忆”
  （LiveAgent 的 `kept`、Obsidian 的 default 暂存）都不需要，断开由快照还原。

## craft-agents（Craft Agents）

- **路径**（`craftDir`）：`$CRAFT_CONFIG_DIR` 整个值（Go 的 `at.getenv` 同样
  不展开 `~`），否则 `~/.craft-agent`；文件 `config.json`。
- **检测**：配置目录存在，或安装了桌面应用——macOS 读 `/Applications` 与
  `~/Applications` 的 `Craft Agents.app` 的 `CFBundleIdentifier`
  （`com.lukilabs.craft-agent`，读不到 ID 时按名字认），Windows 认
  `%LOCALAPPDATA%\Programs\@craft-agentelectron\Craft Agents.exe`
  （electron-builder 把包名里的 `/` 去掉，见 desktopapp.go 注释）；
  installer 注册的 guid 键（HKCU\Software\61dc82ee-…）未读。
- **写入**：`llmConnections` = 用户连接原样 + magpie 的连接（放在最后），
  `defaultLlmConnection = "magpie"`。magpie 的连接：`slug`/`providerType`
  `pi_compat`、`authType` `none`（Craft 自己对本机无密钥端点的写法，其 Pi 随后
  发占位密钥 `not-needed`）、`baseUrl` 为网关 **`/agent/craft-agents/v1`**
  （Craft 的 Pi 不带自己的 User-Agent，路径给网关认客户端用）、
  `customEndpoint.api = "openai-completions"`、`models = [选中的模型]`、
  `defaultModel`、`modelSelectionMode = "userDefined3Tier"`、`createdAt`
  毫秒时间戳。已存在的那条连接里用户改的 `name` 与其它键保留，
  `piAuthProvider` 删掉（与 Go 一致）。
- **拒绝**：config.json 不存在或为空 → `ADAPTER_CONFIG_MISSING`（Craft 没跑过，
  magpie 造一个它也不会加载）；不是对象或没有 `workspaces` 数组 →
  `ADAPTER_CONFIG_SCHEMA`（Craft 不加载）。
- **限制**：`llmConnections` 不是数组时拒绝（Go 的 `gjson.Array()` 会当空表直接
  覆盖，这里选择先拒）；数组整体重排缩进（值不变，用户对象内部的排版不保留）。

## obsidian（Obsidian + Copilot for Obsidian）

- **路径**：`obsidian.json` 所在目录按系统取——macOS
  `~/Library/Application Support/obsidian`、Windows `%APPDATA%\obsidian`、
  Linux `$XDG_CONFIG_HOME/obsidian` 与 Flatpak/Snap 的配置目录
  （`obsidianDirsOn`）。vault 列表是该文件 `vaults` 里仍然存在的目录，
  按 id 排序、去重。写入的是每个 vault 的
  `.obsidian/plugins/copilot/data.json`。
- **检测**：某个 vault 装了 Copilot（`manifest.json` 是文件）或已经写着
  magpie 的 provider；只有 Obsidian 或它的配置目录不算（`obsidian.go` 明确说
  没有 AI 的 Obsidian 本身不可用）。
- **写入**：Copilot 4 的结构——`providers.magpie`：
  `{providerId, providerType:"openai-compatible", displayName, baseUrl:
  <gateway>/agent/obsidian/v1, enableCors:false, apiKeyKeychainId:null,
  requiresApiKey:false, origin:{kind:"byok"}, addedAt}`（无密钥端点是 Copilot
  自己的 keyless custom endpoint，请求不带 Authorization；路径让网关认
  Obsidian，窗口发的是浏览器的 User-Agent）；`configuredModels` 保留用户的
  条目，追加 magpie 的模型——id 是
  `uuid5(uuid5(URL 命名空间, "https://usemagpie.ai/obsidian/copilot"),
  "magpie/<model>")`（与 Go 的 `uuid.NewHash` 同值，已用 Python `uuid5`
  核对：`relay/glm-4.6` → `1f51e798-84ac-5e96-a808-d47e4959b79d`），
  `info` 只有 id/displayName/modalities，不写 limits/reasoning（没有 catalog）；
  每个 backend 的 `enabledModels` 中 magpie 旧模型的 id 随其消失，chat 里补上
  新模型；`backends.chat` 没有时补一条；magpie 的 provider 是新的时候
  `defaultModelKey` 指向它（Go 的 `first` 分支）。
- **拒绝**：Copilot 3（manifest 的 major 小于 4）→ `ADAPTER_UNSUPPORTED`
  （Go 也拒绝并提示升级）；data.json 不是对象、`providers`/`backends`
  不是对象、`configuredModels`/`enabledModels` 不是列表 →
  `ADAPTER_CONFIG_SCHEMA`；用户自己建的同名 magpie provider（baseUrl 不是
  magpie 的 Obsidian 路由）→ `ADAPTER_CONFIG_CONFLICT`（Go 同样不碰）；
  一个带 Copilot 的 vault 都没有 → `ADAPTER_CONFIG_MISSING`。
- **限制**：一幅 vault 只写一个模型，所以重连换模型时，上次 magpie 写的那条
  随它的位置移除（Go 写整个 catalog，旧模型若还在目录里就仍在）；Go 把
  Copilot 原来的 default 暂存再恢复，本移植靠 journal 的字节还原；manifest 的
  版本只读 major。
- **测试**：两个 vault 同时接线、第二个 vault 新建/断开删除、用户 provider 与
  模型保留、首连 default 改向、重连保留 displayName/addedAt、自己的 magpie
  provider 被拒且两个 vault 都不动、Copilot 3 与坏 JSON/错误 schema 不改字节、
  没有 Copilot 的 vault 拒绝、四个平台的目录与 vault 去重。

## tuanjie-cowork（Tuanjie Cowork）

- **路径**：`~/.codely/settings.json`（Cowork 的 core 在 `homedir/.codely`）。
- **检测**：`~/.codely` 目录存在，或 macOS 的 `Tuanjie Cowork.app`；
  Windows 的 Tauri 安装目录不在 `%LOCALAPPDATA%\Programs`，Go 也只认
  `~/.codely`。
- **写入**：`customModelProviders` = 用户的 + magpie 的
  `{id:"magpie", baseUrl:<gateway>/v1, apiKey:<gateway key>, authType:"openai",
  name:"magpie"}`；`customModels` = 用户的 + magpie 的
  `{id:"magpie", providerId:"magpie", model:<model>, displayName, wireApi:"chat",
  supportsMultimodal:false, roles:["model"]}`。Cowork 用 provider 的 baseUrl 与
  apiKey 作为会话的 `OPENAI_BASE_URL`/`OPENAI_API_KEY`，模型 id 是它在模型菜单里
  的选择依据，所以 id 固定为 `magpie`。用户给这两个条目改的 `name`、`roles`
  等字段保留（Go 的 `merged`）。
- **拒绝**：用户自己已有 id 为 `magpie` 的 provider（key 不是 magpie 的、
  baseUrl 也不是网关地址）或 model（providerId 不是 magpie）→
  `ADAPTER_CONFIG_CONFLICT`，一个字节都不写；文件不是对象、两个列表不是数组 →
  `ADAPTER_CONFIG_SCHEMA`。
- **限制**：Go 的 `keyHolds` 还认“用户把网关自己的密钥换进来”的情况，
  本运行时只有一个共享 key，只判 `apiKey === key`；模型自身能力不写
  （`supportsMultimodal` 恒 false，Go 在有 catalog 时会写真值）。

## newmax（NewMax）

- **路径**：`$NEWMAX_USER_DATA_DIR`（只取绝对路径），否则 `~/.newmax`
  （全平台一致），文件 `newmax.db`。
- **检测**：数据目录存在，或 macOS 的 `NewMax.app`。
- **读写**：`node:sqlite` 的 `DatabaseSync`；`PRAGMA busy_timeout=5000`，
  `BEGIN IMMEDIATE` 一个事务里读 `settings.app`、算、写回（只在有变化时写）。
  行内容用 `editConfig` 做文本级 JSON 改写，`providers` 与 `providerOrder`
  之外的行字节保留。magpie 的 provider 是 NewMax 自己“import from magpie”
  的形状：`id:"magpie-gateway"`、`name:"magpie"`、**不带 `/v1`** 的 Anthropic
  根地址（它跑的 Claude Code 会拼 `/v1/messages`）、`apiKey`/`apiKeys`、
  `apiKeyRotationEnabled:false`、`apiKeyField:"ANTHROPIC_AUTH_TOKEN"`、
  `apiFormat:"anthropic"`、`models`/`enabledModels` = 选中的模型、
  `enabled:true`、`canDelete:true`；`providerOrder` 里没有它时追加（列表为空时
  先放 `"default"`）。已存在的那条里 `name`/`enabled`/`canDelete` 与 NewMax
  自己加的字段（capabilities）保留。
- **拒绝**：db 不存在 → `ADAPTER_CONFIG_MISSING`（先开一次 NewMax）；
  行不是 JSON 对象、`providers` 不是列表、`providerOrder` 不是字符串列表 →
  `ADAPTER_CONFIG_SCHEMA`；Node 没有 `node:sqlite` → `ADAPTER_UNSUPPORTED`。
- **快照**：`newmax.db`，以及接在前就存在的 `-wal`；WAL 模式下写完
  `wal_checkpoint(TRUNCATE)` 再关闭，断开只还原 db 字节也不会被旧日志重放。
  `-shm` 是 SQLite 自己重建的缓存，不记。
- **限制**：没有进程检测——Go 在非 Windows 上发现 NewMax 在跑会拒绝，
  Windows 上只能提示；本移植按同样的提示性说明处理（先退出 NewMax）。
  模型表只写选中模型（Go 写 catalog 的前 20 个），`modelContextWindows`
  不写；不写 `providerId`/`model`（Go 的 wire 也不写，模型由用户在 NewMax 里选）。

## liveagent（LiveAgent / K-brain）

- **路径**（`sessions.LiveAgentDirIn`）：`$LIVEAGENT_HOME`、`$K_BRAIN_HOME`
  （各自只取 trim 后仍为绝对路径的值），否则 `~/.liveagent/data-dir.json` 的
  `{path}`（绝对、且不等于默认目录），否则 `~/.liveagent`；文件 `config.json`
  （JSONC）。
- **检测**：上述目录、`~/.liveagent`、macOS 的 `LiveAgent.app`、Windows 的
  `%LOCALAPPDATA%`/`%ProgramW6432%`/`%ProgramFiles%` 下的
  `LiveAgent\liveagent.exe`。
- **写入**：`providers.magpie` = `{name:"magpie", type:"codex",
  baseUrl:<gateway>/v1, api:"openai-completions", apiKey, activeModels,
  models:[{id}], requestFormat:"openai-completions", modelOrder:[model]}`。
  已存在的那条保留 `name`、用户选的 `requestFormat`（`openai-responses` 时
  `api` 跟着它，与 Go 一致）、每个模型的其它字段（K-brain 的 metadata）、
  用户关掉的模型（`activeModels` 数组不含它就不开）、用户的顺序。
  `defaultModel`/`defaultProvider` 只在“没设”或“还是 K-brain 自己的 demo 的
  model1”时改指 magpie（`liveAgentDefaultUnset` 的规则）；`compactModel`
  同理，但只在它已经存在时。
- **拒绝**：文件不是对象、有顶层 `models`、单个 provider 直接写在顶层、
  `providers` 不是对象 → `ADAPTER_CONFIG_SCHEMA`（K-brain 会拒或还原
  `config.json.bak`，Go 也不写）；语法错误 → `ADAPTER_CONFIG_MALFORMED`。
  空文件当作 `{}`（K-brain 自己就写 `{}`，`readConfig` 会误判成坏 JSON，
  所以这里自带读取）。
- **限制**：Go 的 `liveAgentKinds` 按 catalog 的 `APIs` 把模型分到
  `magpie`/`magpie-responses`/`magpie-anthropic` 三个 provider；没有 catalog
  时全部落在 `magpie`（chat completions），并像 Go 那样把没有模型的
  `magpie-responses`/`magpie-anthropic` 删掉。Go 的 `kept` 记忆
  （用户在 LiveAgent 里删掉的模型跨 sync 不再加回）未移植——本运行时没有
  sync，断开即还原字节；默认选择指向已被删掉的 magpie provider 时保持原样
  （Go 的 `liveAgentDefaultUnset` 在 provider 名不是 demo 时也返回 false）。

## raycast（Raycast AI）

- **路径**：`~/.config/raycast/ai/providers.yaml`（两个系统都在用户目录下的
  `.config`，不看 `XDG_CONFIG_HOME`，manual 写的就是这个路径）。
- **检测**：macOS 的 `Raycast.app`（`com.raycast.macos`）或
  `~/.config/raycast` 目录；Raycast 没有命令。
- **写入**：`providers` 里 id 为 `magpie` 的条目：`name`、`base_url`
  `<gateway>/v1`、`api_keys: {magpie: <key>}`、`models: [选中的模型]`，
  能力逐项写出（temperature true、vision false、system_message true、
  tools true、reasoning_effort false——Raycast 对未写的能力默认 tools/vision
  关、temperature 开）。YAML 用自带的**行级编辑器**（与 `hermes.mjs`、
  `dsh.mjs` 同一风格的受限实现）：只拼接 magpie 自己键所在的行，用户的
  provider、顶层 `tools`、注释、锚点/别名（`&tavily`/`*tavily`）原样保留；
  已存在条目里 magpie 不写的键（`include_user_email`、
  `additional_parameters`、模型的 `description`）整行保留。
- **拒绝**：`providers` 不是列表（Go 也拒绝，留给用户修）→
  `ADAPTER_CONFIG_SCHEMA`；制表符缩进、流式集合、块标量（`|`/`>`）、
  锚点写在键上、重复键、多文档 → `ADAPTER_CONFIG_UNSUPPORTED`，
  一个字节都不写。
- **限制**：Go 的 `mergeYAMLKept` 以“整个 catalog”为 want，目录里没有的模型
  会离开列表；本移植的 want 只有选中的一个模型，为避免每次连接都删掉用户已有
  的其它 magpie 模型，改成**按 id 合并、缺的补上、不在 want 的保留**。
  条目被整块替换时（例如用户把它改成了标量）该块的注释会丢。

## kirocrew — 不支持

- **证据**：`kirocrew.go` 里 Kiro Crew 没有 provider、base URL、key——
  它每个会话跑一个 harness（ACP agent），magpie 写的是
  `agent.acp_backend`/`agent.member_acp_backend`，而且只写“已经连到 magpie
  的 harness”（`pick` 里 `kiroCrewWired(h.agent)`）；harness 不是 magpie 的
  那几个时，Go 会先把它连上（`kiroCrewJoin`：写那个 agent 自己的配置、把原值
  存进 stash），断开时只在“是这次连接带来的”才摘掉（`kiroCrewLeave`）。
  本运行时的 `connect()` 只给适配器 `{home, env, platform, gateway, model}`，
  没有别的适配器的连接状态，也没有写别人配置的入口，所以“哪个 harness 连着
  magpie”无法回答；随便挑一个会把新会话指向可能到不了网关的 harness，等于
  半接线。按 spec 规则 1（没有 endpoint 字段就不要编造）与规则 7（安全实现
  不了就拒绝并说明），`apply()` 抛 `ADAPTER_UNSUPPORTED`，消息里说明缺的是
  跨适配器状态。
- **检测与路径照旧可用**：`$KIROCREW_HOME`（`~` 展开、符号链接解析、根目录与
  `/usr`/`/System`/`/etc` 拒绝后回退）否则 `~/.kiro/crew`；检测
  `config.json`、`KiroCrew.app`/`Kiro Crew.app`（`com.amazon.kiro.crew`）、
  PATH 上的 `kirocrew`、`~/.kirocrew-app/.venv/bin/kirocrew`（Windows 为
  `Scripts\kirocrew.exe`）。`~/.kiro` 目录本身不算（Kiro/kiro-cli 的）。
- **未移植**：`kiroCrewFinds`（Crew 找 adapter 的那一长串目录：mise/asdf/
  nvm/fnm 的 node bin、npm 全局、Homebrew 等）——它只用于提示 adapter 装没装，
  而 connect 已整体拒绝。

## 运行

```powershell
node --test "packages/standalone/agent-adapters/tests/craft-agents.test.mjs" `
  "packages/standalone/agent-adapters/tests/obsidian.test.mjs" `
  "packages/standalone/agent-adapters/tests/tuanjie-cowork.test.mjs" `
  "packages/standalone/agent-adapters/tests/newmax.test.mjs" `
  "packages/standalone/agent-adapters/tests/liveagent.test.mjs" `
  "packages/standalone/agent-adapters/tests/raycast.test.mjs" `
  "packages/standalone/agent-adapters/tests/kirocrew.test.mjs"
```

本批 45 个用例全通过（Node v24.11.1）。同一命令换成
`--test "packages/standalone/agent-adapters/tests/*.test.mjs"` 跑全目录：
440 个用例、439 通过、0 失败、1 跳过（`mu` 的 `mu.mjs` 符号链接用例在
Windows 跳过）。

## 风险与差异

1. **每客户端密钥**：NewMax、LiveAgent、Raycast 在 Go 里拿命名密钥
   （`magpie-newmax` 等），本运行时只有共享 `ctx.gateway.key`，网关会把它们的
   请求计为匿名；Craft 与 Obsidian 本来就不写密钥（keyless 端点），无差异。
2. **没有 catalog**：所有模型列表只有选中的那一个；Obsidian 不写 limits/
   reasoning，NewMax 不写 `modelContextWindows`，Raycast 的 vision/
   reasoning_effort 恒 false，LiveAgent 全部落在 chat completions（Go 的兜底）。
3. **重连会替换 magpie 自己的模型表**：Obsidian 与 NewMax 的 magpie 模型集合
   等于“这次选的模型”，上次选的那个随之消失（Go 写整个 catalog，两者都在）。
   Raycast 例外：已有模型按 id 保留，不删。
4. **没有 sync/kept**：LiveAgent 的 `kept`（用户删除跨轮记忆）、Obsidian 的
   default 暂存、Craft/Tuanjie 的 stash 都不需要——断开是快照还原；代价是
   连接期间用户对被改文件的其它改动会随断开一起回滚（与其它已合入适配器
   一致）。
5. **进程检测**：NewMax、LiveAgent 在 Go 里会拒绝“应用正在运行”时的写入
   （非 Windows）；本移植没有进程表，只保留同样的提示性说明，运行中写入可能
   在应用下次保存时被覆盖。
6. **数据库**：NewMax 走 `node:sqlite`（Node 22.5+ 的实验 API，本机
   v24.11.1 可用）；WAL 下写完会 checkpoint，但若 NewMax 正开着库，checkpoint
   可能拿不到独占，断开后的 `-wal` 里可能仍有这次写入——先退出 NewMax 再连。
7. **错误码**：新增 `ADAPTER_CONFIG_MISSING`（客户端还没建配置）。runtime 只给
   `ADAPTER_UNSUPPORTED`（501）与 `ADAPTER_CONFIG_MALFORMED`（422）映射了
   状态码，其余按 500 带消息返回。
8. **注册**：`registry.mjs` 未改，这七个适配器要等注册批次合并后才出现在
   `runtime.list()`；测试直接导入适配器，不依赖注册表。
9. **格式保真**：Craft 的 `llmConnections`、Obsidian 的 `configuredModels` 与
   backend 列表、NewMax 的 `providers` 都是整体重写该值（键与值不变，
   缩进按 2 空格重排）；LiveAgent 与 Raycast 是逐键拼接，其余字节不动。