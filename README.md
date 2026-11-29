<div align="center">
  <img src="icon.svg" alt="Our Free Model — DeepSeek Harness 免费模型插件" width="120">

# dsh-our-free-model

**简体中文** | [English](README_EN.md)

  <img alt="许可证" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square">
  <img alt="零依赖" src="https://img.shields.io/badge/dependencies-zero-4b6fff?style=flat-square">
  <img alt="无构建步骤" src="https://img.shields.io/badge/build%20step-none-7da1de?style=flat-square">
  <img alt="适配内核" src="https://img.shields.io/badge/dsh-0.1.5--0.2.2--rc.5-2f6f4f?style=flat-square">
  <img alt="状态" src="https://img.shields.io/badge/status-beta-f0a441?style=flat-square">
  <br>
  <a href="https://trendshift.io/repositories/261203"><img alt="GITHUB TRENDING 第 1 名，日榜仓库" src="docs/images/trendshift-daily-laurel-gold.svg" width="250" height="55"></a>
  <a href="https://trendshift.io/weekly?language=JavaScript"><img alt="Trendshift JavaScript 周榜第 1 名（2026-10-05 至 2026-10-11，更新中）" src="docs/images/trendshift-weekly-2026-10-11-first-gold.svg" width="250" height="55"></a>
  <br>
  <sub>Trendshift JavaScript 周榜第 1 · 2026-10-05 至 2026-10-11 · 更新中，截至 2026-10-11</sub>

</div>

<div align="center">

> 在 dsh 里装上插件即可使用免费车道，无需登录、注册或填写 API Key。
>
> *Install the plugin in dsh to use the free lane without signing in, creating an
> account, or entering an API key.*
>
> 模型清单跟随上游刷新，可用性由**你自己这台机器的网络出口**实测得出，
> 思考强度下发的是真实预算而不是提示词，另附一个 OpenAI 兼容的本地转发端口。
>
> 纯插件挂载：不改内核、无构建步骤、零依赖。

</div>

---

## 目录

