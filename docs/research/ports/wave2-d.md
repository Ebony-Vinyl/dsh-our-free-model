# Wave 2-D 移植报告：dsh / dsbot / reasonix / commandcode / omp / devin

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮只新增
`adapters/{dsh,dsbot,reasonix,commandcode,omp,devin}.mjs`、
`tests/{dsh,dsbot,reasonix,commandcode,omp,devin}.test.mjs` 和本报告；
未修改 registry、runtime、helpers、UI。devin 按源码证据是
`ADAPTER_UNSUPPORTED`，其余五个按源码移植。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| dsh | 已实现（无 catalog 的子集） | `profiles/*/cordis.patch.yml`、`cordis.patch.yml`（家目录层，仅已有条目时）、`settings.yaml`、`.env`、`.credentials.yaml` | `DSH_HOME` / `~/.dsh` 目录 / lead patch list / PATH 上的 `dsh` |
| dsbot | 已实现（同上，另有数据目录解析） | 同上，位于应用数据目录、profile `ds-bot` | 数据目录 / `locations.json` / `profiles/ds-bot` 的 patch list |
| reasonix | 已实现（无 catalog 的子集） | `config.toml`（`[[providers]]` + `default_model` + `desktop.provider_access`）、`.env` | `REASONIX_HOME` / 配置目录 / PATH 上的 `reasonix*` |
| commandcode | 已实现（无 catalog 的子集） | `providers.json`、`settings.json` | 两个文件 / 配置目录 / PATH 上的 `command-code` 等 |
| omp | 已实现（无 catalog 的子集） | `models.yml`（`providers.magpie`）、`config.yml`（`modelRoles.default`、`enabledModels`） | `config.yml`/`config.yaml` / agent 目录 / — |
| devin | `ADAPTER_UNSUPPORTED` | 不写 | `config.json` / PATH 上的 `devin` |

所有 YAML/TOML/JSON 文件都是**行级、按块**编辑：只重写 magpie 自己的条目，
其它条目、其它 provider、未知键和注释保留原字节；写第一个文件之前先解析全部
目标文件，坏配置整轮拒绝。断开由 runtime 的 journal 整文件快照恢复
（connect 新建的文件被删除），不依赖任何 stash/state 文件。

## dsh

- 路径（`dshHome`，dsh.go:3006）：`DSH_HOME`，否则 `~/.dsh`。profile 的
  patch list 是 `<dir>/profiles/*/cordis.patch.yml`，`web` 优先
  （`dshProfiles`，dsh.go:366）。
- 没有 profile 时：新建 `profiles/web/cordis.patch.yml`，先写 dsh 自己的
  profile 模板（`dshProfileTemplate`/`dshMakeProfile`）再改。Go 在检测到
  桌面应用时新建的是 `profiles/desktop`（`dshDesktopFile`）；本运行环境没有
  应用清单，新建一律 web profile（CLI 的首个内置 profile）。桌面应用已存在
  自己的 profile 时会被正常列出并接线。
- profiles 为空且存在 `config.yaml`：这是 0.1.5 之前把同一列表写进
  `config.yaml` 的布局（`dshBeforeProfiles`），本移植拒绝
  （`ADAPTER_UNSUPPORTED`），不猜版本、不写旧布局。
- 写入（`dshSetLocked` 1390 / `dshSetFile` 1781 / `dshPutRoute` 1870 /
  `dshPutProviders` 1919）：
  - 每个 profile 的 `llm-pi-ai` 条目：`config.providers.magpie` =
    `displayName: Magpie`、`apiKeyEnv: MAGPIE_GATEWAY_KEY`、`api`（文件里已是
    三种网关协议之一则保留，`dshAPI`；否则 `openai-completions`）、
    `baseURL: <gw>/v1`（`dshBaseURL`）、`models: [{id, name}]`、
    `streamIdleTimeoutMs`（已有值保留，否则 600000）、同模型 `compat` 子树
    （协议相同才搬，`dshKeepCompat`）。
  - `providers.magpie-responses`、`providers.magpie-anthropic` 删除：
    没有 catalog 时模型只落在第一条 route，`dshPutProviders` 对没有模型的
    route 也是这样。
  - `agent-default-model` 整条目重写（`dshDefaultLines` 2441）：
    `provider: magpie`、`model: "<model>"`；不带 `reasoningEffort`（没有
    catalog 就没有可选的档位）。
  - `.env`：`MAGPIE_GATEWAY_KEY=<gw key>`（`dshEnv` 1462）。
  - `.credentials.yaml`：只在不存在、空、或 `version: 1` 布局时写
    `refs.MAGPIE_GATEWAY_KEY`（`dshCreds`/`dshCredsOurs` 1500）；别的布局是
    dsh 自己的，不动。
  - `settings.yaml`：deepseek-acp 只读这个文件，所以写
    `llm-pi-ai.providers.magpie`（`dshSettingsRoute` 1590）；同时删除 0.1.x
    遗留的 `agent-default-model`（它在 settings 里会压过 profile，
    `dshSetLocked` 末尾）。
  - 家目录层 `<dir>/cordis.patch.yml`：仅当它**已有** `llm-pi-ai` 的 config
    条目时镜像 route 与 start（`dshMirrorHome` 581）；Go 不加它没有的条目，
    这里同样不加。
