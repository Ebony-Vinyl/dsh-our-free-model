# GitHub 自动发行与 Beta 稳定性投票

`beta-cycle.yml` 每天准备 beta、每小时检查投票；`release.yml` 统一校验、构建并发布文件。
main 的现有清单签名和客户端信任公钥继续保留，不向 npm 注册表发布。

## 已确定的规则

| 项目 | 规则 |
| --- | --- |
| 每日 beta | 北京时间每天 08:00（UTC 00:00），每天一个 `vX.Y.Z-beta.YYYYMMDD` |
| 观察起点 | GitHub Beta Release 的实际 `published_at`，不是准备版本或创建投票的时间 |
| 首次晋升检查 | 发布时间已满24小时后的首个小时检查 |
| 后续复查 | 每个整点后15分，未达到条件继续等待 |
| 稳定比例 | 稳定票 ÷ 实际有效投票人数 **≥70%**，含恰好70% |
| 最低票数 | 不设最低人数，但必须至少一张有效票；零票不晋升 |
| 保留策略 | 新 beta 完整发布且投票说明就绪后，删除本流程旧的预发行页及其资产，只保留最新一个 |
| 换版后的投票 | 旧 beta 被替换后立即结束，不保存计票归档，也不继续检验；仅保留源码标签 |

GitHub 的定时任务可能因队列负载延迟，以上为计划时间，不承诺精确到分钟。
每日准备与小时晋升各自执行；正式版的失败恢复不会占用当天 beta 的准备机会。

## 如何投票

请实际安装、使用对应版本后，直接在**当前最新 Beta Release 页面底部**选择反应。
发行说明顶部会明确展示以下含义；Release 原生表情没有 👎，因此使用 👀 表示反对：

- 👍：运行稳定，可以发布正式版。
- 👀：不稳定，反对晋升正式版。

同一 GitHub 账号只计一票；两个都点按不稳定计。其他表情、机器人及其他页面的反应
不计票，不创建独立投票资源。投票按账号自报，GitHub 无法核实投票者是否真的安装了该 beta，也无法统计没有
投票的实际使用人数。例如7人赞成、3人反对可以晋升；6人赞成、3人反对则继续等待。

只统计最新公开 beta 的反应，新旧版本的票不混算。旧 Release 被替换后，页面与投票一起
删除，不保留计票快照、历史投票标签或后续检查；保留的源码标签不会恢复旧版计票。
已经落后于当前正式版本、或不再包含最新 main 的候选不能回退覆盖正式版。
新 beta 构建若提前完成，会先保留为草稿，等待上一版满24小时后再由小时任务恢复公开。

## 从源码到发行

### 每日 Beta

1. 定时工作流只从可信 main 运行，读取 next 的固定提交。
   首次没有 next 时，以 main 为起点创建；next 已存在时必须包含最新 main。
2. 目标版本取 next 中尚未发行的目标版本；没有更高目标时，将 main 的补丁号加一。
   例如 main 为 `2.9.3` 时，默认生成 `2.9.4-beta.20261206`。
3. 在隔离 worktree 中更新9个产品版本文件及两份 README 的安装包版本示例，
   由可信 main 的 `prepare-release.mjs` 直接读取 Git 对象生成签名与 catalog 补丁。
   候选源码、候选签名脚本、npm 生命周期和 Git hooks 都不在持有签名密钥时执行。
4. 提交准备好的 next 快照并创建不可移动的版本标签，然后显式 dispatch `release.yml`。
   不依赖 GITHUB_TOKEN 创建标签后再次触发 tag push workflow。
5. 固定同一 SHA，运行原有测试、签名/版本检查、类型和已提交 UI 检查，构建两个平台。
   资产先传草稿，核对文件名、大小和 GitHub 返回的 SHA-256 后才公开。
6. 上一版满24小时后公开，补上本发行页的投票说明，再清理旧的受管预发行页及旧票。
   新构建或说明写入失败先保留旧版；小时任务会补齐说明、清理状态或恢复未公开的新版。

