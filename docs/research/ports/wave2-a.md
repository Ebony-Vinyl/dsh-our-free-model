# Wave 2-A 移植报告：Claude Code / Claude Desktop / Claude Science / Codex / Gemini CLI / Antigravity CLI

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮只新增本批的文件；未修改
`registry.mjs`、`runtime.mjs`、`helpers.mjs`、UI，未执行 git，未联网。

对照的上游文件：`claude.go`（及 `provider/claudedash.go`、`appdir/claude.go`）、
`claudedesktop.go`、`claudedesktop_gateway.go`、`claudedesktop_models.go`、
`internal/desktopdir`、`claudescience.go`、`codex.go`、`codex_profile.go`、
`gemini.go`、`agy.go`，以及 `edit/env.go`（dotenv）。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| `claude` | 已实现 | `<CLAUDE_CONFIG_DIR 或 ~/.claude>/settings.json` | 配置文件 / `~/.claude` 目录（只有 `.credentials.json` 不算）/ PATH `claude` |
| `claude-desktop` | 已实现 | `Claude/claude_desktop_config.json`、`Claude-3p/claude_desktop_config.json`、`Claude-3p/configLibrary/<id>.json`、`Claude-3p/configLibrary/_meta.json`（MSIX 包目录同样一套） | macOS/Linux 的文件夹；Windows 的程序或已接线；已接线的 `_meta.json` |
| `claude-science` | `ADAPTER_UNSUPPORTED`（无配置文件） | 不写 | `claude-science` 程序：Mac 应用包、Windows Programs、`~/.local/bin`、PATH |
| `codex` | 已实现 | `<CODEX_HOME 或 ~/.codex>/config.toml` | 配置文件 / `~/.codex` 目录 / PATH `codex` |
| `gemini` | 已实现 | `~/.gemini/settings.json` + `~/.gemini/.env` | 只有 PATH 上的 `gemini`（`~/.gemini` 本身不算） |
| `agy` | `ADAPTER_UNSUPPORTED` | 不写 | `~/.gemini/antigravity-cli/settings.json` / 该目录 / PATH `agy` |

## 共同约定

- 坏配置零写入：所有目标文件先 `readConfig` 解析（JSON 用 jsonc 语义，与
  `edit.GetJSON` 的 `jsonc.ToJSON` 一致），任一份解析失败即
  `ADAPTER_CONFIG_MALFORMED`，一个字节都不改；多文件适配器先规划完全部文件
  再落盘。
- 快照按字节还原：写入前 `snapshotFile`，返回 `[{file, format, before}]`；
  断连由 runtime 反向 `restoreFile`，连接时新建的文件被删除。Go 的 stash
  只记"magpie 写之前的值"，这里的字节快照等价且更强。
- 反过来，断开还原的是连接前的字节：连接期间客户端自己写进这些文件的其它
  变化也会被回滚。对一个同时是客户端运行状态的文件（Claude Code 的
  `~/.claude.json`）因此不写，见下。
- 保留未知键：全部走 `editConfig` 的文本级改写，注释、用户其它 provider /
  模型 / 键原样留下；只替换 magpie 自己那几条。
- 没有模型目录：`ctx` 只有 `model` / `gateway`，没有 Magpie 的 catalog。窗口、
  输出上限、思考档位、能力列表、模型清单等一律不编造，见各节。
- 错误码固定，密钥不进任何错误或日志。凭据落点与上游一致：Claude Code 的
  `ANTHROPIC_AUTH_TOKEN`、Codex 的 `experimental_bearer_token` 都写在客户端
  自己的配置文件里（这正是这两个客户端支持的字段，不需要钥匙串）。
- `gemini` 的 `.env` 在返回里标为 `format: 'env'`（规范列出的三种格式之外）：
  它既不是 JSON 也不是 TOML；runtime 的 journal 只保存 `before`，该字段仅供
  展示，不影响还原。

