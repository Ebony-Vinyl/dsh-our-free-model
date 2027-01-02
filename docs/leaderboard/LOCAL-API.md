# 排行榜本地桥接 API

两端共用 `src/leaderboard/api.mjs`。前端只调用当前宿主，路径由下表前缀加本文的相对路径组成。

| 宿主 | 前缀 | 前置条件 |
| --- | --- | --- |
| 独立端、桌面版 | `/api/management/leaderboard` | 同源特权管理会话。单独的推理 Key 或仅用该 Key 换取的会话没有权限 |
| DSH 插件 | `/api/our-free-model/leaderboard` | 通过 DSH 的宿主访问检查 |

所有成功响应均为 HTTP 200 JSON。POST 和 PATCH 发送 `Content-Type: application/json`，无参数时发送 `{}`。GET 无请求体。DELETE 可发 JSON 或使用查询参数。两端都返回 `Cache-Control: no-store`。下文类型中的时间戳 `expiresAt`、`nextPollAt` 使用 Unix 毫秒，间隔和剩余时间使用秒，`generatedAt` 使用 ISO 8601 时间字符串，`day` 为 UTC+8 日历日 `YYYY-MM-DD`。

## 页面加载和隔离

1. 打开页面、切回页面或手动刷新时先读 `GET /status`。已登录时宿主调用远端 `GET /v1/me` 读取最新设置。未登录时仅返回本机登录状态和正在等待的授权。
2. 仅在 `signedIn === true && user.contribute === true` 时请求 `/top`、`/me/rank`、`/overview`。每次读取前宿主都核实远端参与状态，同时发起的读取可共用尚未完成的资料请求。未登录返回 401，未参与返回 403 和 `Contribution is required`。两种情况都不会请求受限数据。
3. 远端榜单约有 30 秒缓存。宿主没有榜单、排名或概览缓存，不做后台轮询，离线失败不会回退到历史结果。切换周期时只刷新榜单和名次。资料更新、退出、删除或会话失效会使正在返回的旧数据失效。
4. 前端应在退出、删除成功、关闭贡献、收到排行榜 401 或参与检查 403 时清空页面已有数据，取消或忽略旧请求。401 只重置排行榜登录。403 保留登录并重读 `/status`。即使昵称与授权相同，`sessionVersion` 变化时也要关闭旧确认框并丢弃旧会话的数据和请求结果。

## 错误处理

宿主访问检查发生在本桥接层之前。独立端的控制台会话失败仍沿用宿主原有的字符串 `error`。排行榜请求进入桥接层后，错误统一使用如下 JSON 结构。

```json
{ "error": { "code": "RATE_LIMITED", "message": "Please try again later", "retryAfter": 60 } }
```

| HTTP | error.code | 前端处理 |
| --- | --- | --- |
| 400 | `INVALID` | 修正请求体、参数或昵称 |
| 401 | `UNAUTHORIZED` | 停止显示排行榜数据，回到排行榜登录界面，保持控制台登录 |
| 403 | `FORBIDDEN` | 停止展示数据，核实贡献设置 |
| 404 | `NOT_FOUND` | 路由或资源不存在，不可将删除失败展示为成功 |
| 409 | `CONFLICT` | 展示冲突原因。若会话或设置已变化，重读状态 |
| 429 | `RATE_LIMITED` | 使用可选的 `error.retryAfter` 非负整数秒倒计时，无值时允许稍后手动重试 |
| 503 | `UNAVAILABLE` | 服务不可达、响应不可用、宿主未启用或安全存储不可用 |

保留规范的服务端错误码和安全的昵称校验及冲突提示。`UNAVAILABLE` 一律返回 `Leaderboard unavailable`。其它错误中的凭据、供应商、内部地址和诊断内容也会被通用提示替换。远端 HTTP 401 优先于错误体中的其它码，错误体损坏时仍清会话并返回 401。名次请求没有嵌套的 `rankError` 成功响应。

## 设备登录和状态

```ts
type User = { contribute: boolean, public: boolean, nickname: string | null }
type Device = {
  userCode: string, verificationUri: string, expiresAt: number,
  expiresIn: number, interval: number, nextPollAt?: number
}
type Status = {
  configured: true, signedIn: boolean, user: User | null,
  sessionVersion: string | null, device: Device | null, source: 'eac'
}
type Poll =
  | { status: 'idle' | 'expired' | 'denied' }
  | { status: 'pending', interval: number }
  | { status: 'ok', user: User, sessionVersion: string }
```