| 开始使用 | 功能 | 开发与社区 |
| :--- | :--- | :--- |
| [下载](#下载)<br />[这是什么](#这是什么)<br />[核心能力](#核心能力)<br />[快速开始](#快速开始)<br />[模型从哪里来](#模型从哪里来) | [界面](#界面)<br />[功能详解](docs/features.md)<br />[已知边界](#已知边界)<br />[网络与隐私](#网络与隐私) | [开发与贡献](#开发与贡献)<br />[贡献者](#贡献者)<br />[文档索引](docs/README.md)<br />[许可证](#许可证)<br />[致谢](#致谢)<br />[Star 趋势](#star-趋势) |

## 下载

<div align="center">

### ⬇️ [**Windows 桌面版 + 插件安装包**](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest)

**插件版与桌面版的最新发行版，含校验和文件**

<a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest"><img alt="最新发行版" src="https://img.shields.io/github/v/release/Ebony-Vinyl/dsh-our-free-model?sort=semver&label=release&color=2f6f4f&style=for-the-badge"></a> <a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest"><img alt="Windows 桌面版" src="https://img.shields.io/github/v/release/Ebony-Vinyl/dsh-our-free-model?sort=semver&label=windows&color=4b6fff&style=for-the-badge"></a> <a href="https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model"><img alt="npm" src="https://img.shields.io/npm/v/@ebony-vinyl/dsh-our-free-model?label=npm&color=cb3837&style=for-the-badge"></a>

| 产物 | 说明 | 下载 |
| :--- | :--- | :--- |
| **Windows 桌面版** | `Our.Free.Model_<版本>_x64-setup.exe`，自带运行时，装完即用 | [下载](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) |
| **插件安装包** | `dsh-our-free-model-<版本>.tgz`，装进已有的 dsh | [下载](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) |
| **macOS 社区构建** | `Our.Free.Model_<版本>_aarch64.dmg`，Apple Silicon，未签名 | [查看](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases?q=-macos-unofficial) |

</div>

> 版本号由 shields.io 实时读取最新 Release，**发版后本节无需修改**。macOS 包单独发在 `-macos-unofficial` Release 里，首次启动需放行 Gatekeeper，见[安装说明](docs/install.md#桌面安装包macos社区构建)。

## 这是什么

dsh-our-free-model 是 DeepSeek Harness（dsh）的一个模型 provider 插件。装上之后，输入框的模型选择器里会多出几组模型，其中免费车道不需要账号、Key 或后台配额。

插件以纯挂载方式运行：不改内核，没有构建步骤，零运行时依赖。模型清单在每次刷新时向上游重新拉取，可用性由本机网络出口实测，插件内不保存静态快照。

除免费车道之外，同一个选择器里还能出现你自己账号的模型、你自己 Key 的模型，以及把它们串起来的降级链。全部十三个设置页、本地网关、用量看板都在插件内，不需要另装服务。

## 核心能力

| 你想做的事 | OFM 怎么做 |
| :--- | :--- |
| 不填 Key 直接对话 | 免费车道直连 OpenCode 免密网关，Kilo 免费池走 Kilo 公共网关，两处都不需要账号 |
| 用已有账号的额度 | 十个账号渠道开箱即用：LobsterAI、Qoder、Qoder 中国版、TRAE、Cline、Loomy、Raccoon、MiniMax Code、ZCode、Gemini |
| 用自己买的 Key | 聚合渠道内置 77 家提供商，写入 Key 后以 `provider/model` 进入同一份清单 |
| 控制思考花多少 | 有档位菜单的模型按原值下发 `reasoning_effort`，其余模型走预算阶梯，下发真实 token 上限 |
| 让本机其它工具复用 | 本地网关提供 Chat Completions、Responses 与 Anthropic Messages 三种线协议 |
| 省工具输出的 token | 请求发出前就地重写 `tool_result`，40 KB 的 `git diff` 可去掉约九成字节 |
| 一条链里自动降级 | 多个模型串成 `combo:<name>`，正文之前的失败静默换到下一环 |
| 看自己用了多少 | 本机看板：Token 热力图、总量曲线、输出速度与首字延迟 |
| 装社区插件 | 插件中心统一管理渠道、增强与页面插件，签名索引加 Worker 沙箱 |
| 升级不重装 | 设置页一键升级，下载、校验、备份、替换、热重载全在应用内完成，失败自动回滚 |

## 快速开始

### 装进 dsh（推荐）

在 dsh 的插件管理器里添加本仓库，或者用命令行：

```
dsh plugin --profile web add /绝对路径/dsh-our-free-model
```

装完重启应用一次，`--profile` 填你实际使用的 profile 名称。桌面端（Electron）的 profile 只允许桌面应用自己管理，这种情况请在桌面端的插件管理器里安装。

### 从 npm 装

本仓库发布的是带 scope 的 `@ebony-vinyl/dsh-our-free-model`：

```
dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model
```

不写版本号就装 npm 上的最新版。

npm 上那个裸名的 `dsh-our-free-model` 由第三方打包，与本仓库不一致：`index.js` 与 `client.js` 被改动，还多出本仓库从未有过的 `src/channel-visibility.js`。装它拿不到签名清单校验与应用内升级。

### 桌面安装包

Windows 版随 Release 发布。macOS 版是社区构建，未做 Apple 签名与公证，首次启动会被 Gatekeeper 拦下。放行方法见[安装说明](docs/install.md#桌面安装包macos社区构建)。

### 手工安装（本地 tarball）

宿主限制 `link:` 依赖或 junction 时，用可信源码打出的 tarball 装进 profile：把包放进 `<DSH_HOME>/profiles/<profile>/vendor/`，在 profile 的 `package.json` dependencies 里指向它，再把 `dsh-our-free-model` 追加到 `dsh.profile.bundles`。

```json
"dsh-our-free-model": "file:./vendor/dsh-our-free-model-2.9.2.tgz"
```

文件名版本跟随仓库 `package.json`，不要换成同名 npm 注册表版本。完整步骤与注意事项见[安装说明](docs/install.md#手工安装本地-tarball)。

### 独立本地服务

不装 dsh 也能跑，在完整仓库根目录执行：

```
npm run start:standalone
```

默认数据目录 `~/.our-free-model`，端口 18900，拥有自己的 API Key，不读取插件数据。启动后打开终端打印的一次性管理链接即可使用，详见[独立服务说明](packages/standalone/README.md)。

### 安装遇到问题

`PROFILE_UPGRADE_REQUIRED`、`ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`、`git ls-remote` 失败、profile 被 Electron 独占，这四种报错的原因与处理方式见[安装说明](docs/install.md)。

## 模型从哪里来

| 车道 | 上游 | 需要什么 |
| :--- | :--- | :--- |
| 免费车道 | OpenCode 免密网关 | 无 |
| Kilo 免费池 | Kilo AI 公共网关 | 无 |
| EAC | 项目维护者部署的网关 | GitHub 登录并给本仓库点 Star |
| 十个账号渠道 | 各渠道自己的官方端点 | 对应平台的账号 |
| 聚合渠道 | 77 家提供商的官方端点 | 你自己的 Key |
| 路由链 | 以上任意车道的组合 | 无额外要求 |

免费额度由上游单方面提供，可能限流、收费或下线。Kilo 免费池在其模型卡中声明 prompt 可能被上游记录并用于改进服务，请勿发送敏感内容。完整目的地清单、触发条件与本机凭据发现路径见[网络与隐私边界](docs/privacy-and-network.md)。

## 界面

设置 → Our Free Model，十三个页面：

| 页面 | 用途 |
| :--- | :--- |
| 免费模型 | 免费车道清单，鱼缸水位是可用模型占比 |
| 路由 | 降级链编辑器 |
| 省 Token | 压缩开关、两族提示词档位、五个本地应答、节省统计 |
| EAC 模型 | EAC 授权与模型，水位是资源池负载 |
| EAC router | 十张渠道卡：登录、账号、模型开关、一键领取积分 |
| 聚合渠道 | 提供商注册表、Key、测试、发现模型、Base URL 覆盖 |
| 模型工作台（magpie） | 订阅账号与本地模型工作台 |
| OFM 渠道扩展 | 渠道插件管理 |
| 网关设置 | 网关开关与密钥、局域网转发中继、接入客户端配方 |
| 推荐项目 | EAC-Desktop、EAC-Pack、EAC-design-world 三张卡片 |
| 数据看板 | 今日与累计 Token、平均速度、缓存命中率、成功率 |
| 运行日志 | 逐请求明细：结果、耗时、首字、速度、Token 细分 |
| 插件升级 | 版本检查、一键升级与热重载 |

页面切换与卡片入场是 150–250 ms 短动效，`prefers-reduced-motion` 下整体关闭。每页都有直达仓库的 Star 按钮。顶部「视觉特效」开关默认关闭，鱼缸与业务功能不受影响。

模型选择器、设置页各分区的逐项说明见[你会看到什么](docs/features.md#你会看到什么)。

## 功能详解

每一项的完整说明、实测数字与已知限制都在[功能详解](docs/features.md)：

- [免费车道](docs/features.md#免费车道)
- [账号渠道与 EAC](docs/features.md#账号渠道与-eac)
- [聚合渠道](docs/features.md#聚合渠道)
- [省 Token](docs/features.md#省-token)
- [路由](docs/features.md#路由)
- [本地网关](docs/features.md#本地网关)
- [插件中心](docs/features.md#插件中心)
- [公告与升级](docs/features.md#公告与升级)
- [看板与界面](docs/features.md#看板与界面)

## 已知边界

每条边界的实测依据与完整说明见[功能详解](docs/features.md#已知边界)。

- **「不限量」不等于没有速率限制。** 免费车道不存在额度体系，但按 session 统计速率，短时间内打满会返回 429。插件把该模型标记为已达限额，下一轮探测自动恢复。
- **思考与正文共享输出预算。** 部分模型思考阶段静默可达 60–70 秒且不发送任何思考帧，此类回合会以 stop 收尾而正文为空。把单次输出上限提到 16K 以上，或改用模型卡标注 `reasoning: false` 的模型。
- **速度栏可能显示 —。** 答案集中在一两个大帧里落地、或思考过程不流式的模型没有可测量的时间窗，看板宁可留空也不把思考耗时算进输出速度。
- **上游会话按对话隔离。** 不带会话 id 的回合会并入一枚保留的 global 会话，与其它无 id 回合共享上游状态。并行跑多个敏感对话时请使用带会话 id 的调用形态。
- **自动恢复有边界。** 仅恢复纯思考 EOF 与纯思考空停，最多追加一次请求，已输出正文、工具调用、用户取消与明确错误都不触发。
- **源码是明文 JavaScript。** 本地插件必须如此，能读该目录的人即可读懂网关逻辑。混淆解决不了这个问题。
- **升级的信任根是插件内 pin 的 Ed25519 公钥。** 清单必须带发布私钥签名才能安装，镜像被投毒只会导致升级失败。持有发布私钥者可推送任意代码，这与「能推仓库」在信任模型上等同。
- **鉴权级别取决于 composition。** 挂载了 connection 服务的宿主下与内核 `/api` 同级；极简 composition 退回结构化围栏，本机其它进程仍可访问。

## 网络与隐私

插件自己的用量、设置与转发密钥保存在 `DSH_HOME/our-free-model/`。启用功能所需的请求参数与认证信息会发送至对应服务。

本地转发只绑回环地址，默认 `127.0.0.1:18899`，无 Key 请求一律拒绝。改绑可路由地址会被直接拒绝。跨机器使用需要显式开启局域网中继，它绑定可路由地址，每个请求都要带独立的局域网 Key，且只放行五条模型接口路径。

公告与升级清单、插件市场索引、出口 IP 探测、账号渠道登录与推理、聚合提供商请求，各有自己的触发条件。完整边界见[网络与隐私边界](docs/privacy-and-network.md)。

## 免责声明

- **本插件是一个客户端，不是模型服务方。** 所有模型响应均由上述第三方上游（OpenCode 免密网关、Kilo AI 公共网关、以及你自己部署的 EAC 网关）生成并传输。插件不托管、不修改、不过滤任何模型输出，模型可能产出错误、过时或有偏颇的内容。
- **免费不等于无限，也不等于私有。** 免费额度由上游单方面提供，随时可能限流、收费或下线。Kilo 免费池明确声明 prompt 可能被上游记录并用于改进服务。**请勿通过免费车道发送密码、密钥、个人身份信息、商业机密或任何你不愿第三方处理的内容**；生产与敏感场景请使用你自己的付费 API。
- **上游条款由你遵守。** 使用各渠道即表示你同意对应上游的服务条款与用量政策；因违反上游政策导致的限流、封禁或其它后果由使用者自行承担。
- **EAC 渠道仅限通过 GitHub 授权的用户使用。** 网关由项目维护者部署，登录 GitHub 并给本仓库点 Star 即可解锁，无需付费。
- **本插件与上述任何上游厂商无隶属或背书关系。** 各厂商名称与商标归其各自所有者所有，仅在说明来源时引用。

## 开发与贡献

需要 Node `^22.19.0 || >=24.0.0`。没有安装步骤，没有依赖。

```
npm run test:contributor   # 离线套件 + 结构检查，不出网、不消耗免费额度
npm run typecheck          # 仅覆盖 adapter 接缝
git diff --check
```

发布清单与目录记录由维护者签名，贡献者不需要也不应该持有发布私钥。完整流程见[贡献指南](CONTRIBUTING.md)，CI 检查项与签名的分工见[贡献者检查与发布签名](docs/contributor-ci-signing.md)。

真实上游自检会出网并消耗免费额度，属于刻意行为，不在 `npm test` 里：

```
node scripts/host-selftest.mjs
```

模块划分、几个架构决定、思考强度两种控制方式的实测依据与恢复机制的边界见[实现结构与内核细节](docs/architecture.md)。发布流程见[发布与公告](docs/RELEASING.md)。

## 许可证

本仓库自己的代码是 MIT，见 [LICENSE](LICENSE)。第三方组件保留各自条款：GPL-3.0 与 AGPL-3.0-only 全文附在随 npm/Release 分发的根 `LICENSE` 中，Apache-2.0 全文随 `vendor/magpie/NOTICE.md` 分发，源码仓库的 `LICENSES/` 另存独立文本与来源记录。

本项目为独立插件，与任何模型提供方无隶属、认可或赞助关系。

## 致谢

感谢 Jet（iJetLi）的渠道包（`vendor/channel-pack/`，MIT；上游仓库 [dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub)）——
十个内置账号渠道的登录、账号池与本地网关都出自这里，许可证与出处见该目录下的 LICENSE 与 NOTICE.md。

也感谢这些项目：

- [models.dev](https://github.com/anomalyco/models.dev)（MIT）：模型窗口、输出上限与思考档位。目录数据按 MIT 使用，许可证全文见 [LICENSE](LICENSE)。
- [9router](https://github.com/decolua/9router)（MIT）：`scripts/probes/` 下 8 个取证脚本的原始来源——那 8 个文件是逐字副本（只改了探测的 base URL），文件头保留了 MIT 归属，许可证全文见 [LICENSE](LICENSE)。它们 import 9router 自己的模块，只在该项目的 checkout 内可运行，不进发行集。
- [magpie-muse-web](https://github.com/JohnWangggg/magpie-muse-web)（上游未声明 SPDX 许可证）：`muse-web` 桥接扩展的上游。

**以下项目是历史实现来源或兼容参考**；相关替换记录不等同于对历史来源或许可证义务的消除：

- [opencode2api](https://github.com/jasonxu114514/opencode2api)（GPL-3.0）：免费车道请求整形的历史来源。当前替换状态和从 [sst/opencode](https://github.com/sst/opencode)（MIT）生成资产的记录见[维护说明](src/o2a/SYNC.md)与[资产来源](docs/opencode-assets.md)。维护者已接触历史源码，不作 clean-room 声明。
- [free-claude-code](https://github.com/Alishahryar1/free-claude-code)（AGPL-3.0-only）：供应商目录与五个本地应答的历史来源。持久化配置键和手工兼容记录仍需保留来源说明，不能将目录一概表述为由当前官方资料重建；见[兼容说明](docs/provider-compatibility.md)与[替换记录](docs/verification/2026-11-18-independent-core.md)。
- [trae-mate](https://github.com/luckymiaow/trae-mate)（MIT）：TRAE 签到流程的早期参考，已被重写取代。
- [dsh-cline-pass](https://github.com/codeOct/dsh-cline-pass)（MIT）：Cline 额度与请求记录的早期参考，已被重写取代。
- [rtk](https://github.com/rtk-ai/rtk)（CLI Apache-2.0，engine BUSL-1.1）：工具输出过滤器的最早参考。`src/token-saver/compact/` 已全部重写，仅保留 RTK 的输出标记与阈值——那些标记是模型读惯的线格式，改掉会改变模型行为而不是让代码更原创。2.8.6 的替换范围见 [验证记录](docs/verification/2026-11-18-independent-core.md)。

根目录的 MIT 只覆盖 OFM 自己写的代码；上面仍在使用的组件和数据按各自许可证提供，完整条款以上游 LICENSE 为准。这份名单是来源记录，不改变任何组件的许可证。

## 社区与支持

<div align="center">
  <img src="docs/images/qq-group-1049452906.jpg" alt="OFM技术交流[19]入群二维码（群号：1049452906）" width="300">
  <br>
  <b>QQ 群：1049452906（OFM技术交流[19]）</b>
  <br>
  扫码加入群聊，交流插件使用心得、反馈问题与分享玩法。
</div>

遇到问题请先看[安装说明](docs/install.md)与[已知边界](#已知边界)，再在仓库开 issue。安全相关问题不要开公开 issue，按[贡献指南](CONTRIBUTING.md#安全问题)的说明私下联系维护者。

## 贡献者

<!-- contributors:begin -->
<div align="center">

<p align="center"><a href="https://github.com/Ebony-Vinyl" title="Ebony-Vinyl · 322 commits"><img src="https://avatars.githubusercontent.com/u/245557608?v=4" width="48" height="48" alt="Ebony-Vinyl"></a>&nbsp; <a href="https://github.com/zixin947" title="zixin947 · 426 commits"><img src="https://avatars.githubusercontent.com/u/318131693?v=4" width="48" height="48" alt="zixin947"></a>&nbsp; <a href="https://github.com/look-back-lysj" title="look-back-lysj · 65 commits"><img src="https://avatars.githubusercontent.com/u/318155171?v=4" width="48" height="48" alt="look-back-lysj"></a>&nbsp; <a href="https://github.com/menghuanshiguang" title="menghuanshiguang · 27 commits"><img src="https://avatars.githubusercontent.com/u/60821280?v=4" width="48" height="48" alt="menghuanshiguang"></a>&nbsp; <a href="https://github.com/poboll" title="poboll · 19 commits"><img src="https://avatars.githubusercontent.com/u/80184334?v=4" width="48" height="48" alt="poboll"></a>&nbsp; <a href="https://github.com/licy18" title="licy18 · 4 commits"><img src="https://avatars.githubusercontent.com/u/37565363?v=4" width="48" height="48" alt="licy18"></a>&nbsp; <a href="https://github.com/eacheat53" title="eacheat53 · 3 commits"><img src="https://avatars.githubusercontent.com/u/123884056?v=4" width="48" height="48" alt="eacheat53"></a>&nbsp; <a href="https://github.com/lylx1997" title="lylx1997 · 3 commits"><img src="https://avatars.githubusercontent.com/u/134780152?v=4" width="48" height="48" alt="lylx1997"></a>&nbsp; <a href="https://github.com/atattier" title="atattier · 2 commits"><img src="https://avatars.githubusercontent.com/u/323106907?v=4" width="48" height="48" alt="atattier"></a>&nbsp; <a href="https://github.com/BAIKAI23333" title="BAIKAI23333 · 2 commits"><img src="https://avatars.githubusercontent.com/u/196413461?v=4" width="48" height="48" alt="BAIKAI23333"></a><br><a href="https://github.com/dtyg123" title="dtyg123 · 2 commits"><img src="https://avatars.githubusercontent.com/u/171705219?v=4" width="48" height="48" alt="dtyg123"></a>&nbsp; <a href="https://github.com/jeo-ch" title="jeo-ch · 2 commits"><img src="https://avatars.githubusercontent.com/u/64566865?v=4" width="48" height="48" alt="jeo-ch"></a>&nbsp; <a href="https://github.com/knight-de-ficus" title="knight-de-ficus · 2 commits"><img src="https://avatars.githubusercontent.com/u/97825853?v=4" width="48" height="48" alt="knight-de-ficus"></a>&nbsp; <a href="https://github.com/Laiji-JH" title="Laiji-JH · 2 commits"><img src="https://avatars.githubusercontent.com/u/347379838?v=4" width="48" height="48" alt="Laiji-JH"></a>&nbsp; <a href="https://github.com/lanyun077" title="lanyun077 · 2 commits"><img src="https://avatars.githubusercontent.com/u/186024291?v=4" width="48" height="48" alt="lanyun077"></a>&nbsp; <a href="https://github.com/lifelover26" title="lifelover26 · 2 commits"><img src="https://avatars.githubusercontent.com/u/289376850?v=4" width="48" height="48" alt="lifelover26"></a>&nbsp; <a href="https://github.com/miztizm" title="miztizm · 2 commits"><img src="https://avatars.githubusercontent.com/u/617020?v=4" width="48" height="48" alt="miztizm"></a>&nbsp; <a href="https://github.com/Nyarlathoteppppp" title="Nyarlathoteppppp · 2 commits"><img src="https://avatars.githubusercontent.com/u/126082256?v=4" width="48" height="48" alt="Nyarlathoteppppp"></a>&nbsp; <a href="https://github.com/oiupoyt" title="oiupoyt · 2 commits"><img src="https://avatars.githubusercontent.com/u/212354323?v=4" width="48" height="48" alt="oiupoyt"></a>&nbsp; <a href="https://github.com/OMSociety" title="OMSociety · 2 commits"><img src="https://avatars.githubusercontent.com/u/85862362?v=4" width="48" height="48" alt="OMSociety"></a><br><a href="https://github.com/popofthedead" title="popofthedead · 2 commits"><img src="https://avatars.githubusercontent.com/u/53474017?v=4" width="48" height="48" alt="popofthedead"></a>&nbsp; <a href="https://github.com/rahul05ranjan" title="rahul05ranjan · 2 commits"><img src="https://avatars.githubusercontent.com/u/11793455?v=4" width="48" height="48" alt="rahul05ranjan"></a>&nbsp; <a href="https://github.com/spearzificial" title="spearzificial · 2 commits"><img src="https://avatars.githubusercontent.com/u/342299391?v=4" width="48" height="48" alt="spearzificial"></a>&nbsp; <a href="https://github.com/suantea" title="suantea · 2 commits"><img src="https://avatars.githubusercontent.com/u/108558399?v=4" width="48" height="48" alt="suantea"></a>&nbsp; <a href="https://github.com/xrkseek" title="xrkseek · 2 commits"><img src="https://avatars.githubusercontent.com/u/141429406?v=4" width="48" height="48" alt="xrkseek"></a>&nbsp; <a href="https://github.com/5nahCIvoLaF" title="5nahCIvoLaF · 1 commits"><img src="https://avatars.githubusercontent.com/u/113656575?v=4" width="48" height="48" alt="5nahCIvoLaF"></a>&nbsp; <a href="https://github.com/AkumaYUC" title="AkumaYUC · 1 commits"><img src="https://avatars.githubusercontent.com/u/109244469?v=4" width="48" height="48" alt="AkumaYUC"></a>&nbsp; <a href="https://github.com/AxelBeary" title="AxelBeary · 1 commits"><img src="https://avatars.githubusercontent.com/u/140876946?v=4" width="48" height="48" alt="AxelBeary"></a>&nbsp; <a href="https://github.com/caimanblackbyte" title="caimanblackbyte · 1 commits"><img src="https://avatars.githubusercontent.com/u/312278548?v=4" width="48" height="48" alt="caimanblackbyte"></a>&nbsp; <a href="https://github.com/CaiYan12" title="CaiYan12 · 1 commits"><img src="https://avatars.githubusercontent.com/u/43238058?v=4" width="48" height="48" alt="CaiYan12"></a><br><a href="https://github.com/colorgarden" title="colorgarden · 1 commits"><img src="https://avatars.githubusercontent.com/u/195568571?v=4" width="48" height="48" alt="colorgarden"></a>&nbsp; <a href="https://github.com/EIGHTfs" title="EIGHTfs · 1 commits"><img src="https://avatars.githubusercontent.com/u/38984640?v=4" width="48" height="48" alt="EIGHTfs"></a>&nbsp; <a href="https://github.com/Git09527" title="Git09527 · 1 commits"><img src="https://avatars.githubusercontent.com/u/71007630?v=4" width="48" height="48" alt="Git09527"></a>&nbsp; <a href="https://github.com/lfu45757-star" title="lfu45757-star · 1 commits"><img src="https://avatars.githubusercontent.com/u/238837725?v=4" width="48" height="48" alt="lfu45757-star"></a>&nbsp; <a href="https://github.com/liuyihengq" title="liuyihengq · 1 commits"><img src="https://avatars.githubusercontent.com/u/91345552?v=4" width="48" height="48" alt="liuyihengq"></a>&nbsp; <a href="https://github.com/maxiaochao-574" title="maxiaochao-574 · 1 commits"><img src="https://avatars.githubusercontent.com/u/176139640?v=4" width="48" height="48" alt="maxiaochao-574"></a>&nbsp; <a href="https://github.com/mengzi0771" title="mengzi0771 · 1 commits"><img src="https://avatars.githubusercontent.com/u/234960760?v=4" width="48" height="48" alt="mengzi0771"></a>&nbsp; <a href="https://github.com/mht2953658596" title="mht2953658596 · 1 commits"><img src="https://avatars.githubusercontent.com/u/59814105?v=4" width="48" height="48" alt="mht2953658596"></a>&nbsp; <a href="https://github.com/secwork-hub" title="secwork-hub · 1 commits"><img src="https://avatars.githubusercontent.com/u/321304748?v=4" width="48" height="48" alt="secwork-hub"></a>&nbsp; <a href="https://github.com/shark-QAQ" title="shark-QAQ · 1 commits"><img src="https://avatars.githubusercontent.com/u/152892001?v=4" width="48" height="48" alt="shark-QAQ"></a><br><a href="https://github.com/XiaoBinGan" title="XiaoBinGan · 1 commits"><img src="https://avatars.githubusercontent.com/u/35291372?v=4" width="48" height="48" alt="XiaoBinGan"></a>&nbsp; <a href="https://github.com/zhangkom" title="zhangkom · 1 commits"><img src="https://avatars.githubusercontent.com/u/15842542?v=4" width="48" height="48" alt="zhangkom"></a></p>

<sub>共 42 位贡献者 · <a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/graphs/contributors">查看完整名单</a></sub>

**每一次 Commit，都让万象更完整。**

一个渠道的适配、一处报错的修正、一行文档的订正，都会留在这张墙上。

[**了解如何贡献 →**](CONTRIBUTING.md)

</div>
<!-- contributors:end -->

## Star 趋势

图表由 Star History 自动更新，无需手动提交图片。受服务缓存（当前为 24 小时）和 GitHub 图片缓存影响，显示可能延迟，并非秒级实时；点击图表可查看在线趋势。

<a href="https://www.star-history.com/?type=date&amp;repos=Ebony-Vinyl%2Fdsh-our-free-model">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date&amp;theme=dark" />
    <img alt="dsh-our-free-model 的 GitHub Star 增长趋势" src="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date" />
  </picture>
</a>
