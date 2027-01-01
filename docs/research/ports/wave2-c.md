# Wave 2-C 移植报告：VS Code / VS Code Insiders / VSCodium / Zoo Code / Copilot CLI / JetBrains Air

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮只新增
`adapters/vscode.mjs`、`adapters/zoocode.mjs`、`adapters/copilot.mjs`、
`adapters/air.mjs` 及对应测试与本报告；未修改 registry、runtime、helpers、UI，
未执行 git、未联网。6 个目标全部按源码移植，没有整体 `ADAPTER_UNSUPPORTED`。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| `vscode` | 已实现 | `User/settings.json`、`User/chatLanguageModels.json`（默认 profile 与每个独立 profile） | `User` 目录存在，或 PATH 上 `code` 且其 product.json 指明 VS Code |
| `vscode-insiders` | 已实现 | `Code - Insiders/User/` 下同上 | `User` 目录存在，或 PATH 上 `code-insiders` 且 product.json 指明 Insiders |
| `vscodium` | 已实现 | `VSCodium/User/` 下同上，provider 由已装 Copilot Chat 决定 | `User` 目录存在，或 PATH 上 `codium` 且 product.json 指明 VSCodium |
| `zoo-code` | 已实现 | VS Code `User/settings.json`（含各 profile）、`User/globalStorage/zoocodeorganization.zoo-code/settings/magpie-import.json` | 扩展目录里存在 `zoocodeorganization.zoo-code-*` |
| `copilot` | 已实现 | `~/.copilot/providers.json`、`~/.copilot/settings.json` | `settings.json` 是文件，或 PATH 上 `copilot`（排除编辑器自带的 shim） |
| `air` | 已实现 | `<Air>/acp.json`、`<Air>/magpie-opencode.json` | `acp.json` 存在，或 Air 配置目录是 agent 自己建的目录 |

## VS Code / VS Code Insiders / VSCodium

源：`vscode.go`（`vscode` 128、`vscodeInsidersAgent` 130、`vscodium` 132、
`vscodeOf` 134、`vscodeDirs` 151、`vscodePortableData` 195、`vscodeKindAt`
333、`vscodeCodeBinary` 532、`vscodeProfiles` 582、`vscodeGroupJSON` 622、
`vscodeChatOf` 704、`vscodeChatInstalled` 732）。

- User 目录：macOS `~/Library/Application Support/<folder>/User`；Windows
  `%APPDATA%`（必须是绝对路径，否则 `~/AppData/Roaming`）下 `<folder>/User`；
  Linux `$XDG_CONFIG_HOME`（默认 `~/.config`）下 `<folder>/User`。folder 分别为
  `Code`、`Code - Insiders`、`VSCodium`。
- portable 构建：按 VS Code `configurePortable` 的判据移植——PATH 上的启动器、
  它对应的 Scoop `.shim` 的 `path =` 行、`realpath` 解链、`bin` 的同级
  `resources/app`（含 `win32VersionedUpdate` 的 `<install>/*/resources/app`）、
  product.json 的 `applicationName`（必须是本构建的 bin 名）与 `target`（安装版
  有，portable 没有），数据目录存在才算。命中时 User 目录为
  `<data>/user-data/User`、扩展目录为 `<data>/extensions`。macOS 另外读
  `/Applications`、`~/Applications`（含其下一层非 bundle 子目录）里的 bundle，
  只有找到的 bundle 全部指向同一个 portable 数据目录时才采用。
- `chatLanguageModels.json` 根是 JSONC 数组，本仓 `editConfig` 不能寻址根数组，
  所以在 adapter 内按元素 span 扫描并就地拼接：只替换/删除 magpie 自己的 group，
  其余 group、注释、缩进、CRLF 都按原字节保留；文件不是 JSONC 数组时在写任何
  文件前拒绝（`ADAPTER_CONFIG_MALFORMED`），空文件按空数组处理。
