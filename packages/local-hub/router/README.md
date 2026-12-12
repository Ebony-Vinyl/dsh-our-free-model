# 智能路由

`createRouterModule(ctx, options = {})` 返回 `{ id: 'router', routes, engines: [], capabilities, snapshot, close }`。模块复用 Local Hub 的注册、鉴权、错误与生命周期契约，不启动监听器、不读取凭据、不默认联网，不修改注册表。集成人须显式注册工厂并注入宿主端口。

能力 `routing.route` 与 `routing.escalate` 均为 `experimental` / `TESTED`；此证据表示本地机制测试通过，不代表真实上游验证。

## 管理 API

路径相对 `/api/management/local-hub`：

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/router/profiles` | 默认策略及三档模型、相对成本、估计延迟 |
| POST | `/router/plan` | `{prompt,tierHint?,budget?}`，生成计划，永不调用执行端口 |
| POST | `/router/execute` | `{planId}`，执行仍在内存中的计划 |
| POST | `/router/route` | `{prompt,tierHint?,budget?,execute?}`，默认只规划；`execute:true` 返回计划字段及 `result` |
| GET | `/router/history` | 最近 200 条，按新到旧排序 |

`prompt` 为非空字符串，最多 16000 个 UTF-16 代码单元。`tierHint` 接受 `cheap|balanced|strong`，缺省自动选择，`auto` 字面量无效；`budget` 接受非负有限数值，表示 USD 参考上限。难度分数 `<0.35` 选 cheap，`0.35–0.7` 选 balanced，`>0.7` 选 strong。先应用 `tierHint`，再比较所选档位的 `estimatedCostPer1k`；预算低于该数值时仅降一档，cheap 保持最低档。一次降档后成本仍可能超出极低预算。候选列表始终包含三个模型、相对推荐分及理由，说明难度推荐、手动覆盖和预算调整。

成本 `1/3/10` 是每千 token 的相对单位，非货币价格。计划成本按启发式输入 token 数加 512 个输出 token 估算；延迟是静态参考值，非实测承诺。

## 宿主端口

```js
createRouterModule(ctx, {
  classifyDifficulty: async ({ prompt, signal }) => ({ score: 0.5, band: 'moderate', reasons: ['Medium analysis task.'] }),
  execute: async ({ modelId, messages, signal }) => ({ answer: 'Model answer', usage: { total_tokens: 42 } }),
  timeoutMs: 30000,
})
```

`/plan` 每次至多调用分类端口一次，不调用执行端口。未注入分类端口时，根据中英文长度、代码块、多步指令、推理词、数学符号和专业词表估算难度。显式的 `/route execute:false` 以及省略 `execute` 都仅使用本地启发式，不调用任何模型端口。

注入的分类结果须含 0–1 分数、`easy|moderate|hard|expert` 及 1–8 条非空理由（每条最多 240 个代码单元）；`>0.7` 分数须对应 hard/expert，其余须对应 easy/moderate。分类调用或结果异常返回 502 `LH_OPERATION_FAILED`，并带 `details.stage: 'classify'`，不退回伪造分数。

执行端口接收完整模型 ID 与单条 user 消息。成功结果需含非空答案（最多 16000 个代码单元）；用量只投影标准 token 数字字段，缺失为 `null`，执行耗时采用 `ctx.clock()` 差值。未注入端口返回 503 `LH_NOT_READY`，`details.reason: 'MODEL_NOT_INJECTED'`。成功执行的计划缓存结果，再次执行返回同一结果；同计划并发执行返回 409 `LH_BUSY`。取消、超时与关闭会中止注入信号，原始上游异常不进入错误响应。

计划与历史只存在于内存，均有 200 条上限，旧计划淘汰后不可执行。历史 prompt 只保留前 200 个代码单元；历史难度理由仅存首条的前 40 个代码单元，以满足共享 API 的响应体预算。完整 prompt 仅在有界私有执行计划中短暂保留，不写磁盘、事件或日志；`close()` 清空内存并取消活动调用。

当前没有审查端口、自动重试升级或持久化恢复；`reviewScore` 预留为 `null`。`routing.escalate` 表示按难度或手动 hint 选择更强档位。真实号池验证与产品注册由集成人负责。

## 验证

```powershell
node --test "packages/local-hub/router/tests/*.test.mjs"
```

测试使用 Node 内置测试框架、真实本地 HTTP 分类/执行服务与管理 API，不替换函数、不访问外部服务。
