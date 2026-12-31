# Wave 2-B 移植报告：antigravity / omo / prime-agent / mu / cursor / cursor-local

上游：Magpie `internal/agent`，pinned revision `3bf298e7`（MIT）。
工作树：`.ofm-work/wt-magpie-cut`。本轮只写本批新文件，未改 `registry.mjs`、
`runtime.mjs`、`helpers.mjs` 与 UI；两仓均未执行任何 git 操作，未联网。

逐文件对照：`antigravity.go`、`omo.go`、`primeagent.go`、`mu.go`、`agents.go`
的 `func cursor`、`cursorlocal*.go`，以及它们调用的 `piLike` / `piLikeKeyed`
（`agents.go:1625`、`agents.go:1632`）、`piProviderOn`（`pi_protocol.go:51`）、
`piStartup` / `piScopeWith` / `piTakes` / `piScopeWithout`（`pi.go`）、
`agentKeyAt`（`gatewaykey.go:42`）、`notMuAgent`（`mu.go:61`）、
`antigravityFiles` / `agyFile.connect` / `antigravityTidy`、`cursorLocalAt` /
`findCursorLocal` / `cursorLocalOn` / `setUserEnv`（`cursorlocal_env_*.go`）。

## 一览

| id | 上游 | 状态 | 写入文件 | 适配器 / 测试 |
| --- | --- | --- | --- | --- |
| `omo` | `omo.go` + `piLike` | 已移植 | `settings.json` + `models.json` | `adapters/omo.mjs` / `tests/omo.test.mjs` |
| `prime-agent` | `primeagent.go` + `piLikeKeyed` | 已移植 | `settings.json` + `models.json` | `adapters/prime-agent.mjs` / `tests/prime-agent.test.mjs` |
| `mu` | `mu.go` + `piLikeKeyed` | 已移植 | `settings.json` + `models.json` | `adapters/mu.mjs` / `tests/mu.test.mjs` |
| `antigravity` | `antigravity.go` | 已移植（两个 JSON 文件） | `~/.gemini/config/config.json`、`~/.antigravity/settings.json` | `adapters/antigravity.mjs` / `tests/antigravity.test.mjs` |
| `cursor` | `agents.go` `func cursor` | `ADAPTER_UNSUPPORTED`（无 endpoint 字段） | 不写 | `adapters/cursor.mjs` / `tests/cursor.test.mjs` |
| `cursor-local` | `cursorlocal.go`、`cursorlocal_env_*.go`、`cursorlocal_installs_windows.go` | `ADAPTER_UNSUPPORTED`（用户级环境变量） | 不写 | `adapters/cursor-local.mjs` / `tests/cursor-local.test.mjs` |

## 共同约定

- **坏配置先拒**：每个适配器先把所有目标文件 `readConfig` 解析完，任何语法错误
  抛 `ADAPTER_CONFIG_MALFORMED`，schema 冲突（如 `providers` 是字符串或数组）
  抛 `CONFIG_SCHEMA_CONFLICT`，此时一个字节都还没写。两个/三个文件的批次都是
  “全部读、全部在内存里改、再统一落盘”，写失败时按 `snapshotFile` 反向
  `restoreFile`，不留半接线状态。
- **字节级恢复**：第一次写入前对每个文件 `snapshotFile`，`apply` 返回
  `[{ file, format, before }]`；disconnect 由 runtime 反向 `restoreFile` 还原
  原始字节，连接时新建的文件在恢复时删除。
- **保留未知键**：编辑走 `editConfig` 的文本级改写，只动 magpie 自己的键；
  用户的其它顶层键、其它 provider、`gateway` 块里用户自己加的键都保留。
- **没有模型目录**：`ctx` 只给 `model` 与 `gateway`，没有 Magpie 的 catalog。
  凡是模型自身属性（上下文窗口、输出上限、images、thinking levels、按 level
  的模型 id）一律不写或取上游对未知模型的兜底，不为未知模型编造能力。
- **密钥**：只写进客户端配置文件或 0600 的 journal，不进入日志和错误文本。
  Go 用 `agentKeyAt(id, gw)`（`gateway.TokenFor`）给 prime-agent、mu 写按客户端
  命名的密钥；本运行时只提供 `ctx.gateway.key`，三个 Pi 系适配器都写共享网关
  密钥（与已合入的 `pi.mjs`、qoder 一致）。
