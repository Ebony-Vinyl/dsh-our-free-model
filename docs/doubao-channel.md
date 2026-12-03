# 豆包（Doubao）账号渠道

豆包是渠道包里的第十一个账号渠道，接的是豆包桌面客户端的**本人会员账号**：登录一次浏览器，插件拿走会话 Cookie，之后聊天走客户端同一条 `/chat/completion`。它不是 API Key 渠道，也不会把豆包账号转成公开接口。

## 为什么用 Cookie，而不是 OAuth

豆包没有面向第三方客户端的 OAuth 授权，也没有 `refresh_token`：网页登录成功后只发 `sessionid` 这一组会话 Cookie，过期只能重新扫码。因此：

- `doubao-auth.ts` 打开一个**独立的 Chromium profile**（`<Channel Pack 实例 home>/doubao-browser/<凭据 ref 短哈希>`），让用户在真实登录页扫码，再通过 DevTools 协议 `Storage.getCookies` 读 Cookie；不接管用户日常浏览器，也不读它的密码库。桌面插件用 profile home，独立服务用各自的 `dataDir`，同一实例里每个账号再单独分目录 —— 不会出现 A 实例/账号的 Cookie 被 B 读走。
- 拿到 `sessionid` / `sessionid_ss` / `sid_tt` / `uid_tt` 四个核心 Cookie 后，先用账号信息接口确认会话有效，再写凭据文件；缺一个就明确报“登录未完成”，不会把半套或过期 Cookie 当已登录。
- 登录弹窗的“取消”和 5 分钟超时都会调用 `login.cancel`，后端中止轮询并杀掉插件拉起的 Chromium；不会把窗口留到服务端超时。取消与凭据落盘共用同一把按 ref 的锁，返回显式 `cancelled` / `committed` / `none`：只有 `cancelled` / `none` 允许删占位账号，扫码已经完成时不会把刚拿到的账号删掉，也不会留下孤儿凭据。
- `refresh` 没有可换的东西：`DoubaoRefreshTokenExpiredError` 的 `name` 故意是 `RefreshTokenExpiredError`，让账号池按“需重新登录”处理，而不是误判成网络错误反复重试。

`DSH_DOUBAO_COOKIE` 可以绕开浏览器，直接给整段 Cookie（适合已经知道自己在做什么的高级用户或 CI 夹具）；`DSH_DOUBAO_CHROME` 指定浏览器可执行文件；同一账号第二次登录可复用自己那份 profile。

## 登录隔离与取消验收

- **新账号**：`account.create` 生成新的 ref，profile 子目录在第一次登录时不存在，因此一定会打开二维码页，不会捡到其它账号的 Cookie。
- **多账号**：同一实例的每个 ref 一个 profile 子目录；两个账号的 Cookie 不会互相覆盖。
- **跨实例**：桌面插件落在 profile home，独立服务落在各自 `dataDir`；两个 standalone 实例互不可见。
- **取消**：关闭登录弹窗或等待 5 分钟超时后调 `login.cancel`，后端中止 `Storage.getCookies` 轮询并结束 Chromium；只有确认未提交凭据（`cancelled` / `none`）才删除占位账号，已扫码落盘时保留。
- **失效 Cookie**：profile 里已有四个核心 Cookie 但账号信息接口返回 401/403/`710012001` 时，清掉该 profile 并重新打开二维码，而不是把过期会话写成“登录成功”。

## 出网、限流与超时

