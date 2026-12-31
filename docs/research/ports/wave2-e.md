# Wave 2E 移植报告：hermes / ante / astrbot / qwenpaw / openclaw / grok

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮只新增六个适配器、六个测试与本文；
未修改 `registry.mjs`、`runtime.mjs`、`helpers.mjs`、UI，未执行任何 git 操作，
未联网。

六个适配器都按 Go 的构造函数逐个读完了 detect / path / apply 相关 helper
（`appdir.*`、`place.*`、`agentDir`、`sharedModels`、`keyAt`、`withVia` 等），
写入的真实字段以 Go 写出的为准；ctx 不含 Magpie 的模型目录，所以目录派生的
字段（窗口、价格、图片、思考档位、模型清单）一律省略或按 Go 的“未知”分支处理，
从不臆造。凭据只进配置文件，错误只带固定错误码。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| hermes | 已实现（有界 YAML） | `~/.hermes/config.yaml` + 每个 profile 的 `config.yaml` | 配置文件 / profile 目录 / PATH `hermes`、`hermes-agent` |
| ante | 已实现 | `catalog.json` + `settings.json` | `catalog.json` / `~/.ante` / PATH `ante` |
| astrbot | 已实现 | `<root>/data/cmd_config.json` | 配置文件 / `data` 目录 / PATH `astrbot` |
| qwenpaw | 已实现 | `agent.json` + `<secret>/providers/custom/magpie.json` | `agent.json` / 工作目录 / PATH `qwenpaw` |
| openclaw | 已实现 | `openclaw.json` | 配置文件 / state 目录 / PATH `openclaw` |
| grok | 已实现 | `config.toml` | 配置文件 / `~/.grok` 目录 |

## hermes

- 路径（`hermesIn` / `hermesActive` / `hermesRoot`）：`%LOCALAPPDATA%\hermes`
  （Windows，`LOCALAPPDATA` 缺失时 `~/AppData/Local/hermes`），其他平台
  `~/.hermes`；`HERMES_HOME` 为绝对路径时改用它，若它落在
  `<root>/profiles/<name>` 则该 profile 就是连接对象；否则看
  `<root>/active_profile`（BOM 与空白剥离，`default`、非法名、`.deleted`
  墓碑都不算 live），再退回 home 本身。
- 写入 `providers.magpie`：`name`（已有非空则保留）、`base_url`（网关
  `/v1`；`api_mode`/`transport` 已是 `anthropic_messages` 时是网关根，
  `api_mode` 也按用户设置保留）、`api_key`（已有 `${VAR}` 引用原样保留，
  与 Go 无法解析引用时的取舍一致）、`extra_headers.User-Agent:
  hermes-agent`、`models` 块序列；连接的那份再写 `model.provider: magpie`
  与 `model.default: <ref>`。其余 profile 只补 provider，不动它们自己的模型
  （`hermesOthers`），一次连接写入全部已存在的 profile 配置。
- YAML 处理：自带有界块编辑器（只支持块映射/块序列/单行 flow 与块标量，
  且只改动自己拥有的行）。注释、其他 provider、magpie 条目里用户加的键
  （`default_model`、`key_env`、`key_cmd`、`request_timeout_seconds`、
  `extra_body`、`context_length`、`enabled`）逐字节保留；无关的 flow 集合、
  块标量、映射序列原样跳过。锚点/别名/标签、跨行 flow、Tab 缩进、多文档、
  重复键在写第一份文件前拒绝（`ADAPTER_CONFIG_UNSUPPORTED` /
  `ADAPTER_CONFIG_MALFORMED`）；所有触及文件先全部解析、校验目标字段，
  再统一落盘，任一失败则整轮不写。
- 限制（有证据的省略）：
  1. `magpie-anthropic` 第二个条目不写：哪些模型该走 Messages 来自
     `hermesSplit` 的目录 `APIs`，本移植没有目录，全部模型写进 `magpie`
     （chat completions，网关对所有模型都接受）。文件里已有的
     `magpie-anthropic` 不动。
  2. `hermesPrefix`（bili 之类本地代理前缀）不保留，`base_url` 写回网关
     自身地址。
  3. `models` 只写所选模型（Go 写整个目录）；`hermesBack` / `hermesFollow`
     的跨 profile 模型跟随未移植（需要目录与 stash）。

## ante

- 路径（`anteDir`）：`ANTE_HOME`（trim 后必须绝对，相对名按 Go 的 `getenv`
  视为未设），否则 `~/.ante`；`catalog.json` 与 `settings.json` 同目录。
- 写入 `providers.magpie`：`display_name`/`base_url`（网关 `/v1`）/
  `wire_style: OpenAiCompatible` 与 `preferred_models`（所选模型）；
  用户在该条目里的 `auth`、`http_headers`、`extra_body`、
  `stream_idle_timeout_secs` 等键保留（`theirsKept` 语义）。
  `settings.json` 写 `provider: magpie` 与 `model: <ref>`，其他键保留。
