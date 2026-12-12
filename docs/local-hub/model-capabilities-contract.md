# 模型能力模块接口契约

本文件定义 2026-12-12 新增能力模块的管理 API 契约。后端与前端按此并行实现，字段名不可各自改写。

所有路径相对 `/api/management/local-hub`，沿用既有管理会话鉴权与同源约束。错误统一为 `{error:{code,message,details?}}`，`details` 只允许 `reason`、`verified`、`retryable`、`partial`、`model`、`stage`、`policyId`。

## 1. 智能路由 `router`

模块 id `router`，能力 `routing.route`、`routing.escalate`。

| 方法 | 路径 | 请求体 | 返回 |
| --- | --- | --- | --- |
| GET | `/router/profiles` | — | `{profiles:[{id,name,description,tiers:[{tier:'cheap'|'balanced'|'strong',modelId,description,estimatedCostPer1k,estimatedLatencyMs}],defaultTier}]}` |
| POST | `/router/plan` | `{prompt,tierHint?,budget?}` | `{planId,prompt,intent,difficulty:{score,band,reasons[]},tier,modelId,candidates:[{modelId,tier,score,reason}],estimatedCost,estimatedLatencyMs,explanation}` |
| POST | `/router/execute` | `{planId}` | `{planId,modelId,answer,usage,elapsedMs}`；执行后按需触发审查 |
| POST | `/router/route` | `{prompt,tierHint?,budget?,execute?}` | `plan` 或 `plan+result` 组合 |
| GET | `/router/history` | — | `{entries:[{id,at,prompt,intent,difficulty,tier,modelId,outcome,reviewScore}]}` |

约束：

- `difficulty.score` 为 0–1，`band` 取 `easy|moderate|hard|expert`。
- 难度判断优先用快速模型（`nemotron-3.5-lightning-30b-a3b`），强模型只承接 `hard|expert`。
- `candidates` 必须给出每个候选的 `score` 与 `reason`，不得只返回最终选择。
- `execute:false` 时不得产生模型调用。
- 历史记录保留最近 200 条，不落 prompt 全文，只保留前 200 字符摘要。

## 2. 任务审查 `review`

模块 id `review`，能力 `review.judge`、`review.escalate`。

| 方法 | 路径 | 请求体 | 返回 |
| --- | --- | --- | --- |
| GET | `/review/rubrics` | — | `{rubrics:[{id,name,description,criteria:[{id,label,weight,guidance}]}]}` |
| POST | `/review/run` | `{task,answer,rubricId,modelId?}` | `{id,task,answer,rubricId,score,verdict:'pass'|'revise'|'fail',criteria:[{id,label,weight,score,reason}],issues:[{severity,message,hint}],judgeModel,elapsedMs}` |
| POST | `/review/improve` | `{reviewId,modelId?,maxRounds?}` | `{reviewId,rounds:[{round,answer,score,verdict}],final:{answer,score,verdict},escalated,modelId}` |
| GET | `/review/history` | — | `{entries:[...]}` |

约束：

- `score` 为 0–1，`verdict` 阈值固定：`>=0.8 pass`、`>=0.5 revise`、`<0.5 fail`。
- 每个 criterion 必须给 `reason`，不得只给总分。
- `improve` 最多 3 轮；未通过时允许升级到更强模型，`escalated:true` 必须如实记录。
- judge 提示必须要求模型输出严格 JSON，解析失败返回 `LH_OPERATION_FAILED`，不得用默认分数。

## 3. 安全审查 `guard`（扩展）

在既有 `/guard/classify` 基础上新增：

| 方法 | 路径 | 请求体 | 返回 |
| --- | --- | --- | --- |
| POST | `/guard/pipeline` | `{text,stage:'input'|'output',policyId?,fastScreen?}` | `{allowed,action,categories,scores,policyId,model,requestId,fastScreen:{used,latencyMs,model},escalated,audit:{at,stage,decision}}` |
| GET | `/guard/audit` | — | `{entries:[{at,requestId,stage,action,categories,policyId,model}],total}` |

