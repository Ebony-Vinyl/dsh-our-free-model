# Batch E 移植报告：goose / stepcode / mothx / penguin / aside

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮未修改 registry、runtime、helpers、UI；
openChamber 按修正归 batch A，不在本轮。penguin、aside 为有证据的
`ADAPTER_UNSUPPORTED`，其余三个按源码移植。

## 总览

| id | 状态 | 写入文件 | 检测证据 |
| --- | --- | --- | --- |
| goose | 已实现 | `config.yaml` + `custom_providers/magpie.json` | 配置目录（agentDir）或 PATH 上非 Go 程序的 `goose` |
| stepcode | 已实现 | `config.toml` + `models.json` | `agentDir(stepcodeDir)`（Go 覆盖了默认检测） |
| mothx | 已实现 | `settings.json` | 配置文件 / 配置目录 / PATH `mothx` |
| penguin | `ADAPTER_UNSUPPORTED` | 不写 | 项目配置文件 / `~/.penguin` / PATH `penguin` |
| aside | `ADAPTER_UNSUPPORTED` | 不写 | 当前账号 `settings.json` / `~/.aside` / PATH `aside` |

## goose

- 路径（`gooseIn`，agents.go:1819）：Windows 且 `APPDATA` 为绝对路径时为
  `%APPDATA%\Block\goose\config\config.yaml`；否则 `<XDG_CONFIG_HOME 或
  ~/.config>/goose/config.yaml`。`~` 开头的环境变量按 Go 的行为忽略。pinned
  源码没有 darwin 分支，因此 macOS 也走 `~/.config`（矩阵里的
  `Library/Application Support` 不是这一版的实现）。
- 写入：
  - `custom_providers/magpie.json`：`name/engine/display_name/description/
    api_key_env/base_url/headers.Authorization/requires_auth/
    skip_canonical_filtering/dynamic_models/models`，其中 `models` 为所选模型，
    `reasoning` 按 `goose.go` 的 `gooseThinks` 正则由模型 id 推导。
  - `config.yaml`：按 `setGooseModel` 的两种布局写。旧布局写
    `GOOSE_PROVIDER` / `GOOSE_MODEL`；已有 `providers` 或
    `active_provider` 时写 `active_provider: magpie`、
    `providers.magpie.{enabled,model,configured}`，并删除旧扁平键。
- 保留：`gooseProviderKept` 语义——用户自己的 `display_name`、`headers` 与其他
  未知键（`timeout_seconds`、`toolshim` 等）保留；`models` 归 Magpie。
- YAML 处理：只做块映射的行级编辑，不序列化整份文件。注释、扩展、其它
  provider 的全部字节不动。遇到锚点/别名/标签、flow 集合、目标键上的块标量、
  多文档、Tab 缩进、重复键或无法解析的映射时在写第一份文件之前拒绝
  （`ADAPTER_UNSUPPORTED` 或 `ADAPTER_CONFIG_MALFORMED`），并对结果重新解析、
  校验目标字段后才落盘。CRLF 与文件末尾无换行均按原样拼接。
- 限制：`context_limit` 来自 Magpie 目录，本移植的 ctx 没有目录，故省略
  （Go 也只在 `m.Context > 0` 时写）。

## stepcode

- 路径（`stepcodeDir`，stepcode.go:29）：绝对 `STEP_CODING_AGENT_DIR` 的父目录；
  否则 `STEPCODE_CONFIG_DIR` 拼在 home 下；否则 `~/.stepcode`。含 `..` 的自定义
  目录名拒绝（防止写出 home）。
- 写入：`models.json` 的 `providers.magpie`
  `{name,baseUrl,api:"openai-completions",apiKey,models:[{id,name}]}`；
  `config.toml` 的 `defaultProvider="magpie"`、`defaultModel=<model>`。
  非空 `enabledModels` 且没有模式覆盖 `magpie/<model>` 时，追加该项（`piTakes`
  的精确/`:level`/glob 规则，大小写不敏感，`*`/`?` 不跨 `/`）。空列表不动。
- 保留：`providers.magpie` 的未知键与嵌套对象（`compat`、`custom` 等），
  `models` 归 Magpie；`config.toml` 的注释、其它顶层键与表不动。
- models.json 按 JSONC 读取（stepcode.go 用 jsonc 校验）；空文件按空对象处理。
  非空坏文件、`providers`/`providers.magpie` 类型错误均整轮拒绝，不写任何文件。

## mothx

