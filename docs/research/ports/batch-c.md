# Batch C 适配器移植记录

上游：Magpie `internal/agent`，pinned revision `3bf298e7`（MIT）。
工作树：`.ofm-work/wt-magpie-cut`（分支 `feat/magpie-cut-90clients`）。

| id | 上游 | 状态 | 适配器 |
| --- | --- | --- | --- |
| `fx` | `fx.go` | 已移植（JSON） | `packages/standalone/agent-adapters/adapters/fx.mjs` |
| `jcode` | `jcode.go` | 已移植（TOML） | `packages/standalone/agent-adapters/adapters/jcode.mjs` |
| `vibe` | `vibe.go` | 已移植（TOML） | `packages/standalone/agent-adapters/adapters/vibe.mjs` |
| `ocr` | `ocr.go` | 已移植（JSON） | `packages/standalone/agent-adapters/adapters/ocr.mjs` |
| `minimax` | `minimax.go`、`internal/appdir/minimax.go` | `ADAPTER_UNSUPPORTED`（YAML） | `packages/standalone/agent-adapters/adapters/minimax.mjs` |
| `bub` | 无 `bub.go` | `ADAPTER_UNSUPPORTED`（无内建接线） | `packages/standalone/agent-adapters/adapters/bub.mjs` |

## 共同约定

- connect 只写 `ctx.model` 选中的一个模型：适配器上下文没有 Magpie 的 `catalog`，因此不伪造上下文窗口、图片能力或 reasoning levels；jcode/Vibe 的未知窗口按 Go 的 `unknownWindow` 写 128000（jcodeContext / vibeContext）。
- 每个被改文件在第一次写入前 `snapshotFile`，journal（`ofm-agent-adapter/1`）在 disconnect 时按字节恢复；connect 新建的文件在恢复时删除。
- 公共 helper `writeConfigText` 以 0600 原子写（与 qoder 等现有适配器一致），原文件的 mode 位不保留；这是本 runtime 的 helper 行为，不在本批适配器内单独改写。
- 坏配置先校验再写：JSON 走 `readConfig`；jcode/Vibe 的 TOML 由适配器内的小型 shape 扫描器校验（注释、字符串、数组、内联表、`[[...]]` 数组表），任何无法确定的结构都以 `ADAPTER_CONFIG_MALFORMED` 拒绝，文件保持原字节。
- 未知键保留：fx 合并既有 `providers.magpie`；jcode 只改自己那几个键、保留同表的其它键与子表；Vibe 只删/写 `name`/`provider` 为 `magpie` 的 `[[providers]]`/`[[models]]` 块；ocr 合并既有 `custom_providers.magpie`。
- 密钥只写入客户端配置文件或受 0600 保护的 journal，不进入日志和错误文本。

## fx

- 路径：`~/.fx/settings.json`（`fx.go` 无环境变量搬移）。
- 检测：只看 `~/.fx` 目录（`agentDir`），**不**看 PATH——`fx` 也是 JSON 查看器的命令名（`TestFxDetected`）。
- 写入：`providers.magpie` = `{protocol:"openai-chat-completions", base_url:<gateway>/v1, auth:{type:"none"}, tool_choice_mode:"send"|保留 omit, model_metadata:{<model>:{supports_tool_use:true}}}`；`models.magpie = <model>`；`provider = "magpie"`。保留用户在同一条目上的 `reviewer_model`、`tool_choice_mode`，auth 整体写回 `none`（与 `fxKept` 一致）。
- 限制：fx 唯一带 key 的 auth 是 `{type:"bearer", env:<变量名>}`，适配器无法设置环境变量；Go 给 Magpie 写的正是 keyless 的 `none`。OFM 网关在 loopback 接受任意 token，因此只允许 loopback 网关；非 loopback 抛 `ADAPTER_UNSUPPORTED`（不在配置里伪造 key 字段）。
- 测试：`tests/fx.test.mjs`（字段、保留 reviewer_model/omit、字节恢复、坏 JSON、非 loopback 拒绝、目录检测）。

## jcode

- 路径：`$JCODE_HOME`（trim 后非空），否则 `~/.jcode`，文件 `config.toml`（`jcodeDir`）。
- 检测：配置文件、目录（`agentDir`，`skills`/`.DS_Store`/logs 等不算）或 PATH 上的 `jcode`。
- 写入：`[provider] default_provider="magpie"`、`default_model=<model>`；`[providers.magpie] type="openai-compatible"`、`base_url=<gateway>/v1`、`api_key`、`requires_api_key=true`、`default_model=<model>`、`models=[{id, context_window=128000, input=["text"]}]`。先删除旧的 `[[providers.magpie.models]]`（以及同名普通表），再写 key；同表的用户键（如 `reviewer_model`）和子表（如 `[providers.magpie.headers]`）保留。
- 限制：只写选中的一个模型；不写 reasoning（没有 catalog 的 efforts），`input` 只声明 text。`JCODE_HOME` 为相对路径时按 `ctx.home` 解析（Go 按进程 cwd）。
- 测试：`tests/jcode.test.mjs`（字段、用户 profile/注释保留、旧数组表清理、字节恢复、坏 TOML、JCODE_HOME/PATH 检测）。

## vibe（Mistral Vibe）