- 保留：其它 patch 条目、`providers` 下的其它 route、注释、CRLF、末尾无换行。
- 拒绝（写任何文件之前）：YAML 锚点/别名/标签、非空 flow 集合、块标量、Tab
  缩进、多文档、条目不是映射、`config.yaml` 旧布局、**任何**目标文件解析失败。
  Go 对读不出的 `settings.yaml` 是跳过（`return nil`）；这里按 OFM 的坏配置
  规则整轮拒绝。
- 未移植：catalog 的 `contextWindow`/`maxTokens`/`input`/`reasoningEfforts`、
  按模型原生 API 分到三条 route、`dshProfilesCompat`、
  `settings.yaml.imported` → `.imported.kept` 的备份、旧名
  `MAGPIE_API_KEY` 的清理（只清确定是 magpie 写的值，本移植没有判断依据，
  故不删用户的键）。

## dsbot

- 数据目录（`dsbotHome`，dsbot.go:49）：`DS_BOT_HOME` → `DS_BOT_SHELL_DATA`
  → `<config>/DS Bot`（当 DS Bot 没有 `locations.json` 且
  `<config>/DeepSeek Bot` 存在时用旧名）→ 读 `<userData>/locations.json` 的
  `dataDir`；没有 `locations.json` 时是 `~/.ds-bot`；`locations.json` 读不出
  或没有 `dataDir` 时目录未知，connect 拒绝（`ADAPTER_PATH_UNAVAILABLE`），
  不写到一个应用不用的目录。
- 文件（`dsbotFile`，dsbot.go:35）：`<dir>/profiles/ds-bot/cordis.patch.yml`；
  其余与 dsh 同一套 `wireDsh`（route、start、家目录层、settings、`.env`、
  `.credentials.yaml`）。
- 检测：Go 用“应用已安装”（`HasApp`，注册表/应用包）。本运行环境没有应用
  清单，改为读同一批真实证据：`DS_BOT_HOME`、数据目录内容、`locations.json`、
  `profiles/ds-bot` 的 patch list。只影响“装了但从未打开”的那一行是否显示，
  一旦目录存在，接线与 Go 相同。

## reasonix

- 路径（`reasonixHome`，reasonix.go:574）：`REASONIX_HOME`；Windows 且
  `APPDATA` 存在时 `%APPDATA%/reasonix`；否则 `~/.reasonix`。文件
  `config.toml`、`.env`。
- 写入（`reasonixIn` 86 / `reasonixCatalogAt` 636）：
  - `[[providers]]`：`name = 'magpie'`、`kind = 'openai'`、
    `base_url = '<gw>/v1'`、`api_key_env = 'MAGPIE_REASONIX_API_KEY'`、
    `models = ['<model>']`、`default = '<model>'`、
    `reasoning_protocol = 'openai'`、`no_proxy = true`。
  - 顶层 `default_model = 'magpie/<model>'`（写在第一个表头之前，已有则原位替换）。
  - `[desktop]` 有 `provider_access` 时追加 `'magpie'`（Go 只在列表已存在时加）。
  - `.env`：`MAGPIE_REASONIX_API_KEY=<gw key>`；key 不进 config.toml，也不进日志。
- 所有权（`checkOwner`）：以下都在写之前拒绝为 `ADAPTER_CONFIG_CONFLICT`：
  一个不是 magpie 写的 `magpie` provider；别的 provider 使用
  `MAGPIE_REASONIX_API_KEY`；`.env` 里重复赋值该键；`.env` 里已有该键
  （不是 magpie 建的）。runtime 在重连前会先恢复上一轮快照，所以正常重连不会
  撞上自己写的键。
- 保留：其它 provider、其它顶层键、其它表、注释；只替换 magpie 的数组表和
  `default_model` 行、`provider_access` 的数组值、`.env` 的那一行。
- 拒绝：多行数组/多行字符串/多行内联表、`providers = [...]` 内联数组、重复
  单表、无法解析的行（`ADAPTER_CONFIG_UNSUPPORTED`/`ADAPTER_CONFIG_MALFORMED`）。
- 未移植：`model_overrides`（vision/context/output/supported_efforts）与
  `effort` 需要 catalog；本移植不写这两项，而不是把模型标成“没有思考档位”。

## commandcode

- 路径（`commandCodeIn`，commandcode.go:29）：`~/.commandcode/settings.json`
  与 `~/.commandcode/providers.json`。
- 写入（`ccProviderJSONAt` 151）：
  - `providers.json` 的 `provider.magpie`：
    `{name: "magpie", api: "openai-completions", baseURL: "<gw>/v1",
    apiKey: false, models: {"<model>": {name: "<model>"}}}`。
  - `settings.json`：`model = "magpie/<model>"`、`modelProvider = "magpie"`。