| 方法和路径 | 返回值 | 行为 |
| --- | --- | --- |
| `GET /status` | `Status` | 已登录返回最新资料及当前 `sessionVersion`。未登录时 `user` 和 `sessionVersion` 均为 `null`，无待授权设备时 `device=null` |
| `POST /auth/start` | `Device` | 调用远端 `POST /v1/auth/device/start`。同一宿主只允许一个流程，重复开始或已登录返回 409。服务端限制每 IP 每小时 10 次 |
| `GET /auth/poll` | `Poll` | 宿主调用远端 `POST /v1/auth/device/poll`。无流程返回 `idle`，初次落盘成功后返回资料和本机 `sessionVersion` |
| `POST /auth/cancel` | `{ok:true}` | 取消本机等待，包括远端已签发令牌但宿主仍在写盘的阶段。取消中的写入会被清除，迟到的成功响应不会恢复登录 |
| `POST /logout` | `{ok:true}` | 撤销远端会话并立即清除本地会话。即使远端失败也清本机，前端仍会收到相应错误 |

只展示 `userCode` 和经验证的 GitHub 官方设备授权链接。测试回环链接仅在使用回环服务时有效。宿主将私有设备码保存在进程内存中，取消、结束或重启后不能继续使用。前端不传设备码或会话令牌。到达 `expiresAt`、成功、拒绝或取消后停止轮询。

按 `interval` 等待后再轮询。`slow_down` 通常按 `pending` 返回，间隔至少增加 5 秒，并尊重更大的服务端提示。上游 429 带有效 `retryAfter` 或 `Retry-After` 时优先返回 429，宿主把该设备流程的 `nextPollAt` 延后至原截止时间与收到响应时刻加等待秒数两者中较晚的一项。冷却期内 `/status` 的 `device.nextPollAt` 给出最早可轮询时间。提前调用 `/auth/poll` 返回 200 和 `{status:'pending', interval:剩余秒数向上取整}`，不访问上游。重新挂载页面或切回前台不能重置等待时间。

`sessionVersion` 由宿主随机生成，仅用于比较本机登录会话，不含身份信息或令牌，不能替代鉴权。每次登录和宿主重启恢复会话都重新生成。修改授权或滑动续期保持原值。退出、注销成功、过期和排行榜 401 清空该值。

宿主在独立的 AES-256-GCM 凭据库中保存绑定服务地址的会话。初次登录落盘失败返回 503。因取消、过期、响应无效或初次写盘失败而丢弃的有效令牌，宿主会尽力调用一次远端 `POST /v1/auth/logout` 撤销。内存会话按 30 天滑动续期，较上次成功写入的到期时间延长至少 24 小时才写盘。续期写盘失败保留内存会话和原业务成功结果，下次成功请求重试。重启只能恢复已落盘的有效会话。

凭据库打开失败可重试。独占锁冲突时返回 503，不清理文件。检测到密文损坏时普通读取返回 503，明确执行 `/logout` 或 `/auth/start` 可在持锁后重建排行榜专用会话库。无法解密的旧令牌无法用于远端撤销。密钥与密文由同一操作系统用户的私有目录权限保护。升级时清除旧版明文排行榜文件和临时文件，需重新登录排行榜。宿主不保存排行榜资料副本，不向前端暴露服务地址、代理设置、登录令牌、私有设备码、GitHub 数字 ID、邮箱或头像。

## 贡献、公开和注销

| 方法和路径 | 请求体 | 返回值 |
| --- | --- | --- |
| `GET /me` | 无 | `User`，只含远端资料 |
| `PATCH /me` | 下述部分更新对象 | `User` |
| `POST /consent` | 同上，适用于只支持 GET/POST 的宿主请求助手 | `{user: User}` |
| `DELETE /me`、`DELETE /data` 或 `POST /delete` | 必填 `{"sessionVersion":"<打开确认框时的值>"}`，也可使用 `?sessionVersion=...` | 远端 `DELETE /v1/me` 成功后返回 `{ok:true}` 并清除会话 |

**注销不再接受无参调用。** 打开确认框时捕获当时的 `sessionVersion`，确认时原样提交。不要在提交前读取新值替换旧值。查询参数和 JSON 二选一，重复传值或请求体含额外字段返回 400。宿主在同一段同步操作中校验代次并锁定要删除的会话。未登录返回 401。已登录但代次缺失或不匹配时返回 409 `CONFLICT`，明确提示会话已变化、未删除任何数据，不发远端请求。此时关闭弹窗，刷新状态，要求用户重新确认。代次只在本地校验，远端请求仅使用匹配会话的令牌。