每天即使没有业务源码改动，也会按当天日期准备一个 beta。自动流程不会重建原生渠道
bundle、捆绑可选 Magpie 或为缺少签名而换公钥；需要更新 bundle 时仍走原构建/同步入口。

### 投票晋升正式版

小时任务按实际发布时间检查24小时观察期与当前反应票数，准备前和推送前都会重新核票。
符合条件后，从**投票对应的 beta 提交**准备正式版本，不改用 next 的最新未投票源码。
正式版本只改版本元数据、README 安装示例和签名记录，重新构建安装包；
例如 `2.9.4-beta.20261206` 晋升为 `2.9.4`，不是直接取消 Prerelease 标记。

main 与 next 使用一次原子推送更新：main 获得已投票的正式源码与有效签名；next 保留
此后新增的代码并接入正式版历史。推送不使用 force；并发修改或来源不匹配会明确失败，
不丢弃维护者的提交。准备前与推送前均确认投票来源仍为当前最新公开beta，被替换的候选停止晋升。

main 仍是插件的实时更新源，因此正式版本签名就绪后会先推进 main，再由发行工作流完成
桌面安装包的校验、构建与公开。安装包构建失败时，GitHub 原有 Latest 仍保留，失败任务
可以恢复；插件源码更新可能早于安装包上线，这是现有 main 更新架构的边界。

## 下载文件与页面

每个每日 beta 只有**一个** GitHub Prerelease 页面，包含：

- `dsh-our-free-model-<version>.tgz`。
- `ebony-vinyl-dsh-our-free-model-<version>.tgz`（复用现有 scoped 改名脚本）。
- `Our.Free.Model_<version>_x64-setup.exe`（保留 Windows 更新器要求的命名）。
- `Our.Free.Model_<version>_<实际架构>.dmg`，在同一页明确标注为未签名、未公证的 macOS 社区构建。
- 覆盖以上文件的统一 `SHA256SUMS`。

正式版仍保留主发行页和独立的 `macos-v<version>-unofficial` 社区页，各有完整校验清单。
只有正式主发行页可以成为 Latest；beta 和社区页均不会占用 Latest。
清理只作用于带本流程源码标记的已公开预发行页，不删除正式版、未知草稿、无来源标记的
其他发行或源码标签。旧beta投票随旧页删除，不另作保存。失败恢复期间可能暂时保留旧页，恢复成功后再清理。

客户端继续使用正式更新源，未增加 beta 通道切换。Beta 从发行页手动下载安装，
不承诺 beta 客户端应用内自动升级。测试源码留在 next，不能靠 Prerelease 标记代替分支隔离。
`rc.N` 旧标签继续支持手动重试，新每日流程统一使用 `beta.YYYYMMDD`。

## 中文发行说明与部署记录

调用 GitHub 原生 `releases/generate-notes`，使用 `.github/release.yml` 排除指定机器人和
`skip-changelog` PR。固定栏目和语句转成中文，保留 PR/提交标题原文、作者与 PR 链接；
有首次贡献者才显示「首次贡献者」，并显示去重后的贡献者头像、完整变更记录与源码 SHA。
fork 没有关联 PR、原生只返回比较链接时，以真实提交标题、作者及提交链接补充更新条目。

正式版对比上一正式标签；beta 对比同一目标版本的上一 beta，首个 beta 对比上一正式标签。
社区标签不会成为比较基线，旧 beta 页删除后保留的标签仍可用于完整 changelog。

参考 Rune 的权限分离，构建/验证任务只有读取权限；最终发布任务进入 `prerelease` 或
`release` 环境并获得发行与投票写入权限。定时准备只在 main 的 `release-signing` 环境
使用现有私钥与分支推送令牌，不执行候选代码。仓库 Deployments 显示环境状态、日志和
对应发行页入口；Actions 的中文摘要记录版本、通道、源码提交、下载页面及校验说明。
Beta 的 macOS 下载入口也指向同一个 beta 页。