- 路径（`mothxDir`）：`MOTHX_DIR`（必须绝对）；Windows 为
  `%APPDATA%\mothx`（APPDATA 缺失时 `~/AppData/Roaming/mothx`）；否则 `~/.mothx`。
- 写入 `settings.json`：`providers.magpie`
  `{baseUrl,api:"openai-chat",apiKey,thinkingFormat:"openai",models:[{id,name}]}`
  与 `defaultProvider="magpie"`、`defaultModel=<model>`。
- 保留：`mothxBlockKept` 语义——文件里已有的 `thinkingFormat`（可能是用户自己的）
  不覆盖；`headers`、`httpProxy`、其它 provider、`defaultThinkingLevel` 均保留。
- 限制：`reasoning/contextWindow/maxTokens/cost/input` 需目录数据，省略而不是
  臆造；因此 MothX 对该模型可能不显示思考档位，直到目录信息可用。

## penguin（拒绝写入）

- 路径（`penguin.go`）：`$PENGUIN_HOME`（须绝对）或 `~/.penguin/data`，项目取
  `$PENGUIN_PROJECT_ID`（不含分隔符、非 `.`/`..`）否则 `default_project`，
  文件为 `<root>/<project>/.project_config.toml`。检测按文件、`~/.penguin`
  目录与 PATH `penguin`；`penguin.go` 的 macOS app bundle 检测未移植（只影响
  这一行是否显示，写入本来就拒绝）。
- 拒绝依据：
  1. 配置需要 `[[models]]` 数组表，Go 用 `edit.SetTOMLArrayTables`
     （penguin.go:158）。共享编辑器 `packages/local-hub/agents/formats.mjs:153`
     明确以 `CONFIG_UNSUPPORTED_SYNTAX` 拒绝 `[[...]]`。
  2. `penguin.go:38` 头注释：`default_model` 指向不存在的条目会被 Penguin 拒绝；
     只写 `[providers.magpie]` 和 `default_model` 会让项目配置失效。
  3. 该文件同时保存用户 API key 与 `[[command_policy.rules]]`；在适配器里再写
     一个 TOML 解析器不属于“有界编辑器”的安全范围。
- 行为：`apply()` 抛 `ADAPTER_UNSUPPORTED`，测试断言文件字节不变。

## aside（拒绝写入）

- 路径（`aside_account.go`）：跟随 `~/.aside/accounts.json` 的
  `currentAccountId`（数字或 `uN`/`N`），其 `~/.aside/u/<id>` 目录存在才采用，
  否则 `u0`；主文件为 `~/.aside/u/<id>/settings.json`，模型清单在同目录
  `models.json`。
- 拒绝依据：默认模型、effort、image、角色分类都在 Aside 运行时里。
  `aside_native.go:334` 的 `connect` 只写 `models.json`；
  `aside_native.go:599` 的 `setSetting` 通过 `aside repl --account … --host local`
  改设置（`aside.go:88` 的 `asideSet`），只有运行时回显才确认成功。
  `settings.json` 是 Aside 自己的保存态；Magpie 自己也不直接写它——`execute`
  只字节级写 `models.json`，设置项经运行时恢复。直接改文件无法被运行时确认，
  文件级适配器也就无法完成“写模型”这一步，故拒绝。
- 行为：`apply()` 抛 `ADAPTER_UNSUPPORTED`，测试断言 `models.json` 字节不变。

## 验证

```
node --test packages/standalone/agent-adapters/tests/goose.test.mjs \
  packages/standalone/agent-adapters/tests/stepcode.test.mjs \
  packages/standalone/agent-adapters/tests/mothx.test.mjs \
  packages/standalone/agent-adapters/tests/penguin.test.mjs \
  packages/standalone/agent-adapters/tests/aside.test.mjs
```

结果：21 个用例全部通过。覆盖：临时 HOME 下 connect 的精确字段、disconnect
（`restoreFile`）后的原始字节或文件不存在、坏配置零写入、无关键/注释存活、
CRLF、空文件、Windows APPDATA 路径、账号选择与两个拒绝路径。

## 合并提示

- registry 未改：合并时把 `goose`、`stepcode`、`mothx`、`penguin`、`aside`
  加入 `ADAPTERS` 即可；三份已实现适配器都返回
  `[{file, format, before}]`，与 runtime 的 journal/恢复协议一致。
- 共同限制：ctx 不含 Magpie 的模型目录，能力字段（窗口、价格、图片、思考档位）
  未写入；凭据只进配置文件，错误与日志只带固定错误码。