- 不写 auth 块：网关只听 loopback、本机任意 token 都收，Ante 也把无 auth
  的 provider 当作已认证（`ante.go` 头注释）。
- 限制：`preferred_models` 每项只写 `id`；`display_name`/`context_limit`/
  `max_tokens`/`supported_efforts` 来自目录（`anteModelJSON`、
  `anteEfforts`），省略而不是编造。

## astrbot

- 路径（`astrbotRoot`）：`ASTRBOT_ROOT`（绝对），否则
  `~/.astrbot/data/cmd_config.json` 存在时用 `~/.astrbot`，否则
  `~/.astrbot` 是文件（`astrbot init` 的标记）时用 home，否则
  `~/astrbot` 或 `~/AstrBot` 有 `data/cmd_config.json`/`.astrbot` 时用它，
  否则 `~/.astrbot`。文件带 UTF-8 BOM，读出剥掉、写回补上，BOM 字节保留。
- 写入：`provider_sources` 追加 `magpie`（`openai` /
  `openai_chat_completion` / `chat_completion`、`key: [<gateway key>]`、
  `api_base` 网关 `/v1`、`timeout: 120`、`proxy: ""`、
  `custom_headers: {}`）；`provider` 追加 `magpie/<ref>`（`modalities`
  `["text","tool_use"]`、`custom_extra_body: {}`、`max_context_tokens: 0`）；
  默认模型写 `agent_runner.config.model.provider_id`，文件没有
  `agent_runner` 时写 `provider_settings.default_provider_id`。
- 保留：用户自己的 source/model 条目原样保留（顺序不变，
  `astrbotKeep`：magpie 条目里非 owned 的键——`enable`、`timeout`、
  `proxy`、`custom_headers`、`custom_extra_body` 等——保留）。
- 拒绝：文件不存在（先启动一次 AstrBot）、缺 `provider_sources`
  （4.10 之前的 AstrBot）都抛 `ADAPTER_CONFIG_UNSUPPORTED`；非 JSON、
  `provider_sources`/`provider` 不是数组抛 `ADAPTER_CONFIG_MALFORMED` /
  `ADAPTER_CONFIG_SCHEMA`，文件字节不变。Go 的 `.before-magpie` 备份不写：
  journal 已按字节快照恢复，避免断开后留下多余文件。
- 限制：`max_context_tokens` 写 0（AstrBot 自行查窗口）；图片能力不声明
  （目录未知，写了会误删图片）。

## qwenpaw

- 路径（`qwenpawWorking` / `qwenpawSecret`）：工作目录
  `QWENPAW_WORKING_DIR`（`~`/`~/` 展开，其余必须绝对），否则存在
  `~/.copaw` 时用它，否则 `~/.qwenpaw`，能解析符号链接就解析；secret 目录
  `QWENPAW_SECRET_DIR`（环境或工作目录 `.env`，`homePath` 规则），否则
  `<工作目录>.secret`。`agent.json` 在默认 agent 的 workspace（`config.json`
  的 `agents.profiles.default.workspace_dir`，相对路径按工作目录解析）。
- 写入 `<secret>/providers/custom/magpie.json`：`id`/`name` `magpie`、
  `base_url` 网关 `/v1`、`chat_model: OpenAIChatModel`、`is_custom: true`、
  `api_key`（明文，QwenPaw 下次启动自行加密）、
  `extra_models: [所选模型]`，以及 Go 补的默认键
  （`enabled`、`support_model_discovery`、`support_connection_check`、
  `models`、`generate_kwargs`、`custom_headers`、
  `snapshot_schema_version`）。`agent.json` 的 `active_model` 写
  `{provider_id: "magpie", model: "<ref>"}`，对象里其他键保留。
- 保留：provider 文件的未知键（`custom_headers`、生成参数等）；模型条目里
  非 owned 的键与 `config_overrides` 点名的 owned 键保留
  （`qwenpawProviderJSON` / `qwenpawModelOwned`）。
- 拒绝：`agent.json` 不存在、`backend` 不是 `qwenpaw`（ACP）→
  `ADAPTER_CONFIG_UNSUPPORTED`；坏 JSON 抛 `ADAPTER_CONFIG_MALFORMED`，
  两个文件都不动。
- 限制：目录字段（窗口、输出上限、`thinking_param_style`/
  `reasoning_effort_options`）省略；已加密的 `ENC:` key 读不回，重连时改写
  为明文新 key（Go 靠 stash 判断“是否自己写的”，本移植没有 stash）；
  `extra_models` 只保留所选模型（Go 写整个目录）。

## openclaw

- 路径（`openClawPaths`）：`OPENCLAW_HOME`（`~` 展开，
  `undefined`/`null`/相对名视为未设）→ `~/.openclaw[-<profile>]`
  （`OPENCLAW_PROFILE` 非 `default` 且符合 `profile-utils` 名字）→
  `OPENCLAW_STATE_DIR` → `OPENCLAW_CONFIG_PATH`。
