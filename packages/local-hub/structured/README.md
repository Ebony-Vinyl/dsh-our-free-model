# Structured table prediction

本地工坊支持离线表格校验。托管目录与预测暂停，HTTP 接口返回 503，不上传表格或读取旧密钥。下方接口约束供本地校验和自定义测试端口使用。

## 请求格式

- 单表使用 Kumo Tabular 的数组格式。`task.kind` 为 `regression` 或 `classification`，`task.target` 显式指定列名 `column_name` 和类型 `dtype`。训练样本应包含目标列，待预测行应去掉目标列。
- 关联表使用 Kumo Relational 生成的单次完整请求，需要先通过 SDK 的 `PredictiveQuery.materialize` 准备关系、时间和上下文。界面不会自动推断关联关系。当前支持回归和二分类的数组表格，不支持自动拆批。
- 原有字符串任务格式保留本地校验。因为没有明确指定目标列，默认托管适配器不会把它发送到 EAC。
- 两种请求均接受 SDK 的可选 `metadata` 和 `inference`。按 `row_index` 对齐结果并只显示请求的字段。不含行号的旧适配器按原顺序处理。

## 导出接口

```js
createStructuredModule(ctx, options = {})
createStructuredEnvelope(input)
validateStructuredEnvelope(input)
validateStructuredSchema(envelope)
isRfc3339Timestamp(value)
```

`index.mjs` 导出模块工厂及只读 `HOSTED_ENDPOINTS`；`envelope.mjs` 导出 envelope 工厂、校验函数和 `REQUEST_KEYS`；`schema.mjs` 导出 schema 校验、时间戳校验、`DTYPES`、`MODEL_IDS`、`TASKS`、`MAX_STRUCTURED_BYTES`、`MAX_STRUCTURED_ROWS` 和 `MAX_STRUCTURED_NODES`。

`createStructuredModule` 返回 `{id:'structured', routes, engines:[], capabilities, snapshot, close}`。模块只通过显式工厂注册，由集成人在公共 registry 装配；本文件域不修改注册表。`close()` 幂等，关闭后拒绝继续使用路由，并通过 `AbortSignal` 取消在途调用。

管理路由挂在现有特权管理入口 `/api/management/local-hub` 下：

| 方法 | 路径 | 结果 |
| --- | --- | --- |
| GET | `/structured/models` | 两个候选模型、任务列表与 `verified:false` |
| POST | `/structured/validate` | `{valid,errors:[{path,code,message}],normalized}`；失败时 `normalized:null` |
| POST | `/structured/predict` | 缺调用端口时 HTTP 503；注入后返回 `{rows,warnings,modelInfo}` |

两个 POST 路由要求六个 envelope 基本字段，可选字段包括 `metadata` 和 `inference`。`createStructuredEnvelope` 在无效输入时抛出附带 `errors` 的 `LocalHubError`。校验结果中的错误码及所有抛错沿用现有 Local Hub `ERROR_CODES`。`/structured/validate` 与 `/structured/predict` 的 HTTP 请求体上限为 `MAX_STRUCTURED_BYTES`（192 KiB，包含 JSON 空白），schema 同时对整份 envelope 的 JSON 字节数、所有数据表的合计行数（`MAX_STRUCTURED_ROWS`，4,000）和 JSON 节点数（`MAX_STRUCTURED_NODES`，10,000）做硬上限，以保证合法请求的规范化响应仍落在公共管理 DTO 的 256 KiB / 12,000 节点预算内；超过任一上限返回 `LH_INVALID_INPUT`，HTTP 请求体超限返回 `LH_BODY_TOO_LARGE`。

调用端口为宿主内部注入的函数：

```js
createStructuredModule(ctx, {
  async invoke(envelope, { signal, endpoint }) {
    return hostOwnedTransport(envelope, { signal, endpoint })
  },
})
```

`endpoint` 由模块固定映射，不接受浏览器提供 URL。认证、授权和传输策略由宿主负责；模块没有默认 `fetch` 或其它网络回退。端口可返回解析后的 JSON 对象，或真实 HTTP `Response`。响应接受 `{rows:[记录], warnings?:[字符串]}`、`{predictions:[记录]}` 或 `{predictions:{format:'arrays',columns:[...],rows:[[...]]}}`。每一条预测必须包含所请求的输出字段，行数必须与预测实例行数一致；非成功 HTTP 响应、无效 JSON 或不符合约定的结果统一映射为 `LH_OPERATION_FAILED` / HTTP 502。只投影请求的输出字段，`modelInfo` 固定为 `{id,task,verified:false}`，不信任上游自报的验证状态。

## 本地验证

```powershell
node --test "packages/local-hub/structured/tests/*.test.mjs"
```

测试覆盖旧格式兼容、目标列、授权、凭据隔离、模拟端点、结果顺序与错误处理。测试不会调用真实 EAC 账号。