## Claude Code（`claude`）

- 目录：绝对 `$CLAUDE_CONFIG_DIR`，否则 `~/.claude`（`appdir.ClaudeDirIn`），
  文件 `<dir>/settings.json`。
- 写入（`writeTiers` + `set` 的 magpie 分支）：

  ```
  model                          = "sonnet"
  env.ANTHROPIC_BASE_URL         = <gateway 源站>
  env.ANTHROPIC_AUTH_TOKEN       = <key>
  env.ANTHROPIC_SMALL_FAST_MODEL = <model>
  env.ANTHROPIC_DEFAULT_OPUS_MODEL   = <model>
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = <model>
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL  = <model>
  删除：env.ANTHROPIC_MODEL、env.ANTHROPIC_DEFAULT_FABLE_MODEL、
        env.CLAUDE_CODE_SUBAGENT_MODEL，以及每个 tier 的 _NAME/_DESCRIPTION/
        _SUPPORTED_CAPABILITIES（那些标签是写给换掉的那个模型的）
  ```

  `model` 是 tier 别名而不是 provider 前缀 id：`mainWord` 把与主模型同一个
  tier 的别名写进 `model`（"sonnet" 是它第一个查的，且所有 tier 都跟随主
  模型），这样 Claude Desktop 的 Code tab 在用户自己的订阅上丢掉 env 后仍
  只看到 Anthropic 认识的别名（`claude_main_alias_test`）。dotted 的 Claude
  版本不做 `provider.ClaudeSpelled` 的改写：Go 只在"改写后的拼写能映射回同
  一个已服务的 id"时才改写，而这个列表不在 ctx 里；OFM 的 registry 本身用连
  字符命名 Claude 模型，把用户自己的 dotted id 改成一个网关没有的 id 会让每个
  请求 404，所以原样写入。
- 保留：`theme`、`env` 里用户自己的变量、其它顶层键、注释、CRLF。
- 不写：窗口/输出/压缩/picker/review/search/caps 这组 env（需要 catalog 与
  Magpie 设置）、statusLine、auto mode 分类器与 advisor 的 env/`advisorModel`
  （Magpie 的字段）、`provider.ClaudeBare` 的裸 id 拼写与 `ClaudeSpelled` 的
  改拼（都需要已服务的模型列表）。
  **首启标记不写**：Go 会把 `hasCompletedOnboarding` 写进 Claude Code 的全局
  配置（`~/.claude.json`，`claudeGlobal`）。那是 Claude Code 自己的状态文件，
  会话、项目、登录都会持续改写它；字节快照式断连会把这些一并回滚，代价远大于
  "第一次启动还要选主题和登录"。Go 是原地改一个键，本适配器的还原模型做不到
  这一点，因此省略——新机器首次运行仍会出现一次主题/登录选择。

## Claude Desktop（`claude-desktop`）

- 目录（`desktopdir.Sets`）：macOS `~/Library/Application Support/Claude` 与
  `Claude-3p`；Linux `$XDG_CONFIG_HOME/Claude` 与 `Claude-3p`；Windows
  `%APPDATA%\Claude`（userData）、`%LOCALAPPDATA%\Claude` 与 `Claude-3p`
  （deploymentMode 与 3p 的 userData）。有 MSIX 包
  （`%LOCALAPPDATA%\Packages\Claude_*` / `AnthropicPBC.Claude_*`）时两套都写：
  包里的 `LocalCache\Roaming\Claude`、`LocalCache\Local\Claude(-3p)`，以及真实
  目录；顺序按 Chromium `Local State` 的最后运行时间（`desktopdir.Sets`）。
