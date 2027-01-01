# Magpie 客户端接入适配器矩阵

只读调研产物，配套机器可读清单：`docs/research/magpie-adapter-matrix.json`。

## 结论摘要

- 内置 agent 总数（`onMachineAll` 字面量）：**108**
- OFM 政策排除：**3**（`workbuddy`、`workbuddy-ai`、`codebuddy`）
- 任务指定按“仅 UA 识别、不写配置”排除：**1**（`pi-desktop`）
- 可计数：**104**
- 复杂度分布（104）：**S 10 / M 25 / L 49 / XL 20**
- 其中可用声明式通用适配器覆盖（S+M）：**35**；必须定制开发（L+XL）：**69**

> 注意：任务预期为 90，本检出可计数为 104，差 14。差集与本快照新增的“共享配置形状变体”高度重合，见下文「口径差异」。

## 口径与差异

请求的 pinned revision `3bf298e7` 在本地不存在；`C:\Users\HUAWEI\AppData\Local\Temp\magpie-src` 也不存在。实际可用的唯一检出是 `D:\tmp\magpie-src`，HEAD 为 `35eb3ca`（2026-12-26）。本清单基于该检出，未修改源码、未联网。

两处需要与 pinned 版本核对：

1. **条目数**：本检出 108 个内置，扣政策与 UA 后 104。若 pinned 版本更旧，会少于此数；90 与 104 的 14 项差额，恰好等于 `vscode-insiders`、`vscodium`、`air-ide`、`dsh-desktop`、`ds-bot`、`qoder-cn`、`grok-app`、`kigi`、`mimocode`、`deveco`、`omo`、`prime-agent`、`mu`、`feynman` 这 14 个共享形状变体。按“客户端产品”而非“进程/目录变体”计数时，正好是 90（S10 / M25 / L35 / XL20）。
2. **`pi-desktop`**：任务描述为仅 UA 识别，但本检出中 `piDesktop()` 会写 `pi.sqlite`（SQLite，XL）。清单中已标记为排除，并保留实际能力说明，避免实现阶段误判。

`others` 共 15 个仅 UA/用量识别客户端，均不计入 90：`magpie`、`curl`、`lobehub`、`flowdown`、`bob`、`dimcode`、`kimi-code-desktop`、`kettu`、`raft`、`amp`、`catpaw`、`proval`、`delta`、`memory`、`hindsight`。

## 判定标准

| 等级 | 判定 |
| --- | --- |
| S | 单文件 JSON、≤3 个键、无独立凭据文件、无列表维护 |
| M | 多文件，或 TOML/YAML/环境变量，或需维护模型列表 |
| L | 多 provider/多账号/多 profile、备份恢复、deeplink 导入、独立凭据库 |
| XL | SQLite/plist/LevelDB、shell 注入、守护进程/套接字、专有协议、CLI 子进程 |

## 家族聚类（决定复用方式）

同一形状的 agent 不应各自实现一遍，按家族做一次适配器、多个描述符实例化：

- **Pi 系（settings.json + models.json）**：`pi`、`omo`、`prime-agent`、`mu`、`feynman`、`pencil`；`stepcode` 为其 TOML 变体。字段核心一致：`providers.magpie.{baseUrl,apiKey,api,models}` + `enabledModels`。
- **OpenCode 系（provider 块 + auth.json）**：`opencode`、`mimocode`、`deveco`、`openchamber`、`air`/`air-ide`。字段：`provider.magpie.options.{baseURL,apiKey}`、`model`、`small_model`。
- **Codex 系（config.toml + catalog）**：`codex`、`t3code` 的 Codex 实例；`model_providers.magpie.{base_url,experimental_bearer_token,wire_api}`；另需 `model_catalog_json` 与 app-server 重启。
- **dsh/harness 系（config.yaml + .env + profiles）**：`dsh`、`dsh-desktop`、`ds-bot`。
- **Grok Build 系（config.toml 模型表）**：`grok`、`kigi`、`grok-app`。
- **VS Code 系（settings.json + chatLanguageModels.json + profiles）**：`vscode`、`vscode-insiders`、`vscodium`、`zoo-code`。

## 覆盖策略

### 可声明式覆盖（35）

`cursor`、`devin`、`morph`、`muse`、`oi`、`empryo`、`nanobot`、`miniq`、`paimon`、`ocr`、`gemini`、`mothx`、`goose`、`zed`、`copilot-jetbrains`、`fx`、`astrbot`、`jcode`、`vibe`、`bub`、`minimax`、`qoder`、`qoder-cn`、`pencil`、`paseo`、`openpencil`、`openbot`、`craft-agents`、`tuanjie-cowork`、`live-agent`、`raycast`、`nextai`、`kiro-crew`、`atomcode`、`snow`。

