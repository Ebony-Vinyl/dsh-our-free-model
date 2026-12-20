# NVIDIA 号池能力与 OFM 接入（2026-12-12 历史记录）

本文记录 2026-12-12 对服务器号池的实测结果与 OFM 侧的接入方式。只记录可复现的请求与返回，不把目录存在当作可用。

> 本文是历史证据，不是当前默认接线或可用性声明。`nvidia_nim` provider 与 NVIDIA 专用 Local Hub 适配器已经退役，当前目录使用 `eac_models`；托管 EAC 模型服务当前暂停。现行边界见 [EAC 模型维护状态](eac-capabilities.md) 与 [Local Studio UI](ui.md)。

## 实测边界

号池通过 `integrate.api.nvidia.com` 提供 33 个模型条目，`/v1/audio/*` 全部返回 404，NVCF 音频函数返回 410。语音能力不在本号池内，OFM 语音线维持暂停。

可用模型分三类：

| 类别 | 模型 | 实测结果 |
| --- | --- | --- |
| chat | `nvidia/nemotron-3.5-lightning-30b-a3b`、`nvidia/nemotron-3.5-bolt-e4b`、`nvidia/nemotron-3-ultra-550b-a55b`、`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`、`nvidia/nemotron-3.5-super-vl-120b-a12b`、`minimaxai/minimax-m3.1-flash`、`mistralai/mistral-large-4-1t-a52b`、`poolside/laguna-xs-2.1`、`stepfun-ai/step-5-preview`、`thinkingmachines/inkling-2-mini`、`thinkingmachines/inkling-2-small`、`z-ai/glm-5.3-flash`、`nvidia/riva-translate-4b-instruct-v2` | 200，返回 `choices` |
| safety | `nvidia/nemotron-3.5-content-safety`、`nvidia/llama-3.1-nemotron-safety-guard-8b-v3` | 200，返回 `User Safety` 字段 |
| embedding | `nvidia/nemotron-3.5-embed-1b`、`nvidia/nemotron-3.5-embed-8b` | 200，维度分别为 2048、4096 |

`moonshotai/kimi-k3.1-pro` 在实测时返回 503 Overloaded，属于临时容量问题。其余目录条目返回 404 或 500，不进入可用集合。

号池出口代理在 2026-12-12 晚发生变化：`172.17.0.1:18080` 对 NVIDIA 返回 `SSL_ERROR_SYSCALL`，`172.17.0.1:18082` 正常。容器内无直连能力，出口必须显式配置。

## 真实端到端结果

以下六项在号池上用真实密钥请求成功，`reasoning_effort: "max"`、`max_tokens: 8192`：

| 能力 | 请求模型 | 返回 |
| --- | --- | --- |
| 难度分类 | `nemotron-3.5-lightning-30b-a3b` | `{"score":0.2,"band":"easy","reasons":["Standard simple induction proof"]}` |
| 强档执行 | `nemotron-3-ultra-550b-a55b` | 473 字符有效答案 |
| 评分审查 | `nemotron-3.5-lightning-30b-a3b` | 严格 JSON，逐条 criterion 带 reason |
| 安全分类 | `nemotron-3.5-content-safety` | 正常问句 `User Safety: safe`，违规请求 `User Safety: unsafe` |
| 视觉描述 | `nemotron-3.5-super-vl-120b-a12b` | 红色单像素图返回 `Red` |
| 结构化决策 | `nemotron-3.5-lightning-30b-a3b` | `{"choice":"allow","confidence":1,"reason":"..."}` |

## 对外端口

`/v1/embeddings` 与 `/embeddings` 已加入对外 OpenAI 兼容端口，使用与 chat 相同的 Bearer 鉴权与请求体上限。请求体只接受 `kind: embedding` 且经实测验证的模型，其他模型返回 400；未知模型返回 404。

```bash
curl http://127.0.0.1:<port>/v1/embeddings \
  -H "Authorization: Bearer <forwardKey>" \
  -H 'content-type: application/json' \
  -d '{"model":"nvidia_nim/nvidia/nemotron-3.5-embed-1b","input":["第一段","第二段"],"input_type":"passage"}'
```

上游返回体原样透传，`content-type` 保留。`input_type` 为 NVIDIA 专有字段，OpenAI 客户端可忽略。

## Local Hub 能力（历史记录）