- 路径：`$VIBE_HOME`（`~` 展开），否则 `~/.vibe`，文件 `config.toml`。
- 检测：配置文件、目录（`agentDir`），或 PATH 上的 `vibe` 且路径/真实路径不含 `avibe`（`vibeNotAvibe`）。
- 写入：顶层 `active_model = "magpie/<model>"`；追加
  `[[providers]]`（`name="magpie"`, `api_base=<gateway>/v1`, `api_style="openai"`, `backend="generic"`, `extra_headers={Authorization="Bearer <key>"}`）和
  `[[models]]`（`name=<model>`, `provider="magpie"`, `alias="magpie/<model>"`, `thinking_levels=["off"]`, `max_context_length=128000`）。
  先删除 `name`/`provider` 为 `magpie` 的旧块（幂等重连），用户自己的条目和顶层键不动。key 走 header，因为 Vibe 只从环境变量或 keyring 读 key（`vibe.go`）。
- 限制：只写选中的一个模型；没有 catalog 的图片/thinking 能力，`supports_images` 不写，`thinking_levels` 只有 `off`；Vibe 自己的 `thinking` 选择在重连时随旧块一起被替换（disconnect 会恢复原文件）。
- 测试：`tests/vibe.test.mjs`（字段、用户条目保留、重连不叠加、字节恢复、坏 TOML、VIBE_HOME、Avibe 排除）。

## ocr（Open Code Review）

- 路径：`~/.opencodereview/config.json`（`os.UserHomeDir`，无环境变量）。
- 检测：配置文件、目录（`agentDir`），或 PATH 上的 `ocr` 且路径/真实路径含 `open-code-review`/`opencodereview`（`ocrNotOurs`）。
- 写入：`custom_providers.magpie = {protocol:"openai", url:<gateway>/v1, api_key, model:<model>}`（合并既有条目的未知键）；`provider = "magpie"`。条目自己的 `model` 优先于顶层 `model`，与 `resolver.go tryProviderConfig` 一致；顶层 `model`/用户自己的 preset 不动。
- 限制：id 用矩阵的 `ocr`（Go 的 `ocrID` 是 `open-code-review`）；只写一个模型，不写 `models` 数组。
- 测试：`tests/ocr.test.mjs`（字段、未知键、创建/删除、坏 JSON、`ocrNotOurs`）。

## minimax（MiniMax Code）— 不支持

- id 用矩阵的 `minimax`（Go 的 `Agent.ID` 是 `minimax-code`）。
- 路径已实现：`$MINIMAX_DATA_DIR`、`$MAVIS_DATA_DIR`、桌面端 `config.localRuntimeDataParentDir` 指向的 `<parent>/.minimax`，否则 `~/.minimax`；文件 `config.yaml`（`appdir.MiniMaxDirIn`）。
- 检测：配置文件、目录或 PATH 上的 `mcode`。
- 若将来支持：Go 写的是 `custom_provider.magpie`（`api: anthropic-messages`、`options.baseURL` 为网关**源站**而非 `/v1`、`options.apiKey`、`options.authMode: api-key`、`options.headers.User-Agent: minimax-code`）和 `defaultModel: custom_provider:magpie/<flat id>`（`~` 代替 `/`）。
- 不写的原因：`minimax.go` 用 `edit.SetYAML` 写 `custom_provider.magpie`、`defaultModel`/`defaultModelVariant`，而本 runtime 的共享编辑器 `packages/local-hub/agents/formats.mjs` 只支持 JSON/JSONC/TOML，并明确拒绝 YAML（`CONFIG_UNSUPPORTED_FORMAT`，“YAML anchors/aliases/JSON5 are never guessed”）；morph 适配器已因同一原因返回 `ADAPTER_UNSUPPORTED`。用序列化器重写会丢用户注释、锚点和格式，违反适配器约定，也无法保证“坏配置不写”。
- `apply()` 抛 `ADAPTER_UNSUPPORTED`，文件保持原字节；若要支持，需要先引入有注释保留能力的 YAML 编辑器并单独评审。
- 测试：`tests/minimax.test.mjs`（路径/桌面迁移/检测、拒绝写入且字节不变）。

## bub — 不支持

- 证据：pinned `3bf298e7` 的 `internal/agent/` 没有 `bub.go`；`docs/subsystems/agent-wiring.md:362` 写明 “Bub requires its separately installed ACP plugin.”；`internal/gui/plugins_agents_test.go` 把 Bub 列为社区插件 `@magpie-community/agent-bub`。它的配置由该 ACP 插件或 Lody 的导入链接写入，均不在本源码树。
- 因此没有可移植的构造函数、配置路径、provider 块或 endpoint；按矩阵猜一个 `~/.bub/config.yml` 会伪造 Go 从未读取的 schema。`path()`/`apply()` 抛 `ADAPTER_UNSUPPORTED`，`detect()` 返回 false。
- 测试：`tests/bub.test.mjs`（检测关闭、拒绝信息含 `bub.go` 与 ACP plugin）。

## 运行

```powershell
node --test "packages/standalone/agent-adapters/tests/*.test.mjs"
```

本批 29 个用例通过；全目录运行（`*.test.mjs`）时其它批次的用例也全部通过（2026-12-31）。