- **检测**：复刻 Go 的 `Detected` 证据链——配置文件、`agentDir`（排除
  `skills`/`.DS_Store`/`logs|log|debug|diagnostics|cache` 残留）、PATH 上的命令、
  应用包；Go 明确不看“裸目录”的（`dirShared`）一律不看。PATH 按 `PATHEXT`
  展开，但没有 Go 的 `proc.FindTool`（注册表 PATH、~/.local/bin、npm/bun 等）。

## omo（OmO / oh-my-openagent）

- **路径**（`omoDir`）：`$OMO_CODING_AGENT_DIR`、`$SENPI_CODING_AGENT_DIR`，
  只取 `strings.TrimSpace` 后仍为绝对路径的值——这里**不展开 `~`**（Go 用的是
  `filepath.IsAbs`，不是 `homeDir`），否则 `~/.omo/agent`。
- **检测**：`settings.json`、agent 目录，或 PATH 上的 `omo`。
- **写入**：`settings.json` 的 `defaultProvider = "magpie"`、`defaultModel = <model>`
  （不带 `magpie/` 前缀，与 `pairSet` 一致）；`models.json` 的
  `providers.magpie = {name, baseUrl: <gateway>/v1, api: "openai-completions",
  apiKey, compat: {sendSessionAffinityHeaders: true}, models: [{id, name,
  reasoning: false}]}`；`enabledModels` 存在且为非空字符串数组、又没有哪条 pattern
  （`piTakes`：`:level` 后缀、`*?[` glob、大小写不敏感）收下 `magpie/<model>`
  时，把它追加进去（`piScopeWith`）。
- **限制**：只写选中的一个模型；Go 的 `piBlockKept`/`piAPIsKept`/`piOutputsKept`
  （合并 `providers.magpie` 内未知键、保留用户手写的 provider/模型 `api` 与
  `maxTokens`）未移植，`providers.magpie` 整体写成 magpie 的块，`models` 按 Go 的
  “整表归 magpie”语义替换——与已合入的 `pi.mjs` 行为一致。
- **测试**：字段与字节恢复、`enabledModels` 已覆盖时不追加、四个目录变量的
  绝对路径/`~`/相对路径行为、三种检测证据、坏 JSON 与 schema 冲突不改字节。

## prime-agent（Prime Agent）

