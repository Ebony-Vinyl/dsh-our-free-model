# 文档索引

本目录的文档分三类：给使用者的说明、给贡献者的流程、给维护者的记录。README 只保留最短路径，细节都在这里。

## 使用者

| 文档 | 内容 |
| :--- | :--- |
| [功能详解](features.md) | 每条车道的完整说明、实测数字与边界 |
| [安装说明](install.md) | 四种安装方式、四类常见报错、macOS 社区包放行 |
| [豆包渠道](doubao-channel.md) | 登录、协议、限流与验收边界 |
| [网络与隐私边界](privacy-and-network.md) | 出网类别、触发条件、本机凭据发现路径 |
| [独立服务快速上手](standalone-quickstart-zh.md) | 不装 dsh 的独立服务：启动、参数、验证 |
| [独立服务说明](../packages/standalone/README.md) | 独立服务的数据目录、鉴权与局域网推理 |

## 贡献者

| 文档 | 内容 |
| :--- | :--- |
| [贡献指南](../CONTRIBUTING.md) | 开发环境、提交规范、PR 流程、CI 检查 |
| [贡献者检查与发布签名](contributor-ci-signing.md) | 哪些检查归贡献者、哪些归维护者，为什么不发私钥给贡献者 |
| [PR 必需检查](ci-required-checks.md) | 规则集要求的两项检查名称与「一直等待上报」的原因 |
| [测试说明](testing/2026-10-20-four-fixes-native-validation.md) | 一次真实宿主验证的记录，可作为验证方式的样例 |

## 维护者

| 文档 | 内容 |
| :--- | :--- |
| [发布与公告](RELEASING.md) | 推送公告、发布新版本、npm 渠道、CDN 缓存 |
| [致谢与来源记录](acknowledgements.md) | 上游致谢、历史实现来源与兼容参考、更细的来源记录入口 |
| [第三方来源对照](../LICENSES/PROVENANCE.md) | 每个当前文件或范围的来源、条款记录与边界 |
| [第三方许可证与源码入口](../LICENSES/README.md) | 各组件许可证落点与全文位置 |
| [历史验收记录](verification-history.md) | 按轮次归档的验收结果（自 v2.9.1 移出 README），英文版见 [verification-history-en](verification-history-en.md) |

## 实现细节

| 文档 | 内容 |
| :--- | :--- |
| [实现结构与内核细节](architecture.md) | 模块划分、架构决定、思考强度实测依据、恢复机制 |
| [免费车道请求适配](opencode-assets.md) | 请求资产的生成来源与版本 |
| [供应商兼容限制](provider-compatibility.md) | 聚合渠道中保留历史 ID 的条目与原因 |
| [签名网关部署](../worker/README.md) | Cloudflare Worker 网关的部署与密钥轮换 |
