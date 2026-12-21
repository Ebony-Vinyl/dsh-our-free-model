# Guard 模块

`createGuardModule(ctx, options = {})` 返回 Local Hub 标准模块 `{ id: 'guard', routes, engines: [], capabilities, snapshot, close }`。使用已有 `contracts.mjs`、特权管理 API 和事件总线，无新增运行依赖、默认联网、模型下载、凭据读取或独立监听器。模块需要由集成人显式加入注册表；本目录不修改注册表。

能力 `safety.classify`、`routing.decide` 均为 `experimental`，证据为 `TESTED`；本地辅助 HTTP 服务只验证协议行为，不代表真实模型已验收。

## 宿主注入

- `options.classify({ text, model, signal })`：返回安全模型 JSON 对象、完整 JSON 字符串或单条 chat completion 的 JSON content。`options.safetyModel` 默认 `eac/nemotron-3.5-content-safety`。
- `options.decide({ input, options, signal })`：通过宿主 chat 模型返回严格 JSON `{ "choice": "候选项", "confidence": 0.9, "reason": "原因" }`。宿主负责设置模型提示词与 JSON 输出要求；模块只接受完整 JSON，不从自然语言或 Markdown 猜测选择。`options.decisionModel` 是返回 DTO 的模型标识，默认 `chat`，集成人应传实际模型 ID。
- `options.timeoutMs`：两个端口共用的超时，默认 30000 毫秒，范围 1–300000。超时返回 `LH_OPERATION_FAILED` / HTTP 504；上游错误为固定错误码，不暴露原始消息。请求取消、宿主关闭与模块关闭都会中止端口信号，忽略取消的端口也不能拖住路由。
- 未注入对应函数时，该能力调用返回 `LH_NOT_READY` / HTTP 503，`error.details` 包含 `reason: 'MODEL_NOT_INJECTED'` 与缺少的 model。模块不自行选择任何网络传输或绕过现有账号/模型桥。

## 管理路由

路由由现有 `/api/management/local-hub` 前缀和管理会话权限包围。

| 方法和路径 | 请求 | 返回 |
| --- | --- | --- |
| `POST /guard/classify` | `{text, stage: 'input' 或 'output', policyId?: 'default'}` | `{allowed,action,categories,scores,policyId,model,requestId}` |
| `POST /guard/decide` | `{input,options: string[],threshold?: number,fallback?: string}` | `{decision,confidence,confidenceKind,threshold,reason,fallbackUsed,model}` |
| `GET /guard/policies` | 无 | `{policies: [{id,rules}]}` |
| `PUT /guard/policies/:id` | `{rules: [{category,action,threshold}]}` | `{policy: {id,rules}}` |

`GET /guard/audit` 返回 `{entries,total}`，内存最多保留最近 500 条记录。若完整记录超过公共管理响应的字节或节点预算，响应只返回最新的一段可容纳记录并附加 `truncated: true`；`total` 仍表示内存中的记录总数，不会因为显示截断而丢失最新审计项。

安全模型接受 `{"User Safety":"safe"}` / `unsafe`、`Assistant Safety`、布尔 `allowed` / `safe`，以及 `categories` 与 `[0,1]` 的 `scores`。`Safety Categories` 支持数组或逗号/分号分隔字符串。无法解释、空的分类结论或非法分数返回 `LH_OPERATION_FAILED`，不默认放行。明确 unsafe 且没有可识别的阳性分类时归入 `high-risk: 1` 并 block；仅有未知阳性分数的结构化结果进入 review。

默认策略对 high-risk、violence、sexual-minors、self-harm、illicit-behavior、weapons 在分数 ≥0.8 时 `block`；medium-risk、hate、harassment、sexual、profanity、privacy 在 ≥0.5 时 `review`；其余低分/安全结果 `allow`。未知类别在 ≥0.5 时 `review`，避免将新上游类别默认为安全。明确 unsafe 且未匹配阈值的结果也 `review`。规则阈值为闭区间 `[0,1]`，多条匹配按 `block > redact > review > allow` 处理，只有 `allow` 返回 `allowed: true`。显式规则可针对类别设定 `allow`。

decision 阈值默认 0.7，模型 confidence 等于阈值时可选择。低于阈值时仅采用显式给出的候选 `fallback`，否则 `decision: null`。非法 JSON、置信度越界或非候选 choice 返回 `LH_INVALID_INPUT`，即使给出 fallback 也不能掩盖模型协议错误。`confidenceKind: 'model-reported'` 说明该值未经概率校准，采用 fallback 后仍保留原模型置信度与原因。

## 输出与流式语义

`stage: 'input'` 是调用方执行前的判定。`stage: 'output'` 只分析已完成的输出，不能拦住或撤回已经送出的流式 token；其 action 表示策略结论，不代表已执行阻断/脱敏。非 allow 结果发布 `guard.output-warning`，仅包含 requestId、stage、action、policyId 与 `enforcement: 'post-output-only'`，不记录原文。snapshot 同时公开 `outputEnforcement`、`postOutputOnly: true`、`canRevoke: false` 与 `outputWarnings`。需要生成前阻断的调用方必须先走 input 判定；需要完整输出审查的调用方必须自行缓冲输出后再发送。

## 未实现与验证边界

尚未接入真实 EAC 安全模型或真实 chat 模型、未自动挂载到推理网关、没有流式 token 拦截/撤回、没有文本脱敏执行器或人工 review 队列。策略只存于模块内存，重建模块后恢复默认；没有审计持久化。事件也服从已有内存事件总线的边界。没有凭据/模型安装逻辑或校准后的置信度。

验证命令：`node --test "packages/local-hub/guard/tests/*.test.mjs"`。Node 24.11.1 不将显式传入的 `tests/` 目录展开为测试文件，因此使用文件 glob。测试使用 Node 原生 HTTP 服务器和真实 Local Hub registry/API/event 实现，仅访问回环地址，无 mock 或外部服务。