- **路径**（`primeAgentDir`）：`$PRIME_AGENT_CODING_AGENT_DIR`，`~` 与 `~/…`
  展开为 home（Windows 上 `~\` 同样），相对路径是它工作目录的、Go 不取，否则
  `~/.prime/agent`。
- **检测**：`settings.json`、agent 目录，或 PATH 上的 `prime-agent`。
- **写入**：与 omo 相同的 Pi 两个文件与字段；`defaultThinkingLevel`、项目的
  `.prime/agent/settings.json`、`allowedModels`、`subagentDefaultModel` 均不写
  （Go 也不写，都是用户的）。
- **限制**：Go 给它的是命名密钥（`magpie-prime-agent`，因为它的请求不带
  User-Agent），这里写 `ctx.gateway.key`，网关就把它当匿名请求计数；其余同上。
- **测试**：字段与字节恢复、`~` 展开与相对路径忽略、新建文件断开后删除、
  三种检测证据、坏 JSON 不改字节。

## mu

- **路径**（`muDir`）：依次 `$MU_AGENT_DIR`、`$KYRN_AGENT_DIR`、
  `$MU_CODING_AGENT_DIR`、`$KYRN_CODING_AGENT_DIR`（`~` 展开为 home，相对路径
  忽略）；都没有时，若 `~/.mu` 不是目录而 `~/.kyrn` 是目录，用 `~/.kyrn/agent`
  （它的旧名），否则 `~/.mu/agent`。
- **检测**：`settings.json`、agent 目录，或 PATH 上的 `mu` **且** 该命令确是
  mu-agent 的（`notMuAgent`：`realpath` 后以 `/mu.mjs` 结尾或含 `/mu-agent/`；
  否则读前 8 KB，含 `mu.mjs`/`mu-agent` 才算）。maildir-utils 的 `mu` 是编译
  程序，不会命中，检测为否。
- **写入**：同 omo/prime-agent 的 Pi 两个文件；`mu.json`（judge，`MU_JUDGE`）
  是 mu 自己的，永远不碰，也不进快照。
- **限制**：Go 给它命名密钥（`magpie-mu`，其请求说 `pi/<version>`），这里同样
  写共享网关密钥；`piAsked` 对 mu 去掉 Gemini API 的规则在没有 catalog 时不适用。
- **测试**：字段与字节恢复、judge 不被触碰、四个目录变量优先级与 `~` 展开、
  `~/.kyrn` 回退、maildir-utils 的 `mu` 被拒 / npm shim 与 `mu.mjs` 符号链接
  被认（符号链接用例在 Windows 跳过）、坏 JSON 与 schema 冲突不改字节。

## antigravity

- **路径**（`antigravityFiles`，新到旧）：`~/.gemini/config/config.json`（2.30 起）
  与 `~/.antigravity/settings.json`（2.29 及以前）。两个版本各读自己那一个，所以
  Go 把同一块写进两个文件；本适配器同样两个都写。
- **检测**：`~/.antigravity` 若是文件则直接否（`Taken`）；否则该目录下的
  `settings.json`、`~/.gemini/antigravity/agyhub_summaries_proto.pb`（只有它的
  后端会写），或已安装的应用——macOS 读 `/Applications` 与 `~/Applications` 的
  `Antigravity.app/Contents/Info.plist`（`CFBundleIdentifier` 为
  `com.google.antigravity` 且版本 ≥ 2.15）、Windows 认
  `%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe`、Linux 无应用分支
  （Go 的 `desktopApp` 没有 linux 目录，`AppVersion` 在 Linux 恒为空）。
  `~/.antigravity` 目录本身不是证据（IDE 与 agy 也用它，`dirShared`）。
- **写入**（两个文件各一份）：
  `gateway = {enabled: true, url: <gateway 源站>, apiKey, wireProtocol: "openai"}`、
  `models.listSource = <gateway>/v1/models?format=antigravity`、
  `models.defaultModelId = <model>`，并删除用户的 `models.list`（它会把 magpie 的
  模型挡出选择器，且在目录之前被读）。文件已在 magpie 上时（`enabled === true`
  且 `apiKey === ctx.gateway.key`），`gateway` 块里用户自己加的键保留
  （`theirsKept` 的语义）；不在 magpie 上时按 Go 写整块。
- **限制**：没有 catalog，`gateway.AntigravityModel` 的 level 后缀不追加，模型 id
  原样写入；OFM 网关尚未实现 `format=antigravity`，应用可能退回它自己的 200K
  默认窗口；Go 的 `Notice`（组织下发的 `admin_settings.json`、`AGY_LLM_GATEWAY_*`
  优先级高于该文件）未移植——Go 本身也照写，只是提示；Windows 的应用版本走
  卸载注册表项（`AppVersion`），本移植只认安装路径下的可执行文件，因此早于
  2.15 的安装也会被认作该应用。
- **测试**：两个文件的确切字段与用户键保留、`models.list` 被删且断开后原样回来、
  新建两个文件断开后删除、已接线时 `gateway` 内的用户键保留、任一文件坏 JSON
  或 schema 冲突时两个文件都不变、三种检测证据与“目录不算证据 / 目录位置是文件”。

## cursor — 不支持

- **证据**：`agents.go:1909` 的 `func cursor` 只写
  `~/.cursor/cli-config.json` 的 `model.modelId`、`model.displayModelId`、
  `model.displayName` 与 `hasChangedDefaultModel`；该文件没有 base URL、也没有
  key 字段，Cursor CLI 只连 Cursor 自己的后端，Go 的 cursor 行也没有 provider、
  `Sync`、`Check`，只有模型字段和一个 `auto` 选项。
- 只写模型会把 CLI 指向一个它经 OFM 也到不了的模型、而后端仍是 Cursor 的，等于
  半接线，所以 `apply()` 抛 `ADAPTER_UNSUPPORTED` 并给出上述证据；`path` 与
  `detect` 保留可用。
- **检测**：`cli-config.json`，或 PATH 上的 `cursor-agent`；`~/.cursor` 目录本身
  不算（Cursor 编辑器会建它，`dirShared`），目录位置是文件时直接否。
- **测试**：路径、三种检测证据、拒绝写入且文件字节不变。

## cursor-local — 不支持

- **证据**：`cursorlocal.go` 刻意不写 Cursor 的任何文件（Open configuration 的
  base URL 与 key 也是普通 Cursor 的覆盖设置，写了会一起搬走普通 Cursor），而是
  在**用户级环境**里设 `CURSOR_LOCAL_AGENT_BASE_URL` 与
  `CURSOR_LOCAL_AGENT_API_KEY`：Windows 写 `HKCU\Environment` 并广播
  `WM_SETTINGCHANGE`，macOS 走 `launchctl setenv`，Linux 写
  `environment.d/magpie-cursor-local.conf` 并 `systemctl --user set-environment`；
  另外在 magpie 自己的配置目录留 `cursor-local.env` 标记。断开是**清空**这两个
  变量（Go 也不保留用户原值）。
- 本运行时的 journal 只记录文件快照：断开无法把用户原来的变量值放回去，Windows/
  macOS 上这还不是文件而是注册表与 launchd 操作；只写 Linux 的 `environment.d`
  会让三个平台行为不一致。因此 `apply()` 与 `path()` 都抛
  `ADAPTER_UNSUPPORTED` 并说明缺的能力。
- **检测**保留：按 `cursorLocalRoots` 扫应用目录（Windows 的
  `%LOCALAPPDATA%`、Program Files 及其 `Programs`；Linux 的 `/opt`、
  `/usr/share`、`/usr/lib`、`~/.local/share`、`~/Applications`、`~/.local/bin`、
  `~/bin`、`~/Downloads`、home；macOS 的 `/Applications`、`~/Applications`），
  认 `product.json` 的 `nameShort` 是 `Cursor Private Inference`，或下载名
  `Cursor_Private_Inference-<v>-x86_64.AppImage`。`cursorLocalInstalls`（Windows
  卸载注册表里的安装目录）未读，只是把同一证据扩展到安装器自选目录。
- **测试**：mac bundle / 安装目录 / 普通 Cursor 的 `product.json` 区分、AppImage
  名与同名目录、`path`/`apply` 拒绝且 home 不被写入。

## 运行

```powershell
node --test "packages/standalone/agent-adapters/tests/omo.test.mjs" `
  "packages/standalone/agent-adapters/tests/prime-agent.test.mjs" `
  "packages/standalone/agent-adapters/tests/mu.test.mjs" `
  "packages/standalone/agent-adapters/tests/antigravity.test.mjs" `
  "packages/standalone/agent-adapters/tests/cursor.test.mjs" `
  "packages/standalone/agent-adapters/tests/cursor-local.test.mjs"
```

