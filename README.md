<div align="center">
  <img src="icon.svg" alt="OFM" width="84">

# Our Free Model · OFM

**把常用的 AI 模型放在一起，想用哪个就选哪个。**

[**下载桌面版**](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest)　·　[启动独立服务](#独立本地服务)　·　[安装 DSH 插件](#装进-dsh)

简体中文 · [English](README_EN.md)

  <a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest"><img alt="最新发行版" src="https://img.shields.io/github/v/release/Ebony-Vinyl/dsh-our-free-model?sort=semver&label=release&color=2f6f4f&style=flat-square"></a>
  <a href="https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model"><img alt="npm" src="https://img.shields.io/npm/v/@ebony-vinyl/dsh-our-free-model?label=npm&color=cb3837&style=flat-square"></a>
  <img alt="许可证" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square">
  <img alt="状态" src="https://img.shields.io/badge/status-beta-f0a441?style=flat-square">

</div>

[![OFM 本地工坊。可从这里进入模型库、智能路由、知识检索等页面](docs/images/ofm-studio-zh.png)](#本地模型与更多能力)

## 这是什么

写代码用一个模型，读长文换一个，偶尔还想试试刚下载到电脑里的小模型。OFM 把它们放进同一个工作台。

它是一个跑在你电脑上的开源 AI 网关。你可以直接试用免费模型，接入已有账号或 API Key，也可以在本机运行模型。把编辑器和聊天工具接到 OFM 的 OpenAI 兼容接口，就能在一处查看用量、设置备用模型。

| 选择版本 | 从这里开始 |
| --- | --- |
| **桌面版** | [下载安装包](#下载)，打开「本地工坊」，看看你的电脑适合跑哪些模型。 |
| **独立服务** | [从源码启动](#独立本地服务)，打开终端给出的一次性链接，就能在浏览器里管理模型。 |
| **DSH 插件** | 已经在用 DeepSeek Harness？到 [Discover](#通过-dsh-插件市场安装) 安装，然后打开「设置 → Our Free Model」。 |

桌面版和独立服务都能单独使用。想先试一句，可以选匿名免费渠道，免注册、免填密钥。具体模型和额度以各渠道为准。

## 下载

[最新正式版与校验文件](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) · [版本记录](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases) · [升级遇到问题](#如何更新)

| 平台 | 在发布页的 Assets 中选哪个文件 |
| --- | --- |
| Windows x64 | `Our.Free.Model_<版本>_x64-setup.exe`，内含运行环境 |
| macOS · Apple Silicon | `Our.Free.Model_<版本>_aarch64.dmg`，社区构建，未经 Apple 签名和公证。见[首次启动说明](docs/install.md#桌面安装包macos社区构建) |
| DSH 本地安装包 | `dsh-our-free-model-<版本>.tgz`，按[本地包安装说明](#手工安装本地-tarball)操作 |

## 🙏 赞助商

<table>
<tr>
<td width="25%" align="center" valign="middle">
  <a href="https://beichenapi.com/register?aff=DL49WAC2DQNG">
    <img src="docs/images/sponsor-beichen-logo.png" alt="北辰 API — 稳定、开放、高性价比的大模型 API 中转服务" width="100">
    <br><br>
    <strong>北辰 API</strong>
  </a>
</td>
<td width="75%" valign="middle">

感谢 [**北辰 API**](https://beichenapi.com/register?aff=DL49WAC2DQNG) 赞助本项目！北辰 API 是 OFM 官方合作中转站，面向开发者与团队提供稳定、开放、高性价比的多模型 API 聚合服务，支持 Claude、ChatGPT、Grok、Gemini、智谱 GLM、Kimi、DeepSeek 等主流模型，适合在 Codex、Gemini CLI、Claude Code 及其他开发工具中统一配置使用。

🎁 **通过[专属邀请链接](https://beichenapi.com/register?aff=DL49WAC2DQNG)注册，邀请好友可享 10% 返现，同时支持 OFM 免费服务的持续运维。**

</td>
</tr>
</table>

## 目录

[快速开始](#快速开始) · [本地模型与更多能力](#本地模型与更多能力) · [如何更新](#如何更新) · [核心能力](#核心能力) · [模型来源](#模型从哪里来) · [界面](#界面) · [功能详解](#功能详解)

[已知边界](#已知边界) · [网络与隐私](#网络与隐私) · [文档索引](docs/README.md) · [开发与贡献](#开发与贡献) · [许可证](#许可证) · [社区与支持](#社区与支持) · [贡献者](#贡献者) · [Star 趋势](#star-趋势)

## 快速开始

### 桌面安装包

安装后，打开「模型清单」查看可选模型。想把模型接到编辑器，打开「API 接入」，将页面给出的地址和密钥填入客户端，再从清单复制模型 ID。请勿分享管理链接或密钥。

### 独立本地服务

请使用 Node.js 22.x（至少 22.19）或 24 及以上版本。在完整仓库的根目录运行以下命令。

```sh
npm ci
npm run start:standalone
```

打开终端打印的一次性管理链接。默认端口为 `18900`，请以终端实际显示的地址为准。数据默认保存在 `~/.our-free-model`，与 DSH 插件分开。使用 OpenCode 匿名渠道还需准备 Bun。详见[独立服务快速上手](docs/standalone-quickstart-zh.md)。

### 装进 DSH

使用桌面版 DSH 时，请在应用内按下方市场说明操作。使用 dsh web 时，也可以安装本地仓库。

```
dsh plugin --profile web add /绝对路径/dsh-our-free-model
```

将 `web` 换成正在使用的配置名称，安装后重启应用。

### 通过 DSH 插件市场安装

在 DSH 的 **Discover（发现）→ 设置 → 插件索引** 中添加以下任一地址。

- Git 源 `git+https://github.com/Ebony-Vinyl/dsh-our-free-model.git?path=market%2Findex.json`
- JSON 源 `https://cdn.jsdelivr.net/gh/Ebony-Vinyl/dsh-our-free-model@main/market/index.json`

保存后刷新 Discover，搜索 **Our Free Model**，确认包名为 `@ebony-vinyl/dsh-our-free-model`，再点击安装。DSH 默认选择与当前宿主兼容的最高正式版。

使用命令行指定版本前，请先确认 [npm](https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model) 已发布该版本。

```sh
dsh plugin add @ebony-vinyl/dsh-our-free-model@3.1.1
```

### 从 npm 装

请认准官方包名 `@ebony-vinyl/dsh-our-free-model`。

```
dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model
```

不写版本号就装 npm 上的最新版。

npm 上那个裸名的 `dsh-our-free-model` 由第三方打包，与本仓库不一致：`index.js` 与 `client.js` 被改动，还多出本仓库从未有过的 `src/channel-visibility.js`。装它拿不到签名清单校验与应用内升级。

### 手工安装（本地 tarball）

宿主限制 `link:` 依赖或 junction 时，用可信源码打出的 tarball 装进 profile：把包放进 `<DSH_HOME>/profiles/<profile>/vendor/`，在 profile 的 `package.json` dependencies 里指向它，再把 `dsh-our-free-model` 追加到 `dsh.profile.bundles`。

```json
"dsh-our-free-model": "file:./vendor/dsh-our-free-model-3.1.1.tgz"
```

文件名版本跟随仓库 `package.json`，不要换成同名 npm 注册表版本。完整步骤与注意事项见[安装说明](docs/install.md#手工安装本地-tarball)。

### 安装遇到问题

`PROFILE_UPGRADE_REQUIRED`、`ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`、`git ls-remote` 失败、profile 被 Electron 独占，这四种报错的原因与处理方式见[安装说明](docs/install.md)。

## 本地模型与更多能力

### 第一次运行本地模型

1. 在桌面版或独立服务打开「本地工坊 → 总览」，查看可用内存和模型存储空间。
2. 进入「模型库 → 发现模型」，从一个小型对话模型开始。点击「查看准备方案」，检查硬盘、内存、显存和许可要求，再按提示安装。
3. 到「引擎与设置」检查 llama.cpp 引擎，在「模型库 → 已安装」确认文件校验状态。若目录尚未通过验证，页面仅供浏览。
4. 在「对话试验台」选好模型，问一句「飞鱼真的会飞吗？」等它回话，你的第一个本地模型就跑起来了。

### 不登录能看哪些模型？

**还没登录、没点 Star，也可以先逛逛 NVIDIA 的模型目录。**

- 桌面版和独立服务里，打开「模型清单」，展开「NVIDIA NIM · 公开能力预览」，点「本地工坊 · 更多能力」。
- 用 DSH 插件的话，打开「设置 → Our Free Model → EAC 模型」就能看到目录。

![未登录时展开 NVIDIA 模型目录，列表上方有「本地工坊 · 更多能力」按钮](docs/images/ofm-models-zh.png)

| 本地工坊里的入口 | 可以做什么 |
| --- | --- |
| 智能路由、任务审查、安全审查 | 评估任务难度和预算，查看模型选择与审查结果 |
| 联网调研、视觉理解 | 收集资料或分析图片 |
| 知识检索 | 在已索引的资料中搜索关键词，配置向量模型后可做语义检索 |
| 表格预测（实验） | 可以先拿示例表格试试。格式检查在本机完成，点「尝试预测」才会把表格发给 NVIDIA |

选好模型想试一试？在 EAC 登录 GitHub、给仓库点 Star，再到「聚合渠道」填入 NVIDIA NIM 密钥。三种版本均支持 `POST /v1/embeddings`，DSH 插件需要先开启转发。详见[模型预览与向量检索](docs/features.md#模型预览与向量检索)。

## 如何更新

| 安装方式 | 更新入口 |
| --- | --- |
| Windows 桌面版 | 「应用更新 → 检查更新」，可展开版本说明，下载校验完成后选择「退出并安装」 |
| 自行管理的 DSH 插件 | 「设置 → Our Free Model → 插件升级」 |
| 包管理器或整合包安装 | 通过原安装渠道更新，参见[托管安装说明](docs/install.md#整合包托管安装) |
| 从源码运行的独立服务 | 停止服务，更新源码和依赖后重新启动 |

> **Windows 3.1.0 下载完了，安装窗口却没弹出来？** 从[正式发布页](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest)下载新版安装包和 `SHA256SUMS`，按[这几步](docs/install.md#windows-桌面版覆盖安装)核对文件、退出 OFM，再覆盖安装一次。原来的配置可以留着。

## 核心能力

| 你想做的事 | OFM 怎么做 |
| :--- | :--- |
| [在本机运行模型](#第一次运行本地模型) | 下载前查看内存与显存要求，安装后用对话试验台验证 |
| [预览更多能力](#不登录能看哪些模型) | 在本地工坊查看智能路由、审查、调研、视觉、检索和表格预测 |
| 不填 Key 直接对话 | 免费车道直连 OpenCode 免密网关，Kilo 免费池走 Kilo 公共网关，两处都不需要账号 |
| 用已有账号的额度 | 十个账号渠道开箱即用：LobsterAI、Qoder、Qoder 中国版、TRAE、Cline、Loomy、Raccoon、MiniMax Code、ZCode、Gemini；MiniMax 同账号的并发续期会复用新凭据，避免旧结果覆盖 |
| 用自己买的 Key | 聚合渠道内置 77 家提供商，写入 Key 后以 `provider/model` 进入同一份清单，例如 `minimax-cn/MiniMax-M4` |
| 控制思考花多少 | 有档位菜单的模型按原值下发 `reasoning_effort`，其余模型走预算阶梯，下发真实 token 上限 |
| 让本机其它工具复用 | 本地网关支持 Chat Completions、Responses、Anthropic Messages 和 Embeddings |
| 省工具输出的 token | 请求发出前就地重写 `tool_result`，40 KB 的 `git diff` 可去掉约九成字节 |
| 压缩整段上下文 | 可选接入本机 `headroom` 代理（默认 `http://localhost:8787`）重编码整段对话，默认关闭 |
| 一条链里自动降级 | 多个模型串成 `combo:<name>`，正文之前的失败静默换到下一环 |
| 看自己用了多少 | 本机看板：Token 热力图、总量曲线、输出速度与首字延迟 |
| 装社区插件 | 插件中心统一管理渠道、增强与页面插件，签名索引加 Worker 沙箱 |
| 更新 OFM | Windows 桌面版可在应用内检查并下载安装包。DSH 插件的更新方式取决于[安装方式](docs/install.md) |

## 模型从哪里来

| 车道 | 上游 | 需要什么 |
| :--- | :--- | :--- |
| 本地模型 | 本机推理引擎 | 已就绪的模型与足够的硬件资源 |
| 免费车道 | OpenCode 免密网关 | 无需账号，默认传输使用 Bun |
| Kilo 免费池 | Kilo AI 公共网关 | 无 |
| EAC | 项目维护者部署的网关 | GitHub 登录并给本仓库点 Star |
| 十个账号渠道 | 各渠道自己的官方端点 | 对应平台的账号 |
| 聚合渠道 | 77 家提供商的官方端点 | 你自己的 Key |
| 路由链 | 以上任意车道的组合 | 无额外要求 |

免费额度由上游单方面提供，可能限流、收费或下线。Kilo 免费池在其模型卡中声明 prompt 可能被上游记录并用于改进服务，请勿发送敏感内容。完整目的地清单、触发条件与本机凭据发现路径见[网络与隐私边界](docs/privacy-and-network.md)。

## 界面

桌面版与独立服务共用网页控制台。打开「模型清单」选择渠道模型，打开「本地工坊」管理本地模型，或从「API 接入」连接其他工具。

### DSH 插件设置

在「设置 → Our Free Model」中查找下列页面。

| 页面 | 用途 |
| :--- | :--- |
| 免费模型 | 免费车道清单，鱼缸水位是可用模型占比 |
| 路由 | 降级链编辑器 |
| 省 Token | 压缩开关（含 Headroom）、两族提示词档位、五个本地应答（建议模式只检查最后一条用户消息）、节省统计 |
| EAC 模型 | EAC 授权与模型、NVIDIA NIM 公开预览，水位是资源池负载 |
| EAC router | 十张渠道卡：登录、账号、模型开关、一键领取积分 |
| 聚合渠道 | 提供商注册表、Key、测试、发现模型、Base URL 覆盖 |
| 模型工作台（magpie） | 订阅账号与本地模型工作台，macOS / Linux 可启动通过签名校验的已安装版本 |
| OFM 渠道扩展 | 渠道插件管理 |
| 网关设置 | 网关开关与密钥、局域网转发中继、接入客户端配方 |
| 推荐项目 | EAC-Desktop、EAC-Pack、EAC-design-world 三张卡片 |
| 数据看板 | 今日与累计 Token、平均速度、缓存命中率、成功率 |
| 运行日志 | 逐请求明细：结果、耗时、首字、速度、Token 细分 |
| 插件升级 | 版本检查、更新说明、一键升级与热重载 |
| 反馈与许愿 | GitHub 登录后提交问题或功能建议，收集端在新网关主机 |

页面切换与卡片入场是 150–250 ms 短动效，`prefers-reduced-motion` 下整体关闭。每页都有直达仓库的 Star 按钮。插件设置里的「视觉特效」开关默认关闭，鱼缸与业务功能不受影响。

模型选择器、设置页各分区的逐项说明见[你会看到什么](docs/features.md#你会看到什么)。

## 功能详解

每一项的完整说明、实测数字与已知限制都在[功能详解](docs/features.md)：

- [免费车道](docs/features.md#免费车道)
- [账号渠道与 EAC](docs/features.md#账号渠道与-eac)
- [聚合渠道](docs/features.md#聚合渠道)
- [省 Token](docs/features.md#省-token)
- [路由](docs/features.md#路由)
- [本地网关](docs/features.md#本地网关) · 渠道网关断流时，中继会关闭连接，让调用方收到传输错误。
- [插件中心](docs/features.md#插件中心)
- [公告与升级](docs/features.md#公告与升级)：自管安装默认每 6 小时检查更新一次，公告单独轮询。
- [看板与界面](docs/features.md#看板与界面)

## 已知边界

遇到下面这些情况，可以先试试对应的办法。更多例子见[功能详解](docs/features.md#已知边界)。

- **免费模型返回 429。** 同一会话里请求太密时，服务会暂时限速。等一会儿再试，或者先换个模型。插件会在下次探测成功后恢复它的可用状态。
- **思考与正文共享输出预算。** 部分模型思考阶段静默可达 60–70 秒且不发送任何思考帧，此类回合会以 stop 收尾而正文为空。把单次输出上限提到 16K 以上，或改用模型卡标注 `reasoning: false` 的模型。
- **速度栏可能显示 —。** 答案集中在一两个大帧里落地、或思考过程不流式的模型没有可测量的时间窗，看板宁可留空也不把思考耗时算进输出速度。
- **上游会话按对话隔离。** 不带会话 id 的回合会并入一枚保留的 global 会话，与其它无 id 回合共享上游状态。并行跑多个敏感对话时请使用带会话 id 的调用形态。
- **自动恢复有边界。** 仅恢复纯思考 EOF 与纯思考空停，最多追加一次请求，已输出正文、工具调用、用户取消与明确错误都不触发。
- **源码是明文 JavaScript。** 本地插件必须如此，能读该目录的人即可读懂网关逻辑。混淆解决不了这个问题。
- **DSH 插件升级使用内置的 Ed25519 公钥验签。** 清单必须带发布私钥签名才能安装，镜像被投毒只会导致升级失败。持有发布私钥者可推送任意代码，这与「能推仓库」在信任模型上等同。
- **鉴权级别取决于 composition。** 挂载了 connection 服务的宿主下与内核 `/api` 同级；极简 composition 退回结构化围栏，本机其它进程仍可访问。
- **Qoder 中国版签到依赖官方客户端设备身份。** 每日 100 Credits 需要同一台机器上安装并登录 Qoder 中国版（客户端会生成 `runtime-info` / `umid-cache.json` 设备身份）；没有这份身份时上游只下发订阅推广，插件无法领取每日积分。安装登录后重启 DSH 即可自动识别，签到结果会如实显示「今天已领取」而不会重复领取。

## 网络与隐私

桌面版和独立服务默认使用 `~/.our-free-model`，DSH 插件的用量、设置与转发密钥保存在 `DSH_HOME/our-free-model/`。启用功能所需的请求参数与认证信息会发送至对应服务。

EAC 协付渠道会把整形后的完整请求体（提示词、上下文、工具结果与附件）发往 EAC 网关，运营方可以看到正文；授权页提供本机知悉确认记录。凭据文件只存本机，调用模型、查询额度或刷新 token 时会向所选服务商发送认证材料。本机订阅发现默认不扫描，需先查看路径说明再点击读取。

反馈页默认开启，但只有在用户主动用 GitHub 登录并提交后，才向收集器发送反馈类型、标题、详情、版本、平台与页面信息；令牌只留在宿主进程里，页面永远读不到。自建收集器可用 `feedbackUrl` 覆盖默认地址。EAC 运营方的留存、训练和删除政策、正式制品签名证据仍未闭合，#947 需运营方输入才能关闭。

DSH 插件的本地转发只绑回环地址，默认 `127.0.0.1:18899`，无 Key 请求一律拒绝。改绑可路由地址会被直接拒绝。跨机器使用需要显式开启局域网中继，它绑定可路由地址，每个请求都要带独立的局域网 Key，且只放行五条模型接口路径。

公告与升级清单、插件市场索引、出口 IP 探测、账号渠道登录与推理、聚合提供商请求，各有自己的触发条件。完整边界见[网络与隐私边界](docs/privacy-and-network.md)。

## 免责声明

- **请核实模型输出。** 本地模型由本机推理引擎运行，云端请求由所选服务商处理。两者都可能生成错误、过时或带有偏见的内容。
- **保护好自己的资料。** 免费渠道的额度和可用模型由服务商决定。Kilo 免费池可能记录提示词用于改进服务。发送前，请先移除密码、密钥、个人信息和商业机密。
- **各渠道有自己的使用规则。** 接入前请查看对应服务商的条款和用量政策。超出规则可能导致限流或账号停用。
- **EAC 渠道仅限通过 GitHub 授权的用户使用。** 网关由项目维护者部署，登录 GitHub 并给本仓库点 Star 即可解锁，无需付费。中国大陆以外可能无法访问维护者部署的 EAC 网关。设置页会区分网关不可达与暂时无法核验，并保留上次确认的授权结果。
- **OFM 与上述任何上游厂商无隶属或背书关系。** 各厂商名称与商标归其各自所有者所有，仅在说明来源时引用。

## 开发与贡献

需要 Node `^22.19.0 || >=24.0.0`。在仓库根目录执行 `npm ci` 安装开发依赖。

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

OFM 是独立开发的开源项目，与各模型提供方无隶属或背书关系。

各组件的来源与致谢记录见[致谢与来源记录](docs/acknowledgements.md)。

## 社区与支持

<div align="center">
  <img src="docs/images/qq-group-571344798.png" alt="OFM技术交流[4群]入群二维码（群号：571344798）" width="220">
  <br>
  <b>QQ 群：571344798（OFM技术交流[4群]）</b>
  <br>
  扫码加入群聊，交流 OFM 使用心得、反馈问题与分享玩法。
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

<div align="center">
  <a href="https://trendshift.io/repositories/261203"><img alt="GITHUB TRENDING 第 1 名，日榜仓库" src="docs/images/trendshift-daily-laurel-gold.svg" width="250" height="55"></a>
  <a href="https://trendshift.io/weekly?language=JavaScript"><img alt="Trendshift JavaScript 周榜第 1 名（2026-10-05 至 2026-10-11）" src="docs/images/trendshift-weekly-2026-10-11-first-gold.svg" width="250" height="55"></a>
  <br>
  <sub>Trendshift JavaScript 周榜第 1 · 2026-10-05 至 2026-10-11 · 记录于 2026-10-11</sub>
</div>

图表由 Star History 自动更新，无需手动提交图片。受服务缓存（当前为 24 小时）和 GitHub 图片缓存影响，显示可能延迟，并非秒级实时；点击图表可查看在线趋势。

<a href="https://www.star-history.com/?type=date&amp;repos=Ebony-Vinyl%2Fdsh-our-free-model">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date&amp;theme=dark" />
    <img alt="dsh-our-free-model 的 GitHub Star 增长趋势" src="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date" />
  </picture>
</a>
