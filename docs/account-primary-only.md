# 账号渠道：仅用主账号（不自动换号）

对应 issue #1459。开关是**全局**的（所有账号渠道共用），持久化在
`$DSH_HOME/channel-pack/rate-limit-spread.json` 的 `primaryOnly` 字段，默认
`false`。文档缺键、损坏或字段不是布尔值时按 `false` 处理，旧文档可直接升级。

## 用户操作

渠道页「限流打散」区域新增第三个开关「仅用主账号（不自动换号）」。打开后，
自动选号只使用手动排序里的第一个启用账号；其它账号仍保留在列表中，可用于
手动测试、启停和调整顺序，但不参与自动调用。

## 选号语义

- **主账号**：该 provider 的账号列表（即用户在 Channel Pack 里拖拽出的手动
  顺序）中第一个 `enabled` 账号。停用的账号会被跳过，下一个启用账号成为主账号。
- `primaryOnly=true`：只尝试主账号。以下任一情况直接返回 `null`（适配器最终
  向上返回错误），**不会**顺延到备用账号：
  - `suspendedUntil` 在未来（暂停 / 冷却 / 额度耗尽记录）；
  - 目标模型的 `modelRateLimits[modelId]` 在未来；
  - 账号 id 出现在调用方的 `excludeAccountIds`；
  - 凭据缺失、读取失败或 JSON 损坏。
- `primaryOnly=false`：既有候选过滤、手动顺序、可选轮转和凭据回退行为不变。
- 显式按账号 id 的操作（例如 `resolveCredentialForAccount`、手动测试）不受
  本开关影响，备用账号仍可被手动使用。

## 与「多账号轮转」的冲突

采用「**保留 `rotation` 存储值，`primaryOnly` 在选号时优先**」的方案：

- 两者同时为 `true` 时，选号仍然只走主账号；
- 不会静默把已保存的 `rotation` 改成 `false`；
- UI 在 `primaryOnly` 开启时禁用轮转开关，并显示「仅用主账号优先，轮转设置
  保留但不生效」；
- `scripts/rate-limit-spread-test.mjs` 的 `conflict` 用例固定了这一行为。

## RPC 契约

`rateLimit.spread` 的读 / 写都接受可选的 `primaryOnly: boolean`，非布尔值返回
`bad-request`；响应为 `{ rateLimitSpread: { delay, rotation, primaryOnly } }`。
只发送 `delay` / `rotation` 的旧调用方保持兼容。

## 边界

- 当前账号模型没有独立的 quota 字段；额度耗尽/限流通过 `suspendedUntil` 与
  `modelRateLimits` 表达，因此本开关以这两个字段为准。
- `vendor/channel-pack/pack.js`、`packages/standalone/channels/business.mjs` 与
  独立端 Web 资源由生成器重建，`--check` 门已通过。
- `types.ts` 不在本次文件范围内，RPC 的 `primaryOnly` 扩展类型定义在
  `channel-pack-rpc.ts` 的 `rateLimit.spread` 分支旁。