- 写入（`desktopOn`）：

  ```
  Claude/claude_desktop_config.json     deploymentMode = "3p"
  Claude-3p/claude_desktop_config.json  deploymentMode = "3p"
                                        mcpServers += Claude/ 里有而这里没有的（用户同名的不动）
  Claude-3p/configLibrary/00000000-0000-4000-8000-6d6167706965.json
      inferenceProvider            = "gateway"
      inferenceGatewayBaseUrl      = <gateway 源站>
      inferenceGatewayApiKey       = <key>
      inferenceGatewayAuthScheme   = "bearer"
      disableDeploymentModeChooser = true        （仅当没有）
      coworkEgressAllowedHosts     = ["*"]       （仅当没有）
      claudeAiImport               = {enabled:true,bannerBehavior:"detect"}（仅当没有）
      toolSearchEnabled            = true        （仅当没有）
      modelPrefer1mContext         = true        （仅当没有）
  Claude-3p/configLibrary/_meta.json
      entries += {id, name:"magpie"}（已有则不重复）
      appliedId = "00000000-0000-4000-8000-6d6167706965"
  ```

  写入顺序：profile → `_meta.json` → `Claude-3p` 的配置 → `Claude` 的
  deploymentMode（与 Go 的"模式最后写"一致：其它文件没写完前 Desktop 仍按
  原样启动）。
- 保留：`mcpServers` 里用户已有的同名项与其它键、profile 里用户自己的
  `toolSearchEnabled`/`claudeAiImport`/… 和任意未知键、其它 profile 文件、
  `_meta.json` 里用户的其它 entry。
- 不写：网关的 https 局域网地址（Magpie 设置 `DesktopGateway`）、tier 选择与
  `inferenceModels`（需要 catalog 与 `gateway.DesktopInferenceModels`）、
  `modelDiscoveryEnabled`、从 `Claude/config.json` 带到 `Claude-3p` 的
  `locale`、macOS 独有的隔离 `Claude-Magpie-3p`。从别的电脑导入并应用的网关
  profile 会被 magpie 自己的取代（Go 会保留它并只修 key，需要网关的 key
  注册表；被导入的文件本身不动）。
- 检测：Windows 只有程序（`AnthropicClaude\claude.exe` 或 MSIX 包目录）或已
  接线才算（卸载残留的 `%APPDATA%\Claude` 不算）；其它平台看 `Data/Mode/
  ThreeP` 任一目录存在。AppX 注册表这一路（`windowsStorePackages`）没有读：
  装好但还没首次运行、包目录也没建出来的 Store 版不会列出，首次运行后正常。

## Claude Science（`claude-science`，拒绝写入）

- 依据：`claudescience.go` 的 connect 是 `claude-science stop` 后用环境变量
  `ANTHROPIC_BASE_URL=<gateway>` 执行 `serve --detached --no-browser`（沿用原
  端口），不设置任何用户级变量、不写应用的文件；Magpie 只写自己的
  `claude-science.json` 备注（在 Magpie 的数据目录，不是客户端的配置）。
  Disconnect 是"停掉再不带变量重启"，之后还有 keeper 的重启规则（仅空闲、
  不碰 launchd/systemd 管理的守护进程、每小时最多重试 3 次）。
- 这无法用文件表达：连接活在进程环境里，撤销是重启守护进程而不是还原字节，
  适配器也没有 connect/disconnect 钩子。`apply()` 抛
  `ADAPTER_UNSUPPORTED`；`path()` 抛 `ADAPTER_PATH_UNAVAILABLE`（没有配置文件）。
- 检测按 `findScience` 移植：Mac 应用包内二进制、Windows
  `%LOCALAPPDATA%\Programs\ClaudeScience\claude-science.exe`（含 `~/AppData`
  兜底）、`~/.local/bin/claude-science(.exe)`、PATH。
- 若要支持，需要的是一个守护进程监管能力（status/stop/serve + 环境变量）和
  keeper 的规则，而不是配置编辑器。

## Codex（`codex`）