- `apiKey: false` 是源码原样：magpie 的网关收任意 key，而 Command Code 拒绝
  写出来的 key（`ccProviderJSONAt` 注释）。
- 保留（`theirsKept`/`mergeTheirs`，sync.go:147）：`provider.magpie` 里用户
  自己加的键保留（对象递归合并），`models` 整体归 magpie；其它 provider、
  `settings.json` 的其它键（如 `reasoningEffort`、主题）不动。
- 拒绝：两个文件里任一坏 JSON、`providers`/`provider` 类型不对，都在写之前
  拒绝（两文件都不写）。
- 未移植：catalog 的 `contextWindow`/`maxOutput`/`reasoning`/
  `reasoningEfforts`（Command Code 只从这个文件读窗口与输出上限，缺省时按
  200K 处理）。

## omp

- 目录（`ompDir`，omp.go:128）：`~/$PI_CONFIG_DIR` 或 `~/.omp` 之下；
  `OMP_PROFILE`（设了就用，哪怕值是 `default`）→ `PI_PROFILE`，合法 profile
  名时 `<root>/profiles/<name>/agent`；否则绝对的 `PI_CODING_AGENT_DIR`；
  否则 `<root>/agent`。配置文件名优先 `.yml`，其次 `.yaml`（omp 自己也是先读
  yml 再回落 yaml）。
- 写入：
  - `models.yml` 的 `providers.magpie`（`ompProviderAt` 726 + `ompKept` 872）：
    `baseUrl: <gw>/v1`、`api: openai-completions`、`apiKey: <gw key>`、
    `headers.User-Agent`（用户自己的非 magpie UA 保留，否则写 `omp`，
    `ompUserAgent("")`）、`models: [{id, name}]`。旧的 `auth` 与旧 key 一并去掉
    （Go 在 loopback 上写 `auth: none`；本运行环境不能判断地址是否就是网关
    自身的 loopback token，因此写 key、省 `auth`，两种网关都收）。
  - `config.yml`：`modelRoles.default = magpie/<model>`；`enabledModels`
    （omp_scope.go:97）只在已有 plain 条目且没有一个覆盖该模型时动：magpie
    模型写成 `magpie/**`（替换早先逐条写入的 magpie 模型），用户自己用 glob
    或思考档位选了 magpie 模型时只追加当前模型。
- 保留：`models.yml` 里 provider 的未知键（`modelOverrides`、`discovery`、
  `disableStrictTools`、`remoteCompaction`、自定义 headers）、其它 provider、
  `config.yml` 的其它角色与键（`advisor.enabled` 等）。
- 未移植：catalog 的 `contextWindow`/`maxTokens`/`input`/`thinking`/`cost`、
  按 API 分流（Responses/Messages/Gemini）、omp 版本相关的 `max`/UA/compat、
  带 `path` 的 scoped `enabledModels`（是用户的，保持原样）。
- 拒绝：坏 YAML、非映射的根、YAML 本编辑器不支持的语法（同 dsh）。

## devin（拒绝写入）

- 路径（`devin`，devin.go:24）：`~/.config/devin/config.json`，Windows 且
  `APPDATA` 存在时 `%APPDATA%\devin\config.json`；配置键只有 `agent.model`。
- 拒绝依据（源码）：
  1. `devin.go` 只用 `jsonGet/jsonSet` 写 `agent.model`，没有 base URL、
     api-key 环境变量或 provider 条目可写；
  2. 它的模型是 Devin 自己的 families（`provider.DevinFamilies` /
     `devin models list --format json`），不是 magpie catalog；
  3. 它的“effort”不是配置键，而是模型 id 的变体后缀（`claude-opus-5-5-high`，
     `devinSplit`/`DevinPick`）。
  把网关地址写进去就是发明 Devin 不读的字段，因此 `apply()` 抛
  `ADAPTER_UNSUPPORTED`，`path`/`detect` 仍移植。

## 验证

- `node --check` 六个 adapter 全部通过。
- `node --test "packages/standalone/agent-adapters/tests/{dsh,dsbot,omp,reasonix,commandcode,devin}.test.mjs"`
  ：32 个测试全部通过。
- 经真实 runtime + 自动发现的 registry 做冒烟：dsh / omp / reasonix /
  commandcode 的 connect → journal → disconnect 往返正常，devin 抛
  `ADAPTER_UNSUPPORTED`。
- 全量目录测试随并行批次变化：本批文件加入前是 235 个（234 通过、1 skipped、
  0 失败）；并行批次写入后同一命令报 282 个、279 通过，失败的 2 个都在
  `openclaw.test.mjs`（另一批的文件），与本批六个适配器无关。
- 测试覆盖：connect 字段精确断言、断开恢复原始字节或删除新建文件、坏配置
  字节不变、无关键/注释/其它 provider 存活、路径与检测证据。
