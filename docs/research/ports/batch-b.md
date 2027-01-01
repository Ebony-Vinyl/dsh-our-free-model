# 适配器移植批次 B（morph / muse / empryo / nanobot / miniq / paimon）

上游：Magpie `internal/agent`，pinned `3bf298e7`（MIT）。实现位于
`packages/standalone/agent-adapters/adapters/`，测试位于
`packages/standalone/agent-adapters/tests/`。本轮只新增适配器与测试，
未改 `registry.mjs` / `runtime.mjs` / `helpers.mjs` / UI。

## 状态总表

| id | 上游 | 配置文件 | 格式 | 状态 |
| --- | --- | --- | --- | --- |
| morph | `morph.go` | `$MISTER_MORPH_CONFIG`，否则 `~/.morph/config.yaml` | YAML | **ADAPTER_UNSUPPORTED** |
| muse | `muse.go` | `${XDG_CONFIG_HOME:-~/.config}/muse/settings.json` | JSON | 已移植 |
| empryo | `empryo.go` | `~/.empryo/config.json` | JSON | 已移植 |
| nanobot | `nanobot.go` | `~/.nanobot/config.json` | JSON | 已移植 |
| miniq | `miniq.go` | `<data_dir>/settings.json`（见下） | JSON | 已移植（守护进程 RPC 未移植） |
| paimon | `paimon.go` | `$PAIMON_CONFIG_HOME/config.json`（绝对路径），否则 `~/.config/paimon/config.json` | JSON | 已移植 |

所有已移植适配器都：保留未知键；写入前 `snapshotFile`；坏配置在首次写入前
以 `ADAPTER_CONFIG_MALFORMED` / `CONFIG_SCHEMA_CONFLICT` 拒绝；断开由
journal 快照按原字节恢复（原本不存在的文件删除）。

## 写入字段

- **muse**：`schema_version`（仅在缺失时写 1，Muse 没有它拒绝读文件）；
  `endpoint_transport = { base_url: <gateway>/v1, auth: "none" }`（整块替换，
  与 Go 一致，用户原有 `proxy` 等键在连接期间不保留，断开恢复）；
  `model = <catalog id>`（不带 `magpie/` 前缀）。
- **empryo**：`providers` 数组中移除 `id == "magpie"` 的旧项后追加
  `{ id: "magpie", name: "Magpie", baseURL: <gateway>/v1, modelsAPI: <gateway>/v1/models }`；
  `defaultModel = <catalog id>`。`providers` 不是数组时拒绝写入（Go 会整块覆盖）。
- **nanobot**：`providers.magpie = { apiKey, apiBase: <gateway>/v1, extraHeaders: { "User-Agent": "nanobot" } }`；
  `agents.defaults.provider = "magpie"`；`agents.defaults.model = "magpie/<catalog id>"`；
  先删除 `agents.defaults` 下 `provider`/`model`/`contextWindowTokens`/`context_window_tokens`/
  `modelPreset`/`model_preset` 两种拼写（否则 preset 会盖过 model）。
- **miniq**：`provider = { baseUrl: <gateway>/v1, apiKey, model: <catalog id>, apiProtocol: "chat_completions" }`，
  `reasoningEffort` 等用户字段在连接期间被整块替换，断开恢复。
  数据目录：`$MINIQ_DATA_DIR` → 默认目录旁的 `miniq-data-dir.json` 的 `data_dir`
  → `%LOCALAPPDATA%\miniq` 或 `~/.local/share/miniq`（与 `miniqDataDir` 一致）。
- **paimon**：`model = "litellm:<catalog id>"`；`providers.litellm = { api_base: <gateway>/v1, api_key }`；
  `compaction.context_window` 为用户已有的正整数时保留（对应 Go 对未知窗口用用户原值），
  否则删除。

密钥统一取 `ctx.gateway.key`（见风险 1）。端点统一为
`ctx.gateway.baseUrl` 去掉尾部斜杠后加 `/v1`。

## 检测