- 目录：绝对 `$CODEX_HOME`，否则 `~/.codex`；文件 `config.toml`。
- 写入（`putProvider` + `set` 的 asProvider 分支）：

  ```
  model_providers.magpie.name                     = "magpie"
  model_providers.magpie.base_url                 = <gateway>/v1
  model_providers.magpie.wire_api                 = "responses"
  model_providers.magpie.experimental_bearer_token = <key>
  model_providers.magpie.http_headers             = { x-openai-actor-authorization = "magpie" }
  model_provider = "magpie"
  model          = <model>
  openai_base_url = <gateway>/v1        （仅在原本为空或是同一个值时）
  删除 model_catalog_json，当它指向 magpie 自己的清单文件
  ```

  provider 表逐键写：用户加在 `[model_providers.magpie]` 里的未知键保留；已有
  `http_headers`（内联或子表）时不再动它（代价是该模型可能拿不到 Codex 的
  image_gen 工具，Go 会把 header 并进表里）。`model_catalog_json` 永远删除
  magpie 的清单名：文件缺失会让 Codex 整个配置加载失败，留着旧清单又会展示
  OFM 未必提供的模型。本移植不写 `magpie-models.json`（需要 `codexcat` 的
  窗口/effort/tier 数据）；Codex 的 `/model` 用它自己的清单，选中的模型照常
  运行（未知 slug 只是回落到默认元数据）。
- 保留：注释、其它 `[model_providers.*]`、`[mcp_servers.*]`、顶层其它键、表内
  未知键、用户自己的 `openai_base_url` 与 `model_catalog_json`。
- 不写：beside-the-sign-in 的接法（`openai_base_url` 且 provider 仍是
  `openai`）与 `requires_openai_auth`——它们取决于 `auth.json` / Codex 应用的
  账号状态（`codexChatGPTKnown`、`codexUsedUp`、`codex.out`），本移植一律把
  magpie 作为 provider；代价是 Codex 应用里账号显示为 magpie，而 Go 在有
  ChatGPT 登录时会保留账号。另外未移植：`codex -p magpie` 的 profile 接法
  （Magpie 设置）、subagent/memories/compaction 设置、threads 数据库迁移、
  `models_cache.json` 失效标记。
- 已知限制（共享编辑器）：Codex 的 TOML 里若是多行字符串或 `[[...]]` 数组表，
  `formats.mjs` 会以 `CONFIG_UNSUPPORTED_SYNTAX` 拒绝整次连接（fail closed，
  不会写坏文件）。这与其它 TOML 适配器一致。

## Gemini CLI（`gemini`）

- 文件：`~/.gemini/settings.json` 与 `~/.gemini/.env`（`geminiIn`）。
- 写入（`setModel` 的 magpie 分支）：

  ```
  .env:           GOOGLE_GEMINI_BASE_URL=<gateway 源站>   （不带 /v1）
                  GEMINI_API_KEY=<key>
  settings.json:  security.auth.selectedType = "gemini-api-key"
                  model.name = <model>                   （不带 magpie/ 前缀）
  ```

- dotenv 编辑按 `edit/env.go` 的语义：行语法 `^\s*(export\s+)?KEY\s*=`；同名
  多行时改最后一行（dotenv 读者取最后一行）；没有则插在最后一个 `KEY=` 行之
  后；需要时按 Go 的规则加引号（含空格/`#`/引号/`$` 用单引号，含单引号或换行
  时用双引号转义）；CRLF 文件保持 CRLF；其余行（注释、用户变量）逐字节保留。
  不写 Go 的 `markEnv` 注释（那会给用户的 `.env` 加标记行）。
- 保留：settings.json 的注释与其它键（`theme` 等）、`.env` 的全部其它内容。
- 检测：只有 PATH 上的 `gemini`；`~/.gemini` 本身不算（Antigravity 也用这个
  目录，`gemini_detect_test`），目录被一个文件占住时直接为否（`Taken`）。