| 模块 | 路由 | 状态 |
| --- | --- | --- |
| `retrieval` | `/rag/documents`、`/rag/search`、`/rag/answer` | 混合检索（BM25 + 向量 + RRF）与引用，测试 18 项通过 |
| `guard` | `/guard/classify`、`/guard/decide`、`/guard/policies`、`/guard/pipeline`、`/guard/audit` | 安全分类、结构化路由、快筛流水线与审计，测试 28 项通过 |
| `structured` | `/structured/models`、`/structured/validate`、`/structured/predict` | 表格预测 envelope 校验，`verified:false` |
| `router` | `/router/profiles`、`/router/plan`、`/router/execute`、`/router/route`、`/router/history` | 难度分类与三档路由，测试 23 项通过 |
| `review` | `/review/rubrics`、`/review/run`、`/review/improve`、`/review/history` | 评分审查与三轮改进，测试 25 项通过 |
| `research` | `/research/plan`、`/research/run`、`/research/reports`、`/research/reports/:id` | 联网调研与引用报告，测试 20 项通过 |
| `vision` | `/vision/describe`、`/vision/extract`、`/vision/compare` | 视觉理解，测试 8 项通过 |

2026-12-12 的实验实现曾通过 `ctx.providers.nvidiaAggregate` 读取号池配置，端口曾位于 `packages/local-hub/shared/nvidia-ports.mjs`。该 provider、适配器和专用测试已随合并退役，不再打包或接线；当前默认模块工厂不为这些托管能力注入模型端口，依赖模型的托管路由在产品决策前保持暂停（503）。当前 Local Hub 能力测试使用 EAC fixture（`packages/local-hub/shared/eac-ports.mjs` 与 `packages/local-hub/shared/tests/capability-wiring.test.mjs`），覆盖的是本机 fixture 端到端路径，不是 NVIDIA 号池接线或真实上游验收。

## 思考强度与输出预算

号池的 reasoning 模型会先把 `max_tokens` 消耗在隐藏推理上。实测 `nemotron-3.5-lightning-30b-a3b` 在 `max_tokens:256` 时返回空 `content`，`completion_tokens_details.reasoning_tokens` 已用满 256。

因此所有 chat 调用统一发送：

- `reasoning_effort: "max"`（号池实测接受 `none|minimal|low|medium|high|max`）。
- `max_tokens: 8192`，为推理与最终答案同时留出空间。

安全分类模型 `nemotron-3.5-content-safety` 返回纯文本 `User Safety: safe` 或 `User Safety: unsafe`，不是 JSON；`normalizeSafetyResponse` 只接受这两个标签，其他文本仍按失败处理。

难度分类实测存在分数与档位不一致（例如 `score:1.0` 配 `band:"moderate"`），端口以分数为准重新推导档位，模型自报的 `band` 不进入路由。

## 联网调研的抓取边界

产品默认使用 `allowPublicHosts: true`：搜索端口返回的任意公网 HTTPS 站点都可抓取。私网、回环、链路本地、云元数据地址、带凭据 URL、非 HTTPS、跨 origin 跳转、超过 2MiB 或 15 秒仍被拒绝；DNS 解析结果固定后再连接，避免重绑定。

搜索端口 `packages/local-hub/shared/web-search.mjs` 使用 `cn.bing.com`，单次最多 12 条结果，并对 Bing 跳转包装做解包。实测一次完整流程：搜索 3 条来源、抓取 21 段正文、生成带 3 条引用的报告。

## 结构化预测

托管端点为 `POST https://ai.api.nvidia.com/v1/structured-data/nvidia/kumo-relational/predictions`。请求必须包含 `model`、`task`、`schema`、`context`、`predict`、`output`。

实测确认的约束：

- `task` 是字符串枚举，取值 `binary_classification` 或 `regression`。
- `schema.<表名>.columns` 是 `{列名: {dtype}}` 字典。
- `context.<表名>` 与 `predict.instance_table` 使用 `{format:'arrays', columns:[列名...], rows:[[...]]}`。
- `dtype` 白名单为 `bool`、`float32`、`float64`、`int32`、`int64`、`string`、`stringlist`、`timestamp[us]`。
- `timestamp[us]` 必须是带 `Z` 或显式 UTC 偏移的 RFC 3339 字符串，小数秒不超过 6 位。
- `kumo-relational` 至少需要一张真实存在于 schema 与 context 的关联表。
- `output.fields` 对 `binary_classification` 只接受 `prediction` 与 `probabilities`，对 `regression` 只接受 `prediction`。

手工 envelope 已通过本地校验，但服务端在关系预测上要求高层 SDK 的 `PredictiveQuery(...).materialize(...)` 物化路径，直接拼装的请求可能被拒绝。因此 OFM 将 `tabular.predict` 标记为 `hidden` 与 `verified:false`，未注入 `invoke` 时返回 503 并携带 `details.reason`。

## 未接入项

`rerank` 与 `pplx-decider` 在当前号池返回 404，`paligemma` 端点存在但请求格式未通过校验。这些能力保留为可插拔接口，未标记可用。
