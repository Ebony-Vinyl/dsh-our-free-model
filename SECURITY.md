# 安全政策

## 报告安全问题

请勿在公开 Issue、PR、讨论区、群聊或任何公开渠道贴出可复现漏洞细节、凭据、token、Cookie、API Key 或用户数据。

请优先使用 GitHub 的 **Private vulnerability reporting（私密漏洞报告）**（如该入口可用）：

1. 打开仓库的 Security 页面：<https://github.com/Ebony-Vinyl/dsh-our-free-model/security>
2. 选择 **Advisories → Report a vulnerability**，在私密报告中提交完整信息。

该入口需要维护者在仓库设置中开启（**Settings → Advanced Security → Private vulnerability reporting**，具体入口以仓库当前页面提示为准）。如果 Security 页面没有 **Report a vulnerability** 入口，请不要为此开公开 Issue，请按 [CONTRIBUTING.md 的安全问题指引](CONTRIBUTING.md#安全问题) 通过维护者可见的渠道（例如先在 QQ 群中）联系维护者，仅询问私密报告的提交方式；不要在群聊或任何公开处发送漏洞细节、凭据、token 或用户数据。请勿将漏洞细节发送到未经仓库正式文档列出的个人邮箱或其他非正式渠道。

## 支持范围

当前支持范围为最新主线（main）与最新已发布版本，覆盖以下入口：

- DSH 插件
- 独立本地服务（独立端）
- 桌面端

更早版本不在支持范围内，请先在最新主线或最新已发布版本上确认问题是否仍可复现。

## 报告建议包含

- 影响范围与可能的安全后果
- 受影响版本、产品入口及运行环境
- 最小复现步骤
- 脱敏后的日志或 PoC（移除凭据、token、Cookie、用户数据）
- 建议的修复方式（如方便提供）

## 响应预期

维护者收到报告后会尽快确认，并按严重程度评估。修复与发布时间取决于影响范围、复现情况和验证结果，本政策不承诺固定的响应或修复时限（SLA）。

## 通常不属于安全漏洞的问题

以下情况通常只是普通使用问题，不属于本项目安全漏洞，请按普通 Issue 反馈（同样请先脱敏）：

- 上游模型限流、TRAE 4011 等上游服务错误或身份校验提示
- 配额、额度耗尽、计费或账号状态问题
- 第三方服务端返回的 404 或其他可用性问题
- 安装配置问题与功能建议

如果上述问题涉及未授权访问、数据暴露、凭据泄露等安全影响，仍请按上述私密报告流程提交。

## English summary

If GitHub **Private vulnerability reporting** is available, please use it: open the repository [Security page](https://github.com/Ebony-Vinyl/dsh-our-free-model/security) and choose **Advisories → Report a vulnerability**. Do not post reproducible vulnerability details, credentials, tokens, cookies, or user data in public issues, pull requests, discussions, group chats, or any other public channel.

This feature must be enabled by maintainers in the repository settings (**Settings → Advanced Security → Private vulnerability reporting**; follow the current repository page if the path differs). If the **Report a vulnerability** entry is not available, do not open a public issue for it. Follow the security guidance in [CONTRIBUTING.md](CONTRIBUTING.md#安全问题) to contact maintainers through a channel visible to them (for example, first reach maintainers in the QQ group listed there) and ask only how to submit a private report. Do not send vulnerability details, credentials, tokens, or user data in group chats or any public place. Do not send vulnerability details to personal email addresses or other unofficial channels that are not listed in the repository's official documentation.

Supported: the latest main branch and the latest released versions of the DSH plugin, standalone local service, and desktop app; older versions are out of scope. Please include the impact, affected version and surface, minimal reproduction steps, redacted logs or PoC, and suggested remediation if available. Maintainers will acknowledge and triage reports as soon as possible according to severity; no fixed SLA is promised.

The following are usually ordinary usage issues rather than security vulnerabilities in this project; report them as regular issues (with sensitive data redacted): upstream model rate limits, TRAE 4011 or other upstream service errors or identity-verification prompts; quota, billing or account-status issues; third-party 404 responses or other availability problems; and installation, configuration, or feature requests. If any of these involves security impact such as unauthorized access, data exposure, or credential leakage, report it through the private reporting process above.
