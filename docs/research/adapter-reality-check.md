# 90 个客户端接入：源码核验与口径修正

## 结论

Magpie 的 90 个“agent”不等于 90 个能把请求指向自定义网关的客户端。
它把三类能力都画成一行：

1. **可改 endpoint 的客户端**：配置里有 base URL / provider / API key，能真正接入 OFM。
2. **只能选模型、不能改 endpoint 的客户端**：例如 Devin 的模型是它自己的服务，
   配置里没有可替换的 base URL；Cursor CLI 的 `cli-config.json` 只写
   `model.modelId`，源码里没有 baseUrl/apiKey 字段。
3. **只做用量/会话识别的客户端**：靠 User-Agent 或本地会话目录识别，根本不写配置。

因此，“照抄 90 个”不能按名单直接生成适配器；否则会把第 2、3 类做成
CC Switch / Codex++ 那样的假接入。

## 已核实的反例

- `internal/agent/devin.go:3-8` 明确写着：Devin 的模型是它自己的，
  **没有 Magpie 可以替代的 endpoint**；它只改 `agent.model`，选项来自
  `devin models list`，不是网关目录。
- `internal/agent/agents.go:2348-2396` 的 Cursor CLI 只写
  `model.modelId` / `displayModelId` / `displayName`，没有 baseUrl 或 apiKey。
- `internal/agent/zed.go` 能写 `language_models.openai_compatible.magpie`
  的 `api_url`，但 API key 走系统钥匙串，不能只用文件完成接入。

## 对 20 个首批名单的影响

调研矩阵把 `devin`、`cursor` 等标成 S/M，并给出了并不存在的
`baseUrl` / `apiKey` 路径。按矩阵直接实现会写坏或写空配置。

建议把首批定义改为“源码已确认存在 endpoint 字段”的集合，而不是按
复杂度抽样。每个适配器必须先有：

- 源码中的确切字段路径与格式；
- 临时 HOME 下的读/写/回读/恢复测试；
- 真实客户端版本或官方 schema 证据；
- 失败时不改原文件的回滚测试。

## 现阶段可交付

- 桥接版：保留载荷，老装启动即把引擎校验复制到 `dataDir`，新装隐藏入口。
- cut 版：无载荷、无下载、无入口，老装从 `dataDir` 继续启动。
- 适配器：先做源码确认可写的子集，按批交付；不以“凑满 90”为目标。
