# TRAE 协议对齐：官方 1.107.1 / appVersion 3.4.38

本文把 issue #1460 的同机抓包（TRAE CN 1.107.1，`product.json` 的
`appVersion=3.4.38`、`packageType=TRAE_CN`）映射到 `vendor/channel-pack/src`
的实现。范围覆盖模型目录、签到/积分、共享身份头，以及默认关闭的远程会话
对话传输。

## 模型目录

官方请求：

```http
POST https://api5-normal.mchost.guru/api/ide/v1/batch_get_detail_param
```

```json
{"functions":["personal_assistant","assistant","solo_agent","solo_agent_lite","solo_coder","solo_agent_remote","solo_work_lite","solo_work_remote","solo_design_lite","solo_design_remote","builder"],"agent_type":"","current_config_info":{"config_name":"","is_custom_model":false},"mode_type":0,"access_type":1,"ab_force_vids":"","ab_autotest_advanced_mode":0}
```

实现：

| 抓包事实 | 实现 |
|---|---|
| Host `api5-normal.mchost.guru` | `TRAE_CATALOG_HOST` / `TraeProduct.catalogHost`（`trae-product.ts`） |
| 11 个 `functions`（顺序同上） | `TRAE_CATALOG_FUNCTIONS`（`trae.ts`） |
| `access_type: 1` | `TRAE_CATALOG_ACCESS_TYPE` / `traeCatalogRequestBody()` |
| 无 `show_custom_model` | `traeCatalogRequestBody()` 不含该字段 |
| 目录请求 | `TraeAuth.fetchModelsWithCredential()`（`trae-auth.ts`） |
| 网络异常/5xx 回退旧域名 | `traeCatalogHosts()` 返回 `[catalogHost, agentHost]`，只回退一次 |

`DSH_TRAE_CATALOG_HOST` 可覆盖目录基址；`agentHost` 仍是
`https://trae-api-cn.mchost.guru`，供既有对话路径与目录回退使用。
4xx（例如 401）不回退，避免把凭据失效掩盖成一次成功。

## 共享身份头（目录 / 对话）

官方目录抓包的关键值：

| 头 | 值 |
|---|---|
| `x-app-version` | `3.4.38` |
| `x-app-version-code` | `20261124` |
| `x-ide-version` | `3.4.38` |
| `x-ide-version-code` | `20261124` |
| `x-ide-version-type` | `stable` |
| `app-version` | `3.4.38` |
| `package-type` | `stable_cn` |
| `x-bridge-transport` | `aha` |
| `x-harness` | `1` |
| `x-agent-host-type` | `0` |
| `x-lgw-req-sdk-type` | `3` |
| `x-lscbd-aid` / `x-lscbd-platform` | `787976` / `windows` |
| `x-user-region` | `CN` |
| `x-request-id` | `req_<uuid>` |
| `user-agent` | `TraeClient/TTNet` |
| `referer` | `https://trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param` |
| `accept-encoding` | `gzip, deflate, br, zstd` |
| `sec-fetch-*` | `empty` / `cors` / `cross-site` |
| TTNet | `x-tt-trace-id`、`traceparent`、`x-custom-trace-id`、`x-flow-traceparent`、`x-helios`、`x-medusa`、`x-neptune` |

实现：`traeSOLOHeaders()`（目录/对话）与 `traeRawChatHeaders()`（RAW 对话）。
`x-request-id` 每次请求重新生成；TTNet 值在抓包中只记录头名，未展开具体值，
因此实现生成形态合理的随机值，不冒充实测原始值。

设备档案默认是 Windows/Intel：`x-device-type=windows`、`x-device-cpu=Intel`、
`x-os-version=Windows 11`、`x-device-brand=Default string`。可用
`DSH_TRAE_DEVICE_BRAND`、`DSH_TRAE_DEVICE_CPU`、`DSH_TRAE_OS_VERSION`、
`DSH_TRAE_DEVICE_TYPE` 覆盖；不会把抓包者的笔记本型号写死成唯一档案。

## 签到 / 积分

官方 status 请求：

```http
POST https://api.trae.cn/trae/api/v2/ug/checkin_credits/status
```

```json
{"req_source":1}
```

抓包记录 29 个头（原文只展开关键头），实现按 29 个头的集合构造
（`traeCheckinHeaders()`）：

