# Structured table prediction

本地工坊提供表格校验和实验性预测。校验不调用模型。点击「尝试预测」才会向 NVIDIA 发送表格数据，可能消耗账户额度。请勿提交敏感信息。上游真实账号尚未验收，结果保留 `verified: false`。

桌面版和独立端通过现有的 NVIDIA NIM 配置调用托管端点。需要启用聚合渠道、配置官方默认地址和 API Key，并通过 GitHub 授权与 Star 核验。自定义网关密钥不会转发给官方端点。没有调用端口的宿主继续提供本地校验。

## 请求格式

- 单表使用 [Kumo Tabular](https://docs.nvidia.com/sdgm/client/kumo-tabular/get-started/quickstart) 的数组格式。`task.kind` 为 `regression` 或 `classification`，`task.target` 显式指定列名 `column_name` 和类型 `dtype`。训练样本应包含目标列，待预测行应去掉目标列。
- 关联表使用 [Kumo Relational](https://docs.nvidia.com/sdgm/client/kumo-relational/get-started/rfm) 生成的单次完整请求，需要先通过 SDK 的 `PredictiveQuery.materialize` 准备关系、时间和上下文。界面不会自动推断关联关系。当前支持回归和二分类的数组表格，不支持自动拆批。
- 原有字符串任务格式保留本地校验。因为没有明确指定目标列，默认托管适配器不会把它发送到 NVIDIA。
- 两种请求均接受 SDK 的可选 `metadata` 和 `inference`。按 `row_index` 对齐结果并只显示请求的字段。不含行号的旧适配器按原顺序处理。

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

两个 POST 路由要求六个 envelope 基本字段，可选字段包括 `metadata` 和 `inference`。`createStructuredEnvelope` 在无效输入时抛出附带 `errors` 的 `LocalHubError`。校验结果中的错误码及所有抛错沿用现有 Local Hub `ERROR_CODES`。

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

测试覆盖旧格式兼容、目标列、授权、凭据隔离、模拟端点、结果顺序与错误处理。测试不会调用真实 NVIDIA 账号。
