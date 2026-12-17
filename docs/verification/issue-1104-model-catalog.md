# Issue #1104：官方模型目录与账号权限边界

核对日期：2026-12-05。以下官方页面与字段由本轮主控联网核实后提供，实现与回归在隔离工作树离线完成；目录收录不代表已用真实账号调用通过。

| 官方来源 | 模型 ID | 官方字段 | 本地投影 |
| --- | --- | --- | --- |
| [GLM-5.4](https://docs.bigmodel.cn/cn/guide/models/glm-5.4)、[Z.ai 迁移说明](https://docs.z.ai/guides/overview/migrate-to-glm-new) | `glm-5.4` | context 1,000,000；max output 131,072；text/image/video/file；reasoning | aggregate `zai`、`zai_api` 声明 1M/vision/reasoning；ZCode fallback `GLM-5.4` 声明 1M/131,072/image。没有官方 ZCode effort 菜单证据，不捏造 low/high/max 档位。 |
| [Google Gemini 模型](https://ai.google.dev/gemini-api/docs/models/gemini) | `gemini-4-carbon`、`gemini-4-argon`、`gemini-4-hydrogen` | 输入输出共享 1,048,576；流式输出 65,536、非流式 32,768；long decode 最多 1,048,576；text/image/audio/video/PDF | aggregate `gemini` 声明共享 context 1,048,576 与 vision；reasoning 缺少本轮核实字段，保留 null。 |
| [Qwen4-Max](https://www.alibabacloud.com/help/en/model-studio/qwen4-max-preview) | `qwen4-max` | context 1,000,000；非思考输出 128K、思考输出 256K；最大输入分别 991K/983K；text/image/video；reasoning/tool/web search | aggregate `alibaba_cloud` 声明 1M/vision/reasoning；Token Plan/Coding Plan 没有独立证据，不复制该模型。 |
| [TRAE 中国版模型设置](https://volcengine.com/docs/trae-cn/model-settings?lang=zh)（2026-11） | Qwen4-Max、Qwen3.8-Max、GLM-5.4/5.3-FlashX/5.3/5.3-Flash、Kimi-K3.1-Pro/Highspeed/K3/K2.8-Preview、MiMo-V2.6-Pro/Flash、MiniMax-M3.1-Flash/M3、Step-5/Preview、DeepSeek-V4.1-Flash-1017/V4.1-Flash/V4-Pro、Doubao-Seed 系列 | 系统模型名；Qwen4-Max 仅 Pro+ | TS/native fallback 补缺失名称；新条目不声明未经核实的 SOLO context/output/vision/effort。Qwen4-Max 显式 `requiredPlan: 'pro-plus'`，不进默认对话选择器，保留设置目录。 |

Registry 模型 schema 只有 `contextWindow`、`vision`、`reasoning` 等既有字段，没有 max output、输入输出分配、long decode 或工具开关字段。本轮不扩展 schema；上述输出差异记录在此，ZCode 使用自身已存在的 `maxTokens` 字段承载 131,072。TRAE 旧 fallback 快照的 200K 不用于新模型；新模型缺少真实账号目录时省略窗口与输出值。

## 三层目录

- **Aggregate 公共 API**：registry 供手动 API Key 端点使用。GLM 1M、Gemini 共享 1M、Qwen4 1M 只作用于各自记录，未扩散到其它聚合商或账号渠道。Alibaba 国际端点区域、订阅及对应模型权限仍以服务返回为准；目录加入不等于所有区域可调用。
- **EAC 协付**：`src/eac.js` 继续动态请求 `{base}/models`；`buildEacCatalog` 保留服务返回的 context/output/modalities/reasoning 优先级。本轮没有证明 EAC 当前投放 Carbon/Argon 的 wire ID，不将公共 API 容量写成 EAC 端点保证。
- **账号渠道**：Gemini OAuth / Cloud Code Assist 的目录不加入 Carbon/Argon/Hydrogen。ZCode/旧 channel-pack/native fallback 同步 GLM-5.4，远程目录优先；未知远程模型不再获得虚构 200K/32K。TRAE 使用真实 `config_name` 保留远程 opaque wire ID；新增静态 ID 仅为官方名称的兜底标识，远程目录可用时完全替代，未验证静态 ID 在 SOLO 可调用。

## TRAE 权益与 #1085 的最小复用

本轮只读取得 PR #1085 diff，移植模型准入与错误判定，不搬运其 ZCode 4.0 请求体或 system prompt 改写。`display_contact_config.access.data.identity_list` 解析为 `accessIdentities`；非空且不含免费身份 `0` 时，模型留在 `listAllModels` 设置目录、从 `listModels` 对话选择器过滤。Qwen4-Max fallback 的 Pro+ 要求使用显式 `requiredPlan`，不编造付费身份数字；远程明确返回真实 identity 列表时优先使用远程值。未知或缺失 identity 不能抹去已知 Qwen4-Max Pro+ 限制。

HTTP/流内 `1005` 判为 `hard-plan`，不换账号、不写模型冷却；TRAE 上游仍负责最终权限校验。ZCode Start Plan 最小模型表加入 `glm-5.4`，保留 `glm-5.3-flash`、`glm-5.2`、`glm-5-turbo`，不将旧 `glm-5.3` 放回 Start Plan。

## 验证与未验证项

`scripts/eac-model-catalog-test.mjs` 注册进 `scripts/test-all.mjs`。回归验证 registry ID 唯一与字段、ZCode 1M/131,072、远端未知/非法限额省略、TRAE TS/native 新增模型、Pro+ 与真实 identity 过滤、1005 不换号不冷却、EAC 动态元数据优先和 Gemini OAuth 边界。

未验证：真实 ZCode GLM-5.4 调用、TRAE 新 fallback 的确切 `config_name`/逐模型 SOLO 限额/付费账号身份、各 region/plan 的公共 API 权限、EAC 是否实际投放 Gemini 4、Cloud Code Assist 是否支持 Gemini 4、Google long decode 专用配置和 reasoning 档位。以上均未宣称端到端验收完成。

本地验证结果（2026-12-05；TEMP/TMP 均位于当前 D 盘隔离工作树 `.tmp`）：

| 命令 | exit | 结果 |
| --- | --- | --- |
| `node scripts/registry-test.mjs` | 0 | 77 providers，517 model IDs；数量断言同步增加 6 条官方记录。 |
| `node scripts/catalog-metadata-test.mjs` | 0 | 7/7，EAC/匿名模型窗口边界保持原契约。 |
| `node scripts/eac-model-catalog-test.mjs` | 0 | 8/8；含 source/native 实际 HTTP/SSE 1005 无轮换与无冷却。 |
| `node scripts/channel-pack-test.mjs --source` | 0 | 完整 source 模式账号/渠道/RPC/共享 UI 回归通过。 |
| `node scripts/standalone-channels-test.mjs` | 0 | 21/21。 |
| `node scripts/source-rewrite/002-test.mjs` | 0 | 原生账号核心 65 checks 通过。 |
| `node scripts/build-channel-pack.mjs` | 0 | 通过既有构建入口重建 pack.js。 |
| `node scripts/build-standalone-channels.mjs` | 0 | 从 pack.js 重建 business.mjs。 |
| `node scripts/build-channel-pack.mjs --check` | 0 | 来源与 pack.js 一致。 |
| `node scripts/build-standalone-channels.mjs --check` | 0 | pack.js 与独立端 business.mjs 一致。 |
| `git diff --check` | 0 | 无空白错误。 |
| `node node_modules/typescript/bin/tsc --noEmit -p vendor/channel-pack/tsconfig.json` | 2 | 环境缺 `@types/node`，TS2688；没有安装依赖，完整静态类型检查未执行到源码。 |

所有必须的定向回归已通过。manifest/catalog 签名未重签；未 push、发布或修改其它工作树。