- 不写：`~/.gemini/.env` 之外的 provider 借用（`magpieKey()` 从 Magpie 的
  provider 列表借 Google key 的逻辑）、auth 字段的其它选项（那是用户手动选择
  的 "provider" 字段，不属于连接动作）。

## Antigravity CLI（`agy`，拒绝写入）

- 上游事实：agy 只从环境变量（`GOOGLE_GEMINI_BASE_URL`、`GEMINI_API_KEY`，
  没有 `.env` 文件）和启动参数拿网关；`settings.json` 里只有
  `modelProvider` / `model` / `customModelsConfig` 这类"模型"内容。带
  `modelProvider: "gemini"` 的 settings.json 会让每次 agy 都去要 API key 并
  失去 remote control，所以 Magpie 不再写它，而是写自己的
  `~/.gemini/antigravity-cli/magpie-settings.json`（`--settings` 传入的那个
  会话的设置）**加上**每个 shell profile 里的 `agy` 函数
  （`magpie agy run`，由它注入两个变量与 `--model`）。
- 拒绝依据：文件适配器只能写前半份。只写 `magpie-settings.json` 时，普通
  `agy` 既不读它也没有两个变量，会回到 Google 后端（或索要 key），界面却会
  显示"已连接"——比不连接更糟。shell 函数属于 Magpie 的
  `update.ShellFunction` / `magpie agy run` 启动器能力，本适配器无法安装。
  因此 `apply()` 抛 `ADAPTER_UNSUPPORTED`，检测与路径照上游移植。
- 若要支持：需要 OFM 侧的启动器（`agy --settings … --model …` + 两个环境
  变量），以及可选的 shell 函数安装；那时再写 `magpie-settings.json` 才有意义。

## 验证

```
node --test packages/standalone/agent-adapters/tests/claude.test.mjs \
  packages/standalone/agent-adapters/tests/claude-desktop.test.mjs \
  packages/standalone/agent-adapters/tests/claude-science.test.mjs \
  packages/standalone/agent-adapters/tests/codex.test.mjs \
  packages/standalone/agent-adapters/tests/gemini.test.mjs \
  packages/standalone/agent-adapters/tests/agy.test.mjs
```

结果：30 个用例全部通过（7 + 6 + 3 + 6 + 5 + 3）。覆盖：连接后的精确字段、
断连后字节完全一致（或新建文件被删除）、坏配置零写入、未知键/注释/其它
provider 存活、平台与环境变量路径分支、MSIX 双套目录、`_meta.json` 不重复、
用户策略不被覆盖、dotenv 的引号/CRLF/重复键、两个拒绝路径（不写任何文件）。

## 合并提示与风险

1. `registry.mjs` 未改。本树里的 registry 已改为自动加载 `adapters/*.mjs`
   （工作区其它 wave 的改动），因此这六个文件已自动进入 `ADAPTERS`；
   `scripts/agent-adapters-test.mjs` 里 `rows.length` 的断言（31）已过期
   （当前目录实际 89 个），需要由维护者随注册数更新，与本批无关。
2. Claude Code 的 `model` 写成 `"sonnet"` 是上游语义（tier 别名），不是笔误；
   若无 catalog 也照此写——Claude Desktop 的 Code tab 依赖这个别名。
3. Codex 一律"magpie 作为 provider"，与上游在 ChatGPT 登录时的 beside 接法
   不同；若要让 Codex 应用保留 ChatGPT 账号，需要 `auth.json`/账号状态与
   `requires_openai_auth` 的移植，以及 OFM 网关对 Codex 自有模型的转发。
4. `claude-desktop` 的 profile id、seed 策略与 Go 相同；差异是导入的网关
   profile 会被取代、`inferenceModels`/tier/局域网地址/locale 不写。
5. `agy` 与 `claude-science` 需要有进程/启动器能力的宿主，不是配置编辑器能
   补的；两者都在 `apply()` 明确拒绝，不会留下半份配置。
