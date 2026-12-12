# 任务审查

`createReviewModule(ctx, options = {})` 返回 `{ id: 'review', routes, engines: [], capabilities, snapshot, close }`，只注册任务审查自身的路由与实验能力。由集成人在 Local Hub registry 装配，本模块不修改公共 registry。

路径均相对 `/api/management/local-hub`：

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/review/rubrics` | 返回 `correctness`、`code`、`writing` 三套 rubric。 |
| POST | `/review/run` | 接收 `{ task, answer, rubricId, modelId? }`，返回逐项解释、加权总分、verdict、issues 和实际请求的 judgeModel。 |
| POST | `/review/improve` | 接收 `{ reviewId, modelId?, maxRounds? }`，逐轮生成并审查，返回 rounds、final、escalated 和最终 modelId。 |
| GET | `/review/history` | 最近优先的最多 200 条摘要。答案只保留前 200 个 JavaScript 字符，不写入磁盘。 |

宿主显式注入两个异步端口：

```js
createReviewModule(ctx, {
  judge: async ({ task, answer, rubric, signal, modelId, prompt }) => {
    return { criteria: rubric.criteria.map(({ id }) => ({ id, score: 0.8, reason: '具体依据' })), score: 0.8, verdict: 'pass' }
  },
  generate: async ({ task, feedback, modelId, signal }) => {
    return { answer: '改进后的完整答案' }
  },
})
```

以上仅展示端口字段，宿主必须实现真实模型调用并返回全部 criterion 的实际评分和依据。宿主可直接使用预构造的严格 JSON `prompt`，也可调用 `buildJudgePrompt({ task, answer, rubric, thresholds? })`。`modelId`、`prompt` 是 judge 端口的附加字段，保留原有 task、answer、rubric、signal 接口。judge 可返回已解析对象、原始 JSON 字符串，或完整的 Markdown JSON 围栏；夹杂围栏外文字的输出拒绝解析。端口负责遵守传入 modelId；模块不会自行联网或取得凭据。

`normalizeJudgeResponse(output, rubric, thresholds?)` 要求每项 id 唯一且完整，score 是 `[0,1]` 内的有限数字，reason 非空。宿主归一化权重并计算总分；模型给出的总分和 verdict 不会覆盖逐项计算结果。缺项、重复项、非法 JSON、无效分数返回 `LH_OPERATION_FAILED`，没有默认分数。总分保留 12 位小数，避免浮点加权误差改变边界判定。

默认生成及审查模型为 `nvidia_nim/nvidia/nemotron-3.5-lightning-30b-a3b`。每次 improve 至少执行一次 generate→judge，在未通过且仍有剩余轮次时切换为 `nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b`，后续生成和审查都使用该模型。超过三轮的请求被截为三轮。首次已选 ultra、同模型重试、或仅完成一轮时 `escalated` 为 false；只有实际切换调用到 ultra 才为 true。同一 reviewId 并行 improve 返回 `LH_BUSY`。

`DEFAULT_VERDICT_THRESHOLDS = { pass: 0.8, revise: 0.5 }` 是默认阈值，恰好 0.8 判 pass，恰好 0.5 判 revise。`options.thresholds` 可由宿主显式覆盖；管理 API 不提供阈值修改入口。宿主还可配置 `judgeModel`、`generateModel`、`timeoutMs`（默认 30000，最多 300000）。缺少所需端口返回 HTTP 503、`LH_NOT_READY`、`details.reason: 'MODEL_NOT_INJECTED'`。端口超时为 HTTP 504，取消和模块关闭会中止在途调用。

task、answer 和生成答案分别最多 16000 个 JavaScript 字符；run 请求体上限为 256KiB，支持多字节文本和 JSON 转义。

历史和可改进上下文随模块关闭清空，最近 200 条之外的 reviewId 不再可改进。内存上下文保留原任务、rubric 和审查反馈用于重新生成；不保留完整原答案。首轮 feedback 提供 `answerSummary`，后续轮次临时提供上一轮完整 `answer`。原答案与每轮生成的全文只随当前请求响应返回。没有持久化、真实上游验证或跨重启恢复；能力证据为 `TESTED`，不宣称 `VERIFIED-REAL`。

历史响应按最近优先返回，额外受 240KiB 响应预算约束，避免 200 条多字节摘要超出公共管理 API 的 256KiB 限制；因此长摘要时单次返回可能少于 200 条，内存保留上限仍为 200 条。

验证：`node --test "packages/local-hub/review/tests/*.test.mjs"`。套件使用纯函数检查与 loopback HTTP 服务，经过真实 Local Hub registry、管理 API、HTTP judge/generate 适配器完成端到端检查，无测试 mock、无外网请求、无凭据读取。