- **统一出口**：`DoubaoAuth`（登录态校验）、`DoubaoAdapter`（目录与推理）和账号“测试/重测”探测都注入同一个 `network.fetch`，不会在代理环境下回落裸 `fetch`。
- **429**：按“账号 + 模型”写入冷却，使用服务端 `Retry-After`，缺省冷却 15 分钟；在尚未吐出任何 chunk 时自动换下一个账号，最多试 3 个。全部账号都在限流时，在发请求前给出“均受限、最近何时解禁”的可读错误。
- **710022004**：风控/设备校验是**终态**，不会换号、不会重发同一请求，也不会写成限流；需要用户在豆包网页完成人机验证并等待限制缓解。
- **首 token**：`firstTokenTimeoutMs` 只约束“收到第一帧之前”的等待；第一帧到达后改用 `streamIdleTimeoutMs`。回归可用 `DSH_DOUBAO_FIRST_TOKEN_TIMEOUT_MS` 覆盖首 token 预算。

## 对话协议

请求发往 `POST https://www.doubao.com/chat/completion`，查询串带客户端身份（`aid`、`device_id`、`web_id`、`pc_version` 等）和一个每轮随机的 `web_tab_id`。三个头缺一不可，缺了会被风控挡回 `710022004`：

- `User-Agent` 必须以 `SamanthaDoubao/2.31.4` 结尾；
- `Referer` 必须是 `chrome://doubao-chat/`；
- `sec-ch-ua` 必须是客户端自己的 brand 串。

请求体只有一段提示词：`messages[0].content_block[0].content.text_block.text` 放系统提示、历史消息与工具契约拼成的全文。`option` 里 `model_config.model_item_key`、`conversation_init_ext.model_item_key` 与 `aggregate_params` 的模型键必须同值；`option.need_deep_think` 和 `ext.use_deep_think` 也要同值（普通 `0`、深度思考 `3`），三处档位不一致时服务端行为会飘。每条消息都新建会话（`client_meta.conversation_id` 为空），不做多轮会话续接。

响应是 `id:` / `event:` / `data:` 三行一帧的 SSE。正文块 `block_type` 为 `10000`，思考块为 `10040`；思考块要先按 `block_id` 登记，后续 `CHUNK_DELTA` 才能归到 reasoning 而不是正文。`STREAM_ERROR` 与帧内 `error_code` 都走 `classifyDoubaoFailure`：风控、会话失效、传输失败、截断各有各的出口。

没有实现 `a_bogus` 签名：实测 Cookie 会话下服务端接受无签名请求；如果某天开始强制签名，应当报错并停手，而不是在插件里补签名绕过。

## 模型目录与档位

目录来自 `POST /alice/slot/action_bar_v3/brief_list`（`entry_keys: ['coco_deep_thinking']`），读 `active_switch_conf.menu_conf_v2.model_list.item_list[]`。`model_item_key` 就是请求体的模型键，`reasoning_effort_config.option_list` 变成档位列表，`tag_list` 变成角标。

刻意过滤两类：

- **「工作任务」模型**（`name` 前缀或 `default_mode === '3'`）：它们依赖桌面客户端的任务运行时，普通对话端点答不了；
- 非 ASCII / 含空白的 `model_item_key`：不是合法模型键，列出来只会 400。

远端目录拉不到时退回 `doubao-product.ts` 的两个兜底键（`0` 普通、`3` 深度思考），保证离线也能选模型。`disabledModelsFor` 黑名单照常生效；`resolveModel` 把档位映射成 `ReasoningEffortId`，上下文按 128k、默认最大输出 8192。

## 额度

`POST /alice/commerce/sale/subscription/quota/summary/` 返回两个 section：`window_limit_section`（月度会员额度）与 `incentive_quota_section`（活动赠送）。每个 `window_limits[]` 有 `window_type`（3 活动、4 月度）、`used_percent`、`total_amount` / `used_amount`、起止时间。

额度卡片按百分比展示（`unit: '%'`）；只有在服务端给了金额时才显示“剩余 / 总量”，不会用百分比反推一个假总额。豆包没有每日签到，`credits.claimAll` 会直接回“该渠道没有每日签到”，而不是假装成功。

## 项目绑定