授权更新示例

```json
{ "contribute": true, "public": false, "nickname": "night-owl" }
```

- 更新对象至少含一个上表所示设置字段，拒绝额外字段和非布尔开关。两项授权默认关闭。仅修改昵称不会代为开启贡献或公开。
- `contribute=true, public=false` 为匿名贡献。关闭贡献时同步关闭公开。显式请求 `public=true` 时，更新后必须已贡献且有合法昵称。
- 昵称可用 `null` 清空。字符串按 Unicode 码点计 2–24 个，不接受空串、两端空白、控制字符、零宽格式字符（含 U+200B、U+200C、U+FEFF）、双向控制符、`@`、`://`、不区分大小写的 `www.`。保留 Emoji 组合中的 U+200D。保留词不区分大小写，包括 `admin`、`administrator`、`moderator`、`official`、`system`、`support`、`ofm`、`root`、`staff`。疑似内部地址、凭据和受限标识也会被拦截。若远端昵称被过滤，仅将 `nickname` 置为 `null`，原样保留远端布尔值 `public`。
- 退出登录仅撤销会话。注销请求由远端删除排行榜账号及其用量，失败时不要提示已删除。401 同时清除登录。两者都不会删除 OFM 独立的本机用量统计。

## 榜单和个人名次

`GET /top?period=today&kind=users&limit=100` 和 `GET /me/rank?period=today` 分别访问远端用户榜和个人名次。周期均默认为 `today`。用户榜只支持 `kind=users`，默认 100 行，`limit` 只接受 1–100 的十进制正整数。无效或重复的上述参数返回 400。

```ts
type Period = 'today' | 'yesterday' | 'week' | 'month' | 'all'
type Top = {
  period: Period, kind: 'users', generatedAt: string | null,
  entries: Array<{
    rank: number, nickname: string | null, tokens: number,
    requests: number | null, topModel: string | null,
    topChannel: 'eac' | null, trend: number | null
  }>
}
type Rank =
  | { public: false }
  | { public: true, rank: number, tokens: number | null,
      requests: number | null, participants: number }
```

- `requests=0` 保留为 0，`null` 表示缺少有效值。模型仅显示接口提供的公开名称。模型、渠道返回 0、空值或非公开标识时显示为空，渠道只允许 `eac`。缺少趋势时 `trend=null`。无 `isMe`，不能根据名次或昵称推断本人。
- `Rank.public=false` 时结合 `status.user.public` 判断。资料未公开时展示“未公开”，已公开时展示“本周期暂无名次”。个人名次不再混入本机账本明细。
- 旧页面使用的 `/me?period=...` 现在仅返回资料。名次请迁移到 `/me/rank`，不再依赖 `personal`、`stale`、`fetchedAt`、`endpoint`、`lastError`、`localOnly`。

## 生态概览

`GET /overview` 返回以下结构。

```ts
type Share<Name extends string> = { name: Name, tokens: number | null, share: number | null }
type Overview = {
  generatedAt: string | null,
  today: {
    tokens: number, publicContributors: number | null, anonymousContributors: number | null
  },
  trend7d: Array<{ day: string, tokens: number | null }>,
  growth30d: Array<{ day: string, contributors: number | null, tokens: number | null }>,
  modelShare: Array<Share<string>>,
  channelShare: Array<Share<'eac'>>,
  split: { input: number | null, output: number | null }
}
```

`share` 采用 0–1 的比例，显示百分比时乘 100。缺失或超出该范围时为 `null`，不推算。缺失序列返回空数组。输入与输出分别使用 `split.input` 和 `split.output`。不要把空值补成本机统计或将未知值显示为零。

## 统计和验证边界

排行榜由服务端统计 EAC 用量。桥接层只发送登录所需信息、已授权的读取请求、用户明确提交的设置以及退出或注销请求，不上传本地账本、提示词、回复、账号信息或模型调用明细。界面可说明公开榜展示昵称、Token 用量、请求数、常用公开模型、渠道和名次趋势，具体以服务实际返回的非空字段为准。

2026-12-28 的只读探测确认线上服务为 v2/schema 4，未登录访问资料、名次、榜单、概览均返回 401。仓库内旧服务文档为 schema 3。本文规定宿主给前端的数据结构，已通过离线响应和两端路由验证。真实 GitHub 登录、线上统计字段的填充情况、同步时延和注销后的数据删除仍需联调确认，请勿据此声称线上仅存 Token 或已核实所有存储细节。