约束：

- `fastScreen:true` 时先用快速模型或本地规则预筛，命中明显安全则直接放行并记录 `fastScreen.used:true`。
- `action` 取 `allow|block|redact|review`。
- 审计只保留最近 500 条，不含原文。
- 流式输出仍是事后告警，`canRevoke:false`。

## 4. 联网调研 `research`

模块 id `research`，能力 `research.plan`、`research.fetch`、`research.report`。

| 方法 | 路径 | 请求体 | 返回 |
| --- | --- | --- | --- |
| POST | `/research/plan` | `{question,maxSources?}` | `{planId,question,subqueries:[{id,query,rationale}],sources:[{url,title,host}]}` |
| POST | `/research/run` | `{planId}` | `{job:Job}` |
| GET | `/research/reports` | — | `{reports:[{id,question,createdAt,status,sourceCount,citationCount}]}` |
| GET | `/research/reports/:id` | — | `{id,question,summary,sections:[{heading,body,citations:[number]}],citations:[{id,index,url,title,host,excerpt}],sources:[...],model,createdAt}` |

约束：

- 抓取只允许 HTTPS GET，域名白名单由宿主注入，禁止私网地址、禁止携带凭据、限制单页 ≤2MiB、总来源 ≤12。
- 抓取内容先本地抽取正文与标题，再由模型摘要；不得把整页原文塞进提示词。
- 报告必须带引用角标 `[n]`，且每个 `[n]` 必须在 `citations` 中存在。
- 未注入抓取端口时 `run` 返回 `LH_NOT_READY` 并带 `details.reason`。

## 5. 视觉理解 `vision`

在既有 `packages/local-hub/vision` 基础上新增管理路由：

| 方法 | 路径 | 请求体 | 返回 |
| --- | --- | --- | --- |
| POST | `/vision/describe` | `{imageBase64,mime,prompt?,detail?}` | `{description,model,elapsedMs,usage}` |
| POST | `/vision/extract` | `{imageBase64,mime,schema}` | `{fields:[{name,value,confidence}],raw,model}` |
| POST | `/vision/compare` | `{images:[{imageBase64,mime}],question}` | `{answer,differences:[{region,description}],model}` |

约束：

- 图片只接受 `image/png|jpeg|webp`，单张 ≤4MiB，base64 必须校验。
- 使用 `nvidia/nemotron-3.5-super-vl-120b-a12b`；该模型已实测可接收图片消息。
- `extract` 的 `schema` 为字段名数组，模型必须返回严格 JSON，失败返回 `LH_OPERATION_FAILED`。
- 不落盘图片，不写入日志。

## 6. 前端页面

新增五个页面：`router`、`review`、`guard`、`research`、`vision`。安全审查为新建页面，读取 `/guard/policies`、`/guard/pipeline`、`/guard/audit`。

导航顺序：总览、模型库、对话、智能路由、任务审查、安全审查、联网调研、视觉理解、图像、视频、声音、智能体、消息、监控、实测、设置。

页面必须：

- 使用既有 `Card`、`Badge`、`Button`、`Field`、`Notice`、`ResourceState`、`Empty`、`Heading` 组件。
- 使用既有 CSS 变量，不新增硬编码颜色。
- 具备加载态、错误态、空状态。
- 每个面板首屏可见「当前用的哪个模型、为什么」。

## 7. 路由决策文案

`/router/plan` 与 `/router/route` 在返回 `explanation` 字符串之外，另返回 `reasons: [{code, values}]`，`code` 取 `DIFFICULTY_RECOMMENDS`、`HINT_OVERRIDES`、`BUDGET_LOWERS_TIER`、`BUDGET_KEEPS_LOWEST`。前端按 `code` 本地化，不展示后端英文句子。`candidates[].reasonCode` 取 `selected` 或 `alternative`。

`estimatedCostPer1k` 单位为 USD：cheap 0.0002、balanced 0.0009、strong 0.004。`budget` 是单次请求的 USD 上限，低于所选档位单价时降一档，最低停在 cheap。