这 35 个只需要：路径表 + 格式 + 字段映射 + 恢复记录，无需任何代码分支。占全部工作量的少数，却能先跑通端到端（含写入、回读、断连恢复）。

### 必须定制（69）

集中在四类：

1. **应用内数据库/偏好**：`copilot-app`、`newmax`、`wox`、`aionui`、`pi-desktop`、`pop-agent`、`tinycast`、`cindy`、`cherry-studio`、`alma`。
2. **守护进程/套接字/CLI**：`claude-science`、`dim`、`shelley`、`kun`、`nowledge-mem`、`lody`（deeplink）。
3. **shell 注入与启动器**：`agy`、`dim`、`air`。
4. **多账号/多 profile/备份恢复**：`claude`、`codex`、`cc-haha`、`hermes`、`qwenpaw`、`openclaw`、`cline`、`juggler`、`droid`、`kimi`、`zed` 的 keychain 引用等。

## 批次建议

**首批 20（全部 S/M，能最快验证写入与恢复闭环）**

`cursor`、`devin`、`morph`、`muse`、`oi`、`empryo`、`nanobot`、`miniq`、`paimon`、`ocr`、`gemini`、`goose`、`zed`、`copilot-jetbrains`、`fx`、`jcode`、`vibe`、`bub`、`minimax`、`qoder`。

先做 10 个 S（单文件三键）打通 schema、journal、回读；再加 10 个 M（TOML/YAML、provider 块、env 文件）验证格式层。

**第二批（M 余量 + 低风险 L）**：`mothx`、`astrbot`、`paseo`、`openpencil`、`openbot`、`craft-agents`、`tuanjie-cowork`、`live-agent`、`raycast`、`nextai`、`kiro-crew`、`atomcode`、`snow`、`qoder-cn`、`pencil`；L 中选 `command-code`、`infinitary`、`juggler`。

**第三批（高价值 L）**：`claude`、`codex`、`opencode`、`pi`、`gemini` 已覆盖后，进入 `gemini` 之外的主力：`kimi`、`qwen`、`hermes`、`droid`、`cline`、`crush`、`antigravity`、`zcode`、`omp`。

**第四批（XL）**：`aside`、`copilot-app`、`dsh` 系、`cursor-local`、`newmax`、`wox`、`kun`、`alma`、`shelley`；每个都单独评估是否值得做，优先做用户量大的。

## 描述符 Schema 要点

完整定义见 JSON 的 `descriptor_schema`。核心原则：

- **只声明、不写代码**：`write.fields[]` 用 `role`（provider/baseURL/apiKey/model）+ 点路径 + 值模板（`${gateway.v1}`、`${key}`、`${model.ref}`）描述写入。
- **恢复语义**：`restore.mode=journal`，写前记录原值（含“键原本不存在”），断连按逆序恢复；原本没有的文件要删除，而不是留空壳。
- **幂等**：同值不写，避免触发应用的文件监听与重启提示。
- **原子性**：同目录临时文件 + rename；TOML/YAML 必须保留注释、键顺序与未知键。
- **检测**：`detect.paths/bins/apps/process/markers` 四类，任一命中即视为已安装；仅 UA 的客户端不进 adapter。
- **敏感值**：`secret: true` 的字段不落日志、不进 drift 报告。

对 L/XL 提供 `hook_interface`：`detect / read / plan / apply / verify / restore / onCatalogChange / onProcessRestart`。S/M 描述符这些留空即可；L/XL 用同一接口挂自定义实现，保证上层调度一致。

## 风险与待核对

- pinned 版本未取到，条目数以本检出为准；落实现前需用 `3bf298e7` 复核条目数与 `pi-desktop` 行为。
- 各 agent 的路径存在环境变量覆盖（`CODEX_HOME`、`COPILOT_HOME`、`QWEN_HOME`、`CLAUDE_CONFIG_DIR`、`AVIBE_HOME` 等），描述符必须支持 env 覆盖，不能只写死默认路径。
- 多 profile 家族（`ompProfiles`、`qwenpawAgents`、`hermesProfileAgents`、`claudeDirAgents`）会在运行时展开出额外 agent，清单未逐个列举，实现时按家族处理。
- 需要重启应用才生效的（Claude Desktop、Codex app-server、Paseo、Cherry Studio 等）在描述符里应显式声明，避免“写了没生效”被当成缺陷。