本批 25 个用例：24 通过、1 跳过（`mu` 的 `mu.mjs` 符号链接用例在 Windows 跳过）。
本机 Node v24.11.1。全目录运行时 `vscode.test.mjs` 失败，那是并行批次的文件，
与本批无关；本批六个文件单独运行全绿。

## 风险与差异

1. **每客户端密钥**：prime-agent 与 mu 在 Go 里拿命名密钥（`magpie-prime-agent`、
   `magpie-mu`），本运行时只有共享 `ctx.gateway.key`，网关会把它们的请求计为
   匿名（omo 本来就用网关自己的密钥，无差异）。
2. **没有 catalog**：三个 Pi 系适配器只写一个模型、`reasoning: false`，不写窗口/
   输出上限/thinking levels；antigravity 不写 level 后缀。
3. **Pi 的 kept 规则**：`piBlockKept`/`piAPIsKept`/`piOutputsKept` 未移植，
   `providers.magpie` 整体重写（`models` 整表归 magpie），与 `pi.mjs` 一致；
   用户手写在 magpie 块里的 `api`、模型上的 `maxTokens` 会在重连时被覆盖。
4. **antigravity 的优先级**：`admin_settings.json` 与 `AGY_LLM_GATEWAY_*` 仍会
   压过写入的文件（Go 也一样，只是给出提示）；OFM 网关还没有
   `/v1/models?format=antigravity`，窗口信息可能退回应用默认。
5. **检测精度**：PATH 检测按 `PATHEXT` 展开，没有 `proc.FindTool`；antigravity
   的 Windows 应用版本未读注册表；cursor-local 未读卸载注册表。
6. **注册**：`registry.mjs` 未改，这六个适配器要等注册批次合并后才出现在
   `runtime.list()`；测试直接导入适配器，不依赖注册表。