豆包的会话与项目在**创建时**绑定：新建会话的 `/chat/completion` 请求在 `option.conversation_init_option.project_id` 带上项目 id，并重复在 `ext.general_task_param.task_input_json.project_context`。项目会话按官方工作形状发送（`agent_mode 1` / `mode_id "3"`）。会话建好后再调用 `/im/project/move_conversation` 补挂会被服务端以 `712017004`（违反约束条件）拒绝，因此本渠道不再做事后归档，而是在发请求前解析目标项目并写入创建体。

目标是可选的，不配置就完全不碰项目：

| 环境变量 | 行为 |
| --- | --- |
| `DSH_DOUBAO_PROJECT_ID` | 直接把该 id 写入创建请求（纯数字，10–20 位），不查列表 |
| `DSH_DOUBAO_PROJECT_NAME` | 只作为 `project_context` 的展示名，不参与查找；单独配置不生效 |
| 都不填 | 新会话留在「最近」，不产生任何项目请求 |

插件配置里的 `doubaoProjectId` / `doubaoProjectName` 与上面两个变量同义，且优先于环境变量；桌面端建议写在 profile 的 `cordis.patch.yml` 条目里，便于持久化。

`projectId` 必须来自用户在豆包侧栏已建好的项目；插件不会替用户建项目，也不会在聊天链路里调用项目接口。解析是同步的，不增加首字延迟。id 不合法时这一轮按普通聊天发送，不会阻断对话。

## 刻意不做的能力

- **图片输入**：请求体要额外的图片上传与引用流程，当前不发图片；适配器遇到图片直接拒绝并说明原因，避免用户以为图已经传上去。
- **图片生成 / 技能**：属于客户端技能链路，和对话端点不是一条路。
- **「工作任务」模型族**：见上。项目会话只借用工作形状的请求字段，不代表本渠道支持在本地执行任务。
- **风控绕过**：`710022004` 只报错、不换账号、不改指纹、不重试穿墙；`710012001` 按会话失效要求重新登录；`710010702` 按任务运行时未连接处理。

## 工具调用

豆包没有原生 function calling，工具调用用提示词契约模拟：模型输出 ```doubao-tool 围栏，`DoubaoTextFilter` 边流边摘围栏、正文照常实时吐，收尾解析成 `tool-call` 块。围栏未闭合时整段按正文原样吐回，不吞内容。`DSH_DOUBAO_TOOL_EMULATION=0` 可以关闭工具契约，只当纯聊天模型用。

## 排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 登录页打开但一直不落盘 | 没扫完码，或浏览器被关掉 | 重新点登录；5 分钟超时会自行中止 |
| 聊天立刻 `710022004` | 风控：请求头不完整、请求过频，或账号被临时限制 | 终态，不要重试；先在豆包网页完成人机验证并等待缓解 |
| 聊天 `429` | 该账号该模型短时限流 | 插件会自动换号；全部账号受限时按提示等待 |
| `710012001` | 会话失效 | 重新登录 |
| `710010702` | 任务运行时未连接 | 这类请求本渠道不支持，换模型 |
| 额度显示“未获取” | Cookie 失效或该账号没有会员额度接口 | 先确认账号能正常聊天，再重试额度 |

测试：`node scripts/doubao-protocol-test.mjs`（协议层与 profile 隔离，纯本地）、`node scripts/doubao-project-test.mjs`（项目目标解析与创建请求里的项目字段）、`node scripts/doubao-channel-test.mjs`（429 换号、风控终态、首 token、取消提交竞态）、`node scripts/channel-pack-test.mjs`（渠道包与页面卡片）、`node scripts/channel-network-test.mjs`（登录校验/目录/推理统一出口）、`node scripts/channel-credits-rpc-test.mjs`（额度 RPC）；真实浏览器取消验收用 `node scripts/doubao-login-acceptance.mjs cancel`（需要 Chrome/Chromium 与桌面；无桌面可用 `xvfb-run -a`），真实扫码登录并用真实对话 + 工具调用验收用 `node scripts/doubao-login-acceptance.mjs login`。