- Market/VSCode：`x-market-client-id: VSCode 1.107.1`、`x-market-user-id`、
  `vscode-sessionid`（64 hex）、`accept-language: zh-CN`、
  `user-agent: VSCode 1.107.1 (Trae CN)`。
- 版本/包/区域：`x-app-version: 3.4.38`、`app-version: 3.4.38`、
  `package-type: stable_cn`、`x-user-region: CN`、`x-request-id`（裸 uuid）、
  `x-lgw-req-sdk-type: 3`。
- 渠道/设备：`x-lscbd-aid`、`x-lscbd-platform`、`x-device-brand`、
  `x-device-cpu`、`x-device-id`、`x-device-type`、`x-os-version`、
  `x-machine-id`。
- 认证/内容：`authorization`、`content-type`。
- TTNet：`x-tt-trace-id`、`x-helios`、`x-medusa`、`x-neptune`。
- HTTP 语义：`accept-encoding`、`accept-language`、`sec-fetch-*`。

同一官方会话的其它请求体：

| 路径 | 请求体 |
|---|---|
| `/trae/api/v2/ug/checkin_credits/status` | `{"req_source":1}` |
| `/trae/api/v2/ug/checkin_credits/claim` | `{"req_source":1}` |
| `/trae/api/v2/pay/ide_user_ent_usage` | `{"require_usage":true,"req_source":1}` |

实现：`TRAE_REQ_SOURCE = 1`（`trae.ts`），`trae-credits.ts` 的 status/claim/usage
都使用它。

设备身份不回退到 #1169/#1174/#1218 之前的行为：

- `X-Device-Id` 仍按账号确定性派生 **15 位数字**（对话与签到共用）。
- `X-Machine-Id` 仍是稳定 **64 位 hex**，不随 token 轮换。
- `vscode-sessionid` 没有真实 VSCode 会话，按账号派生 64 hex。

## HTTP 444

官方签到路径没有把 444 列为可自动处理的返回码。实现把 444 当作
**上游边缘节点拒绝**：

- `trae-errors.ts`：`classifyTraeFields()` 返回 `edge-blocked`；
  `shouldRotateTraeAccount()` / `recordsTraeRateLimit()` 均为 false。
- `trae-credits.ts`：`classifyTraeCheckinError(444)` 返回
  `{ type: 'EdgeBlocked', cooldownSecs: 300 }`。
- `precheckTraeCheckin()` 直接返回 `kind: 'failed'`，`collectClaimResults()`
  不会继续发领取请求；不进入自动重试循环。
- 文案明确说明“上游边缘节点拒绝（可能是协议/设备指纹或风控拦截，不是登录失效）”，
  并保留 `HTTP 444` 事实，不再显示笼统的“签到请求未成功”。

这不是“已由请求头修复”的声明；444 仍可能由出口 IP、风控或协议差异触发。

## 远程会话对话（默认关闭）

`vendor/channel-pack/src/trae-remote-session.ts` 实现抓包中的
`POST /api/remote/v1/chat_sessions` → `GET .../events?reply_to_message_id=...`
流程，并把 `plan_item`（累加 `thought`）/`token_usage`/`done`/`error`
翻译回适配器已消费的 SOLO SSE。默认关闭；只有显式设置
`DSH_TRAE_REMOTE_SESSION=1`（或 `true` / `yes`）且本轮是无工具、无图片的
纯文本时才启用，失败或不适用的请求原样回落到既有
`llm_utils_chat` / `llm_raw_chat`。CN 基址默认
`https://api5-normal.mchost.guru/api/remote/v1`，可用
`DSH_TRAE_REMOTE_BASE_URL` 覆盖。explorer WebSocket、工具调用与图片不在
该传输范围内。

## 未覆盖 / 残余风险

- 远程会话传输是实验性 opt-in：没有真实 CN 账号验证，事件名或
  `custom_model` / `common_params` 字段仍可能与线上有差异；失败会回落到
  既有路径，默认行为不变。
- 本机没有可用的真实 TRAE 账号，以上行为只通过源码与合成响应验证；无法确认真实
  上游对 3.4.38 身份头、`access_type: 1` 与 29 头签到请求的响应。
- 目录只请求官方 11 个 function；`TRAE_CHANNELS` 中的 `chat_v3`、`git_ai`、
  `multimodal` 等专用通道不再出现在目录请求里。只在这些通道下架模型可能因此
  不可见，需要真实账号回归确认。