OFM 继续用 GitHub Releases 和现有签名配置，没有引入 Rune 的外部发行服务、AWS/OIDC
凭据设施或操作系统签名证书。参考：[Rune 发布工作流](https://github.com/anomalyco/opencode-rune/blob/dev/.github/workflows/release.yml)。

## 首次启用（维护者）

创建 PR 不会发布制品；合入 main 前，维护者应确认以下自动发行配置和启用条件。

1. 将代码审查后合入实际发行仓库的 main。Fork 的定时 Actions 需要先启用；
   确认首次 `release / register` 登记成功后，再启用每日流程。登记只在 main 的发行
   workflow 文件变更时运行，不构建或发布，供后续标签 API 派发使用。
   GitHub 长期无活动时可能暂停定时工作流，维护者需要留意 Actions 状态。
2. 核对 Beta Release 页的投票说明和原生反应菜单；👍为稳定、👀为不稳定。
   本流程不依赖 Issues 或 Discussions，无需为投票开启它们。
3. 保留与客户端公钥匹配的 `RELEASE_MANIFEST_PRIVATE_KEY`，以及具备目标仓库分支推送
   权限、符合 main/next 保护规则的 `OFM_RELEASE_PUSH_TOKEN`。没有上游私钥的 fork
   不能为改过版本的制品伪造有效签名；需要维护者提供正确签名能力，不能跳过校验或换公钥。
4. 创建/核对 `release-signing`（仅 main）、`prerelease` 和 `release`（仅受管版本标签）环境。
   要完全自动发行，这些自动化环境不能要求逐次人工审批；若组织策略强制审批，流程会等待，
   不会绕过。不要只看到绿色部署记录就认为环境保护已配置。
5. 保护 next 的源码入口，允许既有推送令牌按规则更新 main/next，并允许工作流创建版本标签。
   版本标签创建后禁止移动或删除；只清理旧发行页及资产，不删标签。
6. 首次实际运行核对 Actions、投票入口、两个平台安装及正式更新链。离线通过不代表
   跨平台安装、生产签名 Secrets、分支规则或真实账号投票已验收。

`GITHUB_TOKEN` 只按 job 获取必要的 contents/actions 权限。签名私钥与推送令牌
仅传给可信 main 脚本的单一步骤，读取后从子进程环境移除；不运行 npm install 或候选代码。
普通源码 PR 仍按原规则检查、合并，由 main 的 release-sign 重签，不新增预合并签名门槛。

## 维护与失败恢复

以下命令会启动真实自动化，仅由维护者在完成启用配置并决定执行时使用：

```bash
# 准备当天beta；当天已有受管版本时恢复原运行，不重复分配版本
gh workflow run beta-cycle.yml --ref main -f mode=daily
# 立即检查达到24小时的投票
gh workflow run beta-cycle.yml --ref main -f mode=hourly
# 针对已有标签完整重派发；workflow ref与tag输入必须相同
gh workflow run release.yml --ref vX.Y.Z -f tag=vX.Y.Z
```

小时恢复会复用原发行运行的 **Re-run failed jobs**，保留原构建资产；已经公开的文件只核验，
不重传替换。若仅投票或清理失败，可以直接补齐这些状态，无需重新构建。分支推送后创建
标签或派发失败，也能由提交中的来源标记恢复，不再次签名或重复推进分支。

不要在部分公开后选择完整重建：安装包可能含时间戳，同源码不保证逐字节一致，摘要不同
会被拒绝。原构建资产保留7天，过期或丢失后按新版本处理，不覆盖已公开的旧安装包。
所有发行与定时准备共用串行锁；GitHub 只保留一个等待中的运行，高负载时以 Actions 实际记录为准。

本地只读/离线验证：

```bash
node --test scripts/release-automation-test.mjs scripts/beta-release-test.mjs
node scripts/release-preparation-test.mjs
node scripts/test-all.mjs --mode contributor --only beta-release
```

测试使用临时 Git 仓库、临时密钥和 API 替身，覆盖24小时、70%边界、零票/双投/机器人、
最新Release来源、版本转换与签名、下一版本代码保留、投票和发行恢复、旧页/旧票清理与 Latest。
生产私钥不进入测试。CDN purge 与 `live-audit.mjs` 继续按原发布文档执行。