- 写入的 group：
  - Custom Endpoint（VS Code 内置 Chat）：`{name:"magpie",
    vendor:"customendpoint", apiType:"chat-completions", models:[{id, name,
    url:<gateway>/v1/chat/completions, toolCalling:true, vision:false,
    contextWindow:128000, maxOutputTokens:8192,
    requestHeaders:{Authorization:"Bearer <key>"}}]}`。
  - OpenAI Compatible（VSCodium 能装的 Copilot Chat 0.48.1，`customoai`）：同一
    group，`vendor:"customoai"`、无 `apiType`、模型用 `maxInputTokens`
    （= 窗口 - 输出）+ `maxOutputTokens`，key 走 `requestHeaders["x-api-key"]`。
  - 写哪一个由扩展目录里 Copilot Chat 的 `package.json`
    `contributes.languageModelChatProviders` 声明决定；没装扩展时按 Custom
    Endpoint 写（Go 的 `none` 分支）；声明了却两个都没有时同样退回 Custom
    Endpoint（Go 的 `unsupported` 分支）。VSCodium 的扩展目录是
    `~/.vscode-oss/extensions`，先读 `extensions.json` 的
    `relativeLocation`/`location.fsPath`，再退回扫描
    `github.copilot-chat-<version>`（跳过 `.obsolete`，取最高版本）。
- `settings.json` 的 `chat.defaultModel` 写成模型 id 本身（不是
  `magpie/<id>`）；写入前若已有 group 里写着另一个 vendor 的 magpie group 会先
  删除，再替换/追加自己的。
- 多文件：默认 profile + `globalStorage/storage.json` 的 `userDataProfiles`；
  `location` 为字符串时是 `<User>/profiles/<name>`，为对象时取 `fsPath`，否则
  `path`（`/c:/…` 去掉前导 `/` 并转本地分隔符）；目录不存在则跳过；
  `useDefaultFlags.settings`/`languageModels` 为 true 的 profile 不写该类文件。
- 保留：`chatLanguageModels.json` 的注释、其它 group 的原始字节；magpie group
  内 Go 不写的键（VS Code 自己写的 `settings["<model>"].reasoningEffort` 等）
  原样保留，`models` 归 magpie。
- 差异（有意/受限）：
  - Magpie 的 per-agent token（`agentKey`：`magpie-vscodium` 等，见
    `gatewaykey.go`）在 OFM 没有对应物，runtime 只给一个 `gateway.key`，
    因此所有构建的模型都发该 key（VS Code 的 `hereKey()` 本来就是这个 key）。
  - 目录级 `Taken` 已移植（父路径是文件则不算安装）；`FindTool` 的额外安装
    位置与 macOS Spotlight 未移植，portable 构建的启动器不在 PATH 时会退回安装
    位置。
  - Magpie 目录（catalog）不随本移植携带：`vision` 取 false、`contextWindow`
    取 Go 对未知窗口的 128000、`maxOutputTokens` 取 Go 的 8192 兜底、
    `supportsReasoningEffort` 省略（没有 efforts 就不写）。
  - `Notice`/`Check`/`Sync`（新 profile 补写）在 OFM 无对应机制；每次 connect
    写入当前全部 profile，由 journal 精确回滚。

## Zoo Code

源：`zoocode.go`（`zooCode` 60、`zooCodeImportPath` 72、`zooCodeAt` 78、
`zooCodeInstalled` 215、`zooCodeProfiles` 231、`zooCodeModelInfo` 253）。

- 位置：VS Code（stable）的 User 目录与扩展目录（portable 时都在 data 目录）。
  导入文件为
  `User/globalStorage/zoocodeorganization.zoo-code/settings/magpie-import.json`。
- 写入：`settings.json` 的 `zoo-code.autoImportSettingsPath` 指向该文件（默认
  profile 与每个 profile）；导入文件写
  `providerProfiles.currentApiConfigName="magpie"` 与
  `apiConfigs.magpie = {id, apiProvider:"openai", openAiBaseUrl:<gateway>/v1,
  openAiApiKey:<key>, openAiModelId:<model>, openAiStreamingEnabled:true,
  openAiCustomModelInfo:{contextWindow:128000, supportsPromptCache:false,
  supportsImages:false}}`。`contextWindow`/`supportsPromptCache` 是 Zoo Code
  schema 必需项，128000 是它自己对未知模型的默认值；输出上限（`maxTokens`）在
  Go 里来自目录、未知就不写，本移植同样不写。
