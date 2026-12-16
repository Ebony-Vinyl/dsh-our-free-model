# ADR-0005：账号凭据失败的单点恢复权威

- 状态：Accepted
- 日期：2026-12-15

十个 EAC 账号渠道（LobsterAI、Qoder、Qoder 中国版、TRAE、Cline、Loomy、Raccoon、MiniMax、Gemini、ZCode）都是「一次请求挂在一个账号上」。某个账号的登录凭证过期会让这次请求直接失败，即使池里还有别的可用账号。此前各适配器各自实现了口径不同的 `401 → 续期 → 换号`，MiniMax 有「过期就先续期」却完全没有换号，ZCode/Qoder 出于业务原因刻意不换号。

1. `vendor/channel-pack/src/queue-rotation.ts` 的 `withQueueAccountRotation` 是**唯一**权威。凭据失败（`AUTH` / `MISSING_CREDENTIAL`）在**外层**统一兜住，不逐个适配器补写同一套语义。判据在 `account-failover.ts:isCredentialFailure`，只按 `LlmError.code` 判定，不按文案或状态码（翻译后状态码已丢失）。

2. **只在错误逃到外层时介入**，因此不覆盖各渠道刻意的内部判断：Qoder 只对业务码 `105`/401 续期、ZCode 不因 401/1002/3012 换号 —— 它们自己处理完仍失败时才走到集中层，此时换号正是期望行为。既有 `shouldRotateTraeAccount` / `isClineRotatableFailure` / `shouldRotate*` 一律不重写。

3. **「每账号每请求仅续签一次」复用既有预算**：`QueueRequest.authRefreshes`（原本给服务端认证续期记账）。不新增状态字段，避免出现第二套刷新预算。续签走 `scoped.refresh` 而非 `options.refresh`，预算记账只有一处实现。

4. **换号必须 `pinned` 预选**。适配器注入的 `resolveCredential` 闭包捕获的是**原始 pool**，绕过本轮排除用的 Proxy；只把账号 id 记进 `request.tried` 会让死号被重新选中直到超时。故换号时同时写入 `request.pinned`，`scoped.resolveCredential` 首个分支消费它。`pinned` 同时避免落进排队轮换分支，否则显式凭据错误会被改写成 `LlmError(..., 'QUEUE')`。

5. **偏好落独立文档** `account-failover.json`（`channel-pack/` 子目录，原子写 + `0o600`）。理由同 `auto-checkin.json`：`state.json` 被本插件整体替换，旧版本整份重写会静默抹掉不认识的键。默认值 **默认开**（`enabled !== false`），对齐自动签到惯例。

6. 两个开关**互相独立**：`failover`（过期换号）与 `resignOnce`（首次过期续签一次）。只开续签不开换号 = 续签成功就用、失败就把原错误抛给用户；只开换号不开续签 = 一个号过期就直接换下一个。任何一个都不隐含另一个。环境变量 `DSH_ACCOUNT_FAILOVER` / `DSH_ACCOUNT_RESIGN_ONCE` 优先并如实上报 `overriddenByEnv`。

7. **不持久化任何「哪个账号过期了」**。过期是即时且可自愈的事实；落盘会制造需要 TTL 回收、跨重启误伤账号的第二份「账号健康」账本。网络类失败只让该账号退出**本轮**选择，绝不写不可用标记 —— 否则一次网络抖动会连锁判死十个账号。

8. RPC `account.failover` 是唯一读写入口（省略字段 = 只读；非法值一律 `bad-request`，不静默回落）。界面开关非乐观更新：新位置只来自服务端回显。

守门：`scripts/account-failover-test.mjs`（在 `channel-pack-test.mjs --source` 内执行，覆盖换号、仅一次续签、断网不判死、投递后不重放、开关关闭时语义不变、非法值拒绝）。回滚 = 关掉两个开关，热路径回到既有行为。