按 Go `Agent.Detected()` 的证据：配置文件存在；客户端目录是它自己建的
（空目录，或只有 `skills` / `.DS_Store` 之外的内容；目录位置被文件占用时为否）；
Go 声明了 `Bin` 的（muse、empryo、miniq、paimon）再看 PATH。
morph、nanobot 无 `Bin`（上游注明命令名与其他工具重名），只看文件与目录。
`MISTER_MORPH_CONFIG` 只移动文件，检测目录仍是 `~/.morph`（与 Go 的 `Dir` 一致）。

## morph 为何不支持

`morph.go` 通过 `edit.GetYAML` / `edit.SetYAML` 写 `~/.morph/config.yaml` 的
`llm.*`（`inference_provider`、`endpoint`、`api_key`、`model`、
`context_window_tokens`、`headers.User-Agent`）。本仓库的配置编辑器
`packages/local-hub/agents/formats.mjs` 只支持 JSON/JSONC/TOML，且明确拒绝
YAML（`parseConfig` 对 yaml 抛 `CONFIG_UNSUPPORTED_FORMAT`）。没有保留注释、
锚点与排版的 YAML 编辑器时，重写全文会破坏用户文件，违反“保留未知键与注释”，
因此 `apply()` 抛 `ADAPTER_UNSUPPORTED`，只保留 `path`/`detect`。
后续若引入保留注释的 YAML Document 编辑器，可按上表字段补上。

## 测试

`packages/standalone/agent-adapters/tests/<id>.test.mjs`，共 21 个用例：
连接后的确切字段、无关键存活、按原字节恢复、连接新建的文件断开后删除、
坏 JSON 不改字节、路径与 env 覆盖（`XDG_CONFIG_HOME`、`MISTER_MORPH_CONFIG`、
`MINIQ_DATA_DIR`/`LOCALAPPDATA`/指针文件、`PAIMON_CONFIG_HOME` 仅绝对路径）。

运行：

```
node --test "packages/standalone/agent-adapters/tests/*.test.mjs"
```

本机 Node v24.11.1 下 `node --test <目录>` 会把目录当模块而失败（仓库既有
`packages/local-hub/agents/tests` 同样失败），故使用 glob；结果 21/21 通过。
`node scripts/agent-adapters-test.mjs`（qoder 冒烟）仍通过。

## 风险与差异

1. **每客户端密钥**：Go 用 `agentKeyAt(id, gw)` / `agentKey(id)`（`gateway.TokenFor`）
   写按客户端命名的密钥；JS 运行时只提供 `ctx.gateway.key`，五个适配器都写
   共享网关密钥。功能可用，但失去 Go 的按客户端区分（与已合入的 qoder 一致）。
2. **上下文窗口**：JS ctx 没有 Magpie 的模型目录，拿不到窗口。nanobot 与 Go
   对未知模型的行为一致（删除窗口）；paimon 保留用户自己的数值；morph 不支持。
3. **miniq 守护进程**：Go 通过 `daemon.json` 的本地 WebSocket 发
   `settings.update`，让运行中的 daemon 立即换 provider，并在失败时提示重启。
   本运行时 `apply` 是同步的，未移植该 RPC；运行中的 daemon 会保持启动时的
   provider 直到重启（与 Go 对“通知不到”的降级一致）。若 daemon 之后回写设置，
   可能覆盖本次写入，需要重启或后续补异步通知。
4. **morph**：见上，需要 YAML 编辑器；当前注册会得到 `ADAPTER_UNSUPPORTED`。
5. **检测精度**：PATH 检测在 Windows 上按 `PATHEXT` 展开，但没有 Go 的
   `proc.FindTool`（注册表 PATH、~/.local/bin、npm/bun/volta 等）与
   “同名二进制是否属于该客户端”的归属判断；目录启发式复刻 `agentDir`。
6. **权限位**：写入走 `writeAtomic`（目录 0700、文件 0600），比 Go 的
   `0755` 目录更严格；Windows 上不校验 POSIX 位。
7. **注册**：`registry.mjs` 未改，这些适配器要等注册批次合并后才出现在
   `runtime.list()`；测试直接导入适配器，不依赖注册表。