- 保留：`settings.json` 注释与其它键；导入文件里其它顶层键。
- 已知限制（与 Go 相同）：Zoo Code 只在扩展启动时读该文件，连接后需要
  Reload Window；导入的 profile 会落在 Zoo Code 自己的 secret storage，断开只
  停止导入并删除 magpie 的导入文件，profile 本身留在原处由用户处理。JetBrains
  版 Zoo Code（扩展宿主每次启动拿到空配置）不写。
- 差异：`openAiApiKey` 用 runtime 的 `gateway.key`（Go 为
  `agentKey("zoo-code")`）。

## Copilot CLI

源：`agents.go` `copilot` 1947，`copilot_byok.go`（`copilotFile`、`copilotList`、
`copilotOwn`、`copilotBlock`、`copilotWrite`、`copilotUnwrite`）。

- 位置：`COPILOT_HOME`（绝对路径）或 `~/.copilot`；provider 文件是
  `COPILOT_PROVIDERS_CONFIG`（绝对路径）或 `<dir>/providers.json`，
  model 选择在 `<dir>/settings.json`。
- 写入：`providers.json` 里名 `magpie` 的 provider
  `{name:"magpie", type:"openai", baseUrl:<gateway>/v1, apiKey:<key>}`，以及
  `provider:"magpie"` 的 model 条目 `{id, provider:"magpie", name:<model>}`
  （插在第一条旧 magpie model 的位置，其余条目与顶层未知键不动）；
  `settings.json` 的 `model` 写 `magpie/<model>`。
- 保留：用户自己的 provider/model 条目、`theme` 等顶层键、magpie provider 条目
  里 Go 不写的键（`mergeKept`）；`settings.json` 的 `effortLevel` 等不动。
- 坏配置先拒：`providers.json` 不是 JSON、`providers`/`models` 不是列表（null
  除外）都在写第一笔前以 `ADAPTER_CONFIG_MALFORMED` 拒绝；空文件按空对象处理
  （与 Go 一致）。
- 差异：Go 从目录写 `name`、`maxContextWindowTokens`、`maxPromptTokens`、
  `maxOutputTokens`；本移植没有目录，model 名写 id、三个上限字段省略（Copilot
  用自身默认值，与 Go 对目录里没给窗口的模型一致）；`apiKey` 用
  `gateway.key`（Go 为 `agentKey("copilot")`）。
- 检测：沿用 Go 的 `#1495`/`#3269` 证据——`~/.copilot` 目录是 GitHub Copilot
  的 JetBrains/VS Code 插件也会写的共享目录，因此只认 `settings.json` 文件或
  PATH 上的 `copilot`；VS Code 1.143 自带的 `bin/copilot-shim` 由
  `editorLauncher` 判据（向上最多三层找 `product.json`/
  `resources/app/product.json` 或十位短 hash 目录）排除。PATH 只读
  `ctx.env.PATH`（未接 `proc.FindTool` 的注册表 PATH 兜底）。

## JetBrains Air

源：`air.go`（`air` 139、`airDir`、`airOpenCode`、`acpOpenCode`、`airAt`）。

- 位置：macOS `~/Library/Application Support/JetBrains/Air`；Windows
  `%APPDATA%/JetBrains/Air`；Linux `$XDG_CONFIG_HOME`（默认 `~/.config`）
  `/JetBrains/Air`。
- 写入：
  - `acp.json` 的 `agent_servers.Magpie = {command, args:["acp"],
    env:{OPENCODE_CONFIG:<dir>/magpie-opencode.json}}`；`command` 是 PATH 上的
    `opencode`，否则 `~/.opencode/bin/opencode[.exe]`，否则 JetBrains/Zed 从 ACP
    注册表安装的 OpenCode 中最新的一个（按 mtime），都没有时写 `opencode`。
  - `magpie-opencode.json`（magpie 自己的文件）：`$schema`、`model` 与
    `small_model` = `magpie/<model>`、`enabled_providers:["magpie"]`、
    `provider.magpie = {npm:"@ai-sdk/openai-compatible", name:"magpie",
    options:{baseURL:<gateway>/v1, apiKey:<key>, setCacheKey:true},
    models:{<model>:{name:<model>, variants:{}}}}`（与 OpenCode 移植同一形状）。