- 写入：`models.providers.magpie.{baseUrl`（`/v1`）`, api:
  "openai-completions", apiKey, models}`（每个键单独替换，未知键不动；
  模型条目 `{id, name, reasoning: false, input: ["text"],
  contextWindow: 128000}`，与已有同 id 条目的未知键合并）；
  `agents.defaults.model` 是对象时改 `primary`（保留 `fallbacks`），否则
  写字符串；`agents.defaults.models` 是对象时补
  `"magpie/<ref>": {}`；非空 `modelPolicy.allow` 里没有任何 magpie 项时
  追加 `"magpie/*"`。
- 保留：`timeoutSeconds`、`headers`、模型条目的 `maxTokens` 等用户键。
- 拒绝：空文件按空对象处理（与 `openclaw.go` 一致）；非 JSON/JSONC
  （JSON5 裸键、注释跨行等）抛 `ADAPTER_CONFIG_MALFORMED`，字节不变；
  `models`/`agents` 等中间节点类型不对同样拒绝。
- 限制：`reasoning` 恒为 false、`input` 无 `image`、未知窗口用
  128000（`unknownWindow(openClawContext)` 的兜底值）；Go 的
  `$include` 与 per-agent 模型本来就不接。

## grok

- 路径（`grokDir`）：`GROK_HOME`（必须绝对），否则 `~/.grok`；
  `config.toml`。
- 写入：`[model."magpie/<ref>"]` 表 `model`、`name`（用户已有非空 name
  保留）、`base_url` 网关 `/v1`、`api_key`、`api_backend:
  "chat_completions"`；`[models] default = "magpie/<ref>"`；
  `[features] campaigns = false`（Go 的 `ownDefault`：不让 xAI 的
  launch campaign 覆盖默认模型）。缺 `[models]`/`[features]` 时先补空表头
  再写键，所以重复 apply 字节稳定；文件里已有 `models = {…}` 内联表时
  拒绝（`ADAPTER_CONFIG_UNSUPPORTED`）。
- 保留：用户自己的 `[model."…"]` 表、magpie 表里的 `context_window`、
  `auto_compact_threshold_percent`、自定义 `name` 等未知键。
- 拒绝：坏 TOML 抛 `ADAPTER_CONFIG_MALFORMED`，字节不变。
- 限制：`context_window` / `auto_compact_threshold_percent` /
  `reasoning_efforts` 与 `api_backend` 都依赖目录，省略（Grok 用自己的
  默认），`api_backend` 固定 chat completions；`default_reasoning_effort`
  的就近迁移（`catalog.NearestEffort`）未移植。

## 验证

```
node --test packages/standalone/agent-adapters/tests/ante.test.mjs \
  packages/standalone/agent-adapters/tests/astrbot.test.mjs \
  packages/standalone/agent-adapters/tests/openclaw.test.mjs \
  packages/standalone/agent-adapters/tests/grok.test.mjs \
  packages/standalone/agent-adapters/tests/qwenpaw.test.mjs \
  packages/standalone/agent-adapters/tests/hermes.test.mjs
```

结果：47 个用例全部通过。整套适配器测试（含既有 30 个适配器）304 个用例，
303 通过、1 个既有 skip、0 失败。

覆盖：临时 HOME/env 下的精确字段；断开后原始字节（或 Go 会删掉的新建文件
不存在）；坏配置零写入；无关键与注释存活；`${VAR}` 引用、`ENC:` key、
`api_mode: anthropic_messages`；多 profile（active_profile 粘滞、`.deleted`
墓碑、非 active profile 模型不动）；BOM（AstrBot）、CRLF、无结尾换行；
重复 apply 字节稳定；路径矩阵（Windows `LOCALAPPDATA`/`APPDATA`、
`XDG`、各 `*_HOME` 绝对/相对、`~/` 展开、profile 名与令牌）；
`OPENCLAW_PROFILE`/`STATE_DIR`/`CONFIG_PATH`；`QWENPAW_WORKING_DIR` 与
`.env` 里的 `QWENPAW_SECRET_DIR`；`~/.copaw` legacy；ACP backend 与
“应用还没写过配置”的拒绝路径。

## 合并提示

- registry 未改：合并时把这六个加进 `ADAPTERS` 即可
  （`pick(anteModule)`、`pick(astrbotModule)`、`pick(qwenpawModule)`、
  `pick(openclawModule)`、`pick(grokModule)`、`pick(hermesModule)`）。
  适配器都导出 `default` 与具名导出，返回值均为
  `[{file, format, before}]`，与 runtime 的 journal/字节恢复协议一致；
  hermes 一次返回多份（active + 各 profile），runtime 逆序恢复。
- 共同限制：ctx 不含 Magpie 的目录，所有目录派生字段省略；六个适配器都不
  写日志、不带凭据进错误，错误码只用 `ADAPTER_*` 固定字符串（共享编辑器
  的 `CONFIG_*` 错误在各自 `editJson`/`editToml` 里转换成对应
  `ADAPTER_CONFIG_*`）。
