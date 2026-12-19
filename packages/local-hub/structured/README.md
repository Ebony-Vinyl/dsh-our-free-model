# Structured table prediction

该模块实现 Local Hub 的结构化表格请求构造、本地校验及显式注入调用端口后的结果归一化。真实 NVIDIA SDM 可用性结论为 **未验证（`verified:false`）**。本地 HTTP 测试只验证本模块的管理路由和字节传输，不代表真实端点可调用。

模块本身不发出网络请求、不获取凭据、不安装依赖。默认没有 `invoke` 调用端口，预测返回 HTTP 503 / `LH_NOT_READY`，响应的 `error.details` 携带 `reason:'verified:false'` 与 `verified:false`。注入端口不会提升能力状态：`tabular.predict` 始终为 `hidden`，证据等级始终为 `SOURCE`，模型列表、快照及结果中的验证状态始终为 `false`。

## 已知端点与限制

- 托管端点为 `POST https://ai.api.nvidia.com/v1/structured-data/nvidia/kumo-relational/predictions` 与 `https://ai.api.nvidia.com/v1/structured-data/nvidia/kumo-tabular/predictions`；自建 NIM 为 `/v1/predictions`。
- 真实请求必填 `model/task/schema/context/predict/output`；`context.instance_table` 与 `predict.instance_table` 形如 `{format:'arrays', columns:[列名...], rows:[[...]]}`；`schema.<table>.columns` 是 `{列名:{dtype}}` 字典；dtype 白名单为 `bool,float32,float64,int32,int64,string,stringlist,timestamp[us]`；timestamp 必须是带 Z 或 UTC 偏移的 RFC3339 字符串；`output.fields` 只接受模型支持的输出名（relational 的 binary_classification 支持 `prediction` 与 `probabilities`）。
- `kumo-relational` 至少需要一张关联表；高层 SDK 走 `PredictiveQuery(...).materialize(...)`，手工拼 Request 可能被拒。因此本模块只做请求构造与校验，不宣称真实可调用。

本地 envelope 采用同名表映射：`schema.instance_table` 对应 `context.instance_table` 和 `predict.instance_table`；关联表按 `schema.<table>` 与 `context.<table>` 配对。此布局用于 OFM 的请求构造与校验，尚未通过真实托管服务验收。未执行 SDK 的 materialize，不会自动推断预测查询或补造关联关系。验证通过只表示通过这些本地规则。

上述托管端点真实存在，envelope 已通过本地校验测试；手工 envelope 仍可能被服务端拒绝，因此真实可用性保持 `verified:false`。

`binary_classification` 的本地输出白名单为 `prediction`、`probabilities`；`regression` 保守限定为 `prediction`。两个模型提供这些任务作为候选目录，真实任务和输出支持范围仍需上游验证。时间戳校验包含日历日期、时分秒、时区和最多六位小数；不接受没有时区的本地时间。整数值需要在 JavaScript 可安全表示的范围内，`null` 允许表示缺失值。每一行的值数量必须与列名数量一致，列名不得重复，预测列必须完整覆盖 schema 列，列顺序可以不同。

## 导出接口

```js
createStructuredModule(ctx, options = {})
createStructuredEnvelope(input)
validateStructuredEnvelope(input)
validateStructuredSchema(envelope)
isRfc3339Timestamp(value)
```

`index.mjs` 导出模块工厂及只读 `HOSTED_ENDPOINTS`；`envelope.mjs` 导出 envelope 工厂、校验函数和 `REQUEST_KEYS`；`schema.mjs` 导出 schema 校验、时间戳校验、`DTYPES`、`MODEL_IDS` 和 `TASKS`。

`createStructuredModule` 返回 `{id:'structured', routes, engines:[], capabilities, snapshot, close}`。模块只通过显式工厂注册，由集成人在公共 registry 装配；本文件域不修改注册表。`close()` 幂等，关闭后拒绝继续使用路由，并通过 `AbortSignal` 取消在途调用。

管理路由挂在现有特权管理入口 `/api/management/local-hub` 下：

| 方法 | 路径 | 结果 |
| --- | --- | --- |
| GET | `/structured/models` | 两个候选模型、任务列表与 `verified:false` |
| POST | `/structured/validate` | `{valid,errors:[{path,code,message}],normalized}`；失败时 `normalized:null` |
| POST | `/structured/predict` | 缺调用端口时 HTTP 503；注入后返回 `{rows,warnings,modelInfo}` |

两个 POST 路由只接受六个 envelope 顶层字段，未知字段由现有管理 API 或 envelope 工厂拒绝。`createStructuredEnvelope` 在无效输入时抛出附带 `errors` 的 `LocalHubError`。校验结果中的错误码及所有抛错沿用现有 Local Hub `ERROR_CODES`。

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

测试使用 `node:test` 和真实 loopback 辅助 HTTP 服务，覆盖合法请求、必填字段、dtype、时间戳、表格列/行、关联表、输出字段、503 默认禁用、注入本地调用、错误投影与关闭。不调用任何真实 NVIDIA 服务；不使用 mock。

当前 Windows / Node v24.11.1 的 `node --test packages/local-hub/structured/tests/` 会把目录作为模块入口并报 `MODULE_NOT_FOUND`，因此使用上述原生 test-runner glob。实测结果：19 项通过、0 失败。
