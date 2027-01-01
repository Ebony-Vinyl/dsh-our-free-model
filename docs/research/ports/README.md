# 90 个客户端适配器移植总览

上游：Magpie `internal/agent`，pinned `3bf298e7`（MIT）。
实现：`packages/standalone/agent-adapters/`，每个客户端一个模块；发布包用
`registry.bundle.mjs` 合成一个文件，避开升级清单 512 文件上限。

## 数量

- 注册 adapter：**90**（93 个内置减去 WorkBuddy、WorkBuddy AI、CodeBuddy）。
- 源码/文件级可用：**71**（空 HOME 下 65 个直接写入成功，另 6 个需要客户端先建配置）。
- 源码证据明确不能接自定义 endpoint 或无法安全等价实现：**19**。
- 测试：`node --test "packages/standalone/agent-adapters/tests/*.test.mjs"`，
  441 项，440 通过、1 跳过（Windows 符号链接）。

## 19 个暂不支持（附原因）

**没有可替换 endpoint（4）**：`cursor`、`cursor-local`、`devin`、`kirocrew`。
它们的 Go 适配器只改模型选择/环境变量；配置里没有 base URL 或 API key，
强行写会制造假接入。

**只存在于守护进程/shell 环境（2）**：`agy`、`claude-science`。
Magpie 通过启动器环境接线，没有可快照恢复的配置文件。

**状态归应用所有，只能走运行中 API/数据库/deeplink（10）**：
`aionui`、`alma`、`aside`、`avibe`、`cherrystudio`、`cindy`、`kun`、
`lody`、`nowledge-mem`、`shelley`。

**pinned 版本没有该构造器（1）**：`bub`（由 ACP 插件接入）。

**编辑器能力缺口（2）**：`minimax`（YAML）、`penguin`
（TOML `[[models]]` 数组表）。它们的字段与路径已核清，补一个保留注释的
YAML/TOML 数组编辑器即可移植，不属于“没有协议”。

## 已移植的 71 个

`claude`、`claude-desktop`、`codex`、`gemini`、`antigravity`、`opencode`、
`mimocode`、`deveco`、`pi`、`openchamber`、`crush`、`muse`、`empryo`、
`nanobot`、`miniq`、`paimon`、`fx`、`jcode`、`vibe`、`ocr`、`zed`、
`copilot-jetbrains`、`qwen`、`kimi`、`droid`、`cline`、`goose`、`stepcode`、
`mothx`、`t3code`、`openmausbot`、`atomcode`、`hanako`、`snow`、`kigi`、
`grok-app`、`zcode`、`pencil`、`paseo`、`openpencil`、`openbot`、
`craft-agents`、`obsidian`、`tuanjie-cowork`、`newmax`、`liveagent`、
`raycast`、`qoder`、`qoder-cn`、`omo`、`prime-agent`、`mu`、`morph`、`vscode`、
`vscode-insiders`、`vscodium`、`zoo-code`、`copilot`、`air`、`air-ide`、
`dsh`、`ds-bot`、`reasonix`、`commandcode`、`omp`、`hermes`、`ante`、
`astrbot`、`qwenpaw`、`openclaw`、`grok`。

## 使用

工作台「可接入客户端」区列出 90 个 `adapter:<id>` 行；选择模型后打开开关
即写入，关闭即按 journal 快照恢复原字节。新装不再包含 Magpie 引擎，也不
再提供下载入口；这些适配器是 OFM 自己的 Node 实现。