- 保留：`acp.json` 里用户的其它 agent 与其它键；`magpie-opencode.json` 的
  其它顶层键、`provider.magpie` 内的未知键（`compat`、`options.timeout` 等），
  `models` 归 magpie。
- 差异：Go 在文件已有 `options.setCacheKey` 时保留用户的值；本移植每次写
  `true`（该文件是 magpie 自己的，影响可忽略）。`air-ide`
  （`~/.jetbrains/acp.json`）与 WSL 项目（`air_wsl.go`）是另外两个 agent，
  不在本轮范围。

## 实现约束与共同保证

- 坏配置先拒：所有文件在第一次写入前全部读一遍并解析；任一文件损坏即抛
  `ADAPTER_CONFIG_MALFORMED`，磁盘上字节不变（测试逐字节断言）。
- 多文件快照：每个被改的文件在写前 `snapshotFile`，中途失败按逆序
  `restoreFile`，不留半写状态；connect 返回的 entries 交给 runtime 写 journal，
  disconnect 由 journal 还原精确字节（connect 新建的文件被删除）。
- 保留未知键：各 adapter 只重写自己拥有的字段/条目；用户自己的 group、
  provider、model、注释与格式不被重排（`chatLanguageModels.json` 用 span 拼接，
  不做整份序列化）。
- 错误码为固定字符串：`ADAPTER_GATEWAY_UNAVAILABLE`、`ADAPTER_MODEL_INVALID`、
  `ADAPTER_CONFIG_MALFORMED`、`ADAPTER_CONFIG_TOO_LARGE`；错误信息不含 key 内容。

## 未移植 / 无法等价的能力

| 能力 | 处理 | 原因 |
| --- | --- | --- |
| Magpie per-agent token（`agentKey`） | 统一用 `gateway.key` | OFM runtime 只下发一个 key |
| Magpie 目录（窗口/图片/efforts/输出上限） | 用 Go 的兜底值或省略 | 本仓库不携带 catalog |
| VS Code `Notice`/`Check`/`Sync` | 无 | OFM adapter 契约里没有这些钩子 |
| VS Code 扩展不足/过旧时的提示 | 无（按 Go 的 vendor 回退规则写入） | 同上 |
| `proc.FindTool` 安装位置、Spotlight 检索 | 未移植 | portable 启动器不在 PATH 时退回安装位置 |
| Zoo Code 的 secret storage / JetBrains 版 | 不写 | 加密存储不可写；扩展宿主无配置 |
| Air IDE / Air WSL | 不在本轮 | 另属 `air-ide`、`air_wsl.go` |

## 测试

新增 `tests/vscode.test.mjs`（10）、`tests/zoocode.test.mjs`（5）、
`tests/copilot.test.mjs`（6）、`tests/air.test.mjs`（7），共 28 个用例，覆盖：

- connect 的精确字段（group/provider/model/headers、`chat.defaultModel`、
  profile 文件、zoo-code 导入文件、air 的 `acp.json` + `magpie-opencode.json`）；
- disconnect 后逐字节等于原文件，connect 新建的文件消失；
- 坏文件（settings/chatLanguageModels/providers/acp）字节不变且不产生其它写入；
- 用户未知键保留（VS Code group 的 `settings`、Copilot 的 `theme`/`model`、
  Air 的 `compat`/`options.timeout`/注释）；
- provider 选择（VSCodium 0.48.1 的 `customoai` vs 未安装时的
  `customendpoint`）、Insiders 不碰 VS Code 的文件、多 profile；
- 检测与路径（三平台、portable data 目录、product.json 分辨 Cursor 之类的
  fork、Copilot 的编辑器 shim、Air 的 OpenCode 查找顺序）。

运行：

```
node --test "packages/standalone/agent-adapters/tests/*.test.mjs"
```

本轮 28 个用例全绿；同目录另有两个非本轮的失败用例（`astrbot`、
`prime-agent`，文件由并行工作写入，不在本报告范围）。
