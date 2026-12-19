# 渠道可用性与官方接入

本页以公开版 `v3.1.2` 为基线，单独标注只合入主线的变化。渠道出现在目录、账号已配置、厂商授权以及实际推理成功，是四件不同的事。以下是公开文档和仓库状态，不是线上探活结果。使用正式 API 可能计费，套餐、地区、应用范围和模型权限以各平台为准。

| OFM 入口 | 正式路径与当前边界 |
| --- | --- |
| LobsterAI | [有道配置指南](https://lobsterai.youdao.com/docs/lobsterai_model_config_guide) 的套餐模型在官方客户端内使用；要在 OFM 通用调用，使用同模型厂商单独授权的 API Key，或本地模型。两边权益不互通。 |
| Qoder、Qoder CN | [国际版模型配置](https://docs.qoder.com/qoder/custom-models)、[国内版模型配置](https://docs.qoder.cn/qoder/custom-models) 描述的是把自有 API 接入 Qoder，不是把 Qoder 套餐变成外部模型 API。Qoder 有[官方 Agent SDK](https://docs.qoder.com/cli/sdk/overview)，但它是任务接口，不能当作通用对话网关。国内版[免费体验规则](https://docs.qoder.cn/zh/events/100credits) 已变更；不要把签到状态当成额度验证。 |
| TRAE | [官方自定义模型](https://docs.trae.cn/ide_custom-models) 是客户端接收自有 API；[ACP](https://docs.trae.cn/cli_agent-client-protocol) 是独立 Agent 会话接口。OFM 通用推理可选择单独授权的 [Ark API](https://docs.volcengine.com/docs/ark/integrate-third-party-tools?lang=zh)，不是 TRAE 订阅。 |
| Cline / ClinePass | [ClinePass API 文档](https://github.com/cline/cline/blob/main/docs/getting-started/clinepass.mdx#using-clinepass-outside-of-cline) 允许已有权限的用户用官方 Key。根据[停止服务公告](https://cline.bot/announcement)，该入口不宜新开，现有用户也应在 2027 年 1 月 15 日前安排迁移。 |
| Loomy | [客户端积分](https://loomy.xunfei.cn/docs/user-guide/credits) 不等于星火 API 额度。[讯飞星火 HTTP API](https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html) 是另外申请授权的路径。此候选增加独立的「讯飞星火 (官方 API)」预设，仅支持使用星火 Ultra 自有 APIPassword 的文本对话；不借用 Loomy 的账号、积分或授权。 |
| Raccoon | [官方方案](https://www.xiaohuanxiong.com/pricing) 将开放 API 列于企业方案，个人积分不等价；若只需要模型推理，可独立申请[商汤 MaaS](https://partner.sensetime.com/cloud-maas/)，以合同、地区和接口权限为准。 |
| MiniMax Code | `v3.1.2` 已有国内、国际的独立官方 API Key 预设；主线 [#1040](https://github.com/Ebony-Vinyl/dsh-our-free-model/pull/1040) 另加国际账号渠道。区分站点、Key 类型和 [国际服务计费条款](https://platform.minimax.io/protocol/paid-agreement)，不要跨区或跨套餐自动替换凭据。 |
| ZCode | [Start Plan](https://zcode.z.ai/cn/docs/configuration#体验套餐) 属于官方客户端体验。OFM 里的智谱 GLM 和 Z.ai 通用 API Key 是独立接入，不沿用客户端权益；Coding Plan 只在官方允许的场景使用。 |
| Gemini | OFM 已有 Google 官方 Key 的[兼容 API](https://aistudio.google.com/docs/openai)，与账号渠道和本地 Gemini 兼容接口是三件事。此候选使用官方只读目录做刷新与 Key 校验，自动发现只纳入注册表已有的聊天模型，不靠推理探测。以[按项目和模型的限制](https://aistudio.google.com/docs/rate-limits)为准。主线 [#1048](https://github.com/Ebony-Vinyl/dsh-our-free-model/pull/1048) 修的是本地兼容工具消息，不是账户上游故障。 |
| EAC | [v3.1.2](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/tag/v3.1.2) 仅恢复授权网关开放的模型目录和对话。旧直连、远程语音、转写、表格预测及嵌入仍停用；不是全部恢复。此候选修复独立端成功登录或退出后仍沿用上一会话的本地授权判定；网关仍重新验证，不改变账户权限。 |
| OpenCode | 匿名车道和默认停用的账号渠道分开看。[#1308](https://github.com/Ebony-Vinyl/dsh-our-free-model/issues/1308) 同时涉及上游 429 和本地冷却，清除本地状态不会恢复上游权益。目录刷新失败不应清除上次目录，也不证明模型可推理。此候选把有权限的 Console 按量和 Go Key 预设更新到[公开的官方 API](https://opencode.ai/docs/console/harnesses#base-urls)；官方文档确认免费档对话只在 OpenCode 客户端内可用，不能把 Key 预设当作匿名车道修复。 |
| Kilo | [#1314](https://github.com/Ebony-Vinyl/dsh-our-free-model/issues/1314) 是一条匿名入口提示注册的报告，影响范围尚未知。正式版已有使用[官方 Kilo Gateway Key](https://kilo.ai/docs/gateway/authentication) 的聚合入口；它不等同匿名车道，按[账户计费政策](https://kilo.ai/docs/gateway/usage-and-billing)使用。 |

可以复用 Magpie 的通用设计来减少误报和重放：[目录证据](https://github.com/yetone/magpie/issues/10239)、[有限重试](https://github.com/yetone/magpie/issues/1421)、[断流回归](https://github.com/yetone/magpie/blob/3bf298e70a5949c146d18a8f595ed89f5601b68f/internal/gateway/stream_cut_test.go)。这些不是渠道权益，也不证明所有功能都已迁移。

## 对照 Magpie 做法的 OFM 自有实现

这些公共规则在 OFM 自己的路径上生效，不要求安装或启动 Magpie。只在相同请求契约确实存在时复用行为，不把一种厂商接口硬套到另一种。

| 共有环节 | OFM 负责处 | 可验证的边界 |
| --- | --- | --- |
| 匿名目录刷新 | `src/core/runtime.js` 和发布 bundle | 空、失败或仅付费的结果不覆盖免费目录；成功的非空免费名单仍可移除旧条目。 |
| 发出内容后的断流 | `src/adapter.js` 的订阅路径 | 已发文字或工具调用后，不向宿主返回可重放错误。未输出的请求规则不变。 |
| 本机渠道中继等待 | `src/chan-relay.js` | 请求上传完成后才开始等待响应头；超时只返回一次 504。不重试，也不把已开始的慢流截断。 |
| Anthropic 用量语义 | API3 通用传输 `src/plugin-platform/transport/wires.mjs` | 后续累计缓存读/写覆盖旧值但不相加；实报零是零，未报字段保留已知值。旧解码器另行验证。 |
| 状态筛选与徽标 | 独立端 `models-data.mjs` / `models.tsx` | 目录可见、实测状态和 EAC 网关不可达按同一口径呈现；不新增探测，不改变是否允许路由。 |

仍需分别验证的，是每个有授权的真实部署能否完成目录读取、一次正常对话与一次正常流式收尾。这里的回环测试不等于实机通过，也不会改变厂商对套餐、登录和地区的规则。
