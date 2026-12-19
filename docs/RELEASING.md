# 发布与公告（仓库主人）

这份文档面向维护者，不属于发布内容：`package.json` 的 `files` 不含 `docs/`，所以它
不会被安装到用户机器上，也不出现在 [`README.md`](../README.md) 里——README 只讲使用者
需要知道的事。

对支持稳定渠道的客户端，合入 main 只产生候选。首次同步前，旧版仍从 main 升级，须保留[过渡桥](#旧客户端过渡)。推送公告只更新公告内容，正式升级需要受保护的手动签名和渠道提升。公告源的 `feedUrl` 设置不能改变应用内升级源。

## 推送公告

编辑 [`feed/announcements.json`](../feed/announcements.json)，往 `announcements`
数组加一条：

```json
{
  "id": "2026-10-01-something",        // 全局唯一，出现过的 id 不会重复提醒
  "title": "一句话标题",
  "level": "info",                     // info | update | warn | urgent
  "pinned": false,                     // 可选，置顶
  "createdAt": "2026-10-01T00:00:00Z",
  "expiresAt": "2026-10-15T00:00:00Z", // 可选，过期自动消失
  "link": { "url": "https://…", "label": "查看详情" },  // 可选
  "holdSeconds": 3,                   // 可选：urgent 弹层的关闭锁，0-30 秒倒数后才允许关闭
  "html": "<p>正文，<strong>支持受限白名单的 HTML</strong></p>"
}
```

`urgent` 会触发全屏弹窗。正文 HTML 由客户端白名单渲染器解析——脚本、事件属性、
`javascript:` URL、iframe 等一律被丢弃（测试见 `scripts/sanitize-test.mjs`），
所以仓库被篡改也不会变成代码执行。

## 稳定渠道与一次性配置

`main` 收集候选代码。应用内升级器安装的正式版由 `channels` 分支的 `stable.json` 决定。维护者须在第一次正式发布前手动完成以下配置，合并代码不会自动修改仓库设置。

1. 保护 `main` 及正式版本标签。Actions 的 `release-signing` 环境仅允许来自 `main` 的部署，要求维护者复核并禁止发起者自批。审查两个手动工作流及它们从 main 导入的所有签名脚本。
2. 在这个环境中配置现有的 `RELEASE_MANIFEST_PRIVATE_KEY` 和仅供渠道写入的 `OFM_RELEASE_PUSH_TOKEN`。环境级密钥与过渡桥的仓库级密钥分开配置。桥停用后立即移除仓库级密钥，具体时点见[旧客户端过渡](#旧客户端过渡)。私钥只提供给签名步骤，推送令牌只提供给最终写入步骤。不要把密钥放在工作区、命令参数、产物或 PR 里。
3. 为 `refs/heads/channels` 建规则集。仅放行发布专用推送令牌对应的身份创建分支和快进追加，禁止强推及删除。将防删除和防强推单独设为无旁路规则。保护 `v*` 标签免于移动和删除。首次由正式发布作业创建 channels，勿预建空分支。
4. `test / offline` 在主线和 PR 上运行 contributor。`release-readiness` 始终检查候选 Git 字节和发布记录来源。合并结果还没有 `feed/bootstrap/` 时继续完整跑 `node scripts/test-all.mjs --mode release`，只因主线待重签出现的记录漂移仍按旧规则处理，其他失败须修复。首次同步及之后的候选校验 channels 同步来源和客户端确定性。发布提交必须另过 `node scripts/test-all.mjs --mode all`，包括原有的八项发布检查。保留分支保护中的代码检查。

## 发布正式版

Windows 和 macOS 共用 `scripts/release-notes.mjs` 选择公告。以 v3.1.0 为例，优先使用 `docs/releases/v3.1.0.md`，也兼容 `docs/releases/3.1.0.md`。只有标题时继续找另一份。打标签前可运行 `node scripts/release-notes.mjs v3.1.0` 预览正文。

以下操作仅供获准发布时执行。每个正式版使用新的严格递增 `X.Y.Z`，不得替换已发布版本。准备前查看 `origin/channels:stable.json` 的版本和序号。首次以主线旧清单的版本为下界，序号为 1。

1. 从最新 main 建独立发布分支。按 `scripts/build-manifest.mjs` 的版本清单同步桌面、独立端、根包及两份 README 安装示例，提交版本和代码变动。用对应生成器校验产物。运行 contributor、两个类型检查、`git diff --check`，审查打包范围。记录候选完整 SHA。发布分支的签名提交留在发布分支，勿将它直接合回主线。
2. 在 GitHub Actions 选 **prepare-release → Run workflow → main**，填写 `candidate_sha`。批准人核对候选以当前 main 为祖先。作业使用受信 main 的脚本，只读取候选 Git 对象。文件必须是普通 blob，若规范化会改变 Git 字节，先在源码分支修正再重做。作业产出 `receipt.json` 和 `release.patch`，不会推进分支。
3. 下载并解包到工作区外。在发布分支核对回执中的 base、candidate、版本、contentRevision 和补丁 SHA-256。下列命令假定 `PATCH` 指向已核对的补丁。变动限于完整清单及三份目录记录，保留独立的元数据提交。若候选变过，重新审批和生成。

```bash
git rev-parse HEAD
git apply --check "$PATCH"
git apply --index "$PATCH"
git diff --cached --stat
git diff --cached --check
git commit -m "发布: 固定已审核版本的清单和目录记录"
node scripts/test-all.mjs --mode all
```

4. 复核结果后推送发布分支，由获授权的维护者为该签名记录提交创建受保护的 `vX.Y.Z` 标签和公开的正式 GitHub Release。记录标签指向的完整提交。仅准备补丁、创建草稿或发布预览版都不会把更新送给客户端。
5. 在 Actions 选 **release-sign → Run workflow → main**，输入 `version`（不带 v）、`release_sha`（标签指向的提交）、`sequence`（前值加一）。无签名材料的 runner 先跑发布提交的完整套件。复核审批后，另一台 runner 使用受信的 main，要求公开正式 Release、标签、完整提交和版本相符。再次展开 Git 中的包清单，核对签名、逐文件原始字节和目录 revision。签署指针后只快进 channels，回读远端提交，核对对象 ID、版本账本、清单及过渡文件。任何失败都停止，勿强推。
6. 刷新远端跟踪分支，核对 `git show origin/channels:stable.json` 和 `versions/X.Y.Z.json`。从新 main 开一个同步 PR，带回**已审核的版本变动**及必要的说明，再从 channels 原样复制下列文件。每次先拉取最新 channels，检查差异，不要手工编辑、合成签名或把发布分支的完整清单覆盖在旧端入口上。

```bash
git fetch origin channels:refs/remotes/origin/channels
git restore --source=origin/channels --staged --worktree -- feed/manifest.json feed/bootstrap feed/released.json catalog/integrity.json catalog/dsh-plugin.json catalog/provenance.json
git diff --cached --stat
git diff --cached --check
```

7. 同步 PR 中比对清单、版本、目录与已发布提交。首次合入同步 PR 才启用旧端过渡。确认 `legacy-release-bridge` 已停用并移除仓库级密钥。之后 `feed/manifest.json` 和 `feed/bootstrap/` 的字节必须保持不变。`feed/released.json` 跟踪完整的正式版清单，目录指向该正式版。若发布后主线另有新提交，保留它们。正式发布分支的 `feed/manifest.json` 始终是完整清单。
8. 执行 `node scripts/live-audit.mjs`，分别核对每个镜像显示的版本和 40 位提交。另用旧版测试安装验证首次升级。记录拿到的版本、缺失文件及失败镜像。发现错误时先确认渠道推送是否已成功。已推送的序号或版本不能重用，修复需发更高版本并增加序号。暂停升级可暂停手动提升流程，已发布的错误版本不能依赖回退渠道来撤销。

## 发现、缓存和重放边界

客户端顺序为 GitHub raw、jsDelivr、gcore、gh-proxy。优先 raw 降低分支缓存造成的延迟，在国内部分网络可经其余传输路径访问。raw 和代理也可能缓存或超时，没有即时生效承诺。jsDelivr [列出的分支缓存期为 12 小时](https://github.com/jsdelivr/jsdelivr/blob/master/README.md#caching)，两个 CDN 入口的节点刷新时间可能不同，还要加上客户端检查间隔（默认 6 小时，可手动检查）。[GitHub REST API 的匿名限额](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)按来源 IP 计算，通常每小时 60 次。多人共用出口容易用尽额度，且网络可达性不一。仅发布 runner 用 Release API 核实正式发布。客户端不需要用户 GitHub 令牌。

有权限的维护者可通过 [jsDelivr 的 purge 服务](https://www.jsdelivr.com/tools/purge)提交 `https://cdn.jsdelivr.net/gh/Ebony-Vinyl/dsh-our-free-model@channels/stable.json`。首次接入旧端时也核对 `@main/feed/manifest.json` 和相关的 `@main/feed/bootstrap/` 文件。遵守[服务的权限和限流约束](https://github.com/jsdelivr/jsdelivr/blob/master/README.md#purge-cache)，若不接受分支 URL，等待过期并复测。核对每个节点实际返回的签名序号。不要尝试清除或覆盖固定提交的文件。客户端的查询参数也不能保证刷新分支缓存。

指针签名以 `OFM stable release v1` 加换行作域隔离，覆盖版本、标签、提交、清单原始字节摘要与安全整数序号。验证通过就把记录追加到数据目录 `stable-releases/`，每个已观察到的版本最多一份。需要支持同目录硬链接的文件系统，记录损坏或无法持久化时拒绝升级。禁止删除或从旧备份覆盖此目录。客户端拒绝已见序号倒退、同序号内容冲突以及同版替换。清单仍独立验签，载荷只按完整提交下载。

**未解决冻结攻击。** 持续重发一个有效、客户端从未超越的旧指针会延迟新版本发现。首次安装、用户清空本地状态或整机快照回退后也无法知道此前最高序号。协议没有有效期或可信时钟。签名和序号独立于可变分支，仓库保护负责限制分支写入，不能代替客户端验签。

## 旧客户端过渡

原有 `legacy-upgrade` 用当前升级器安装旧树，不能证明旧升级器能接受超过 80 个文件的清单。首次提升会生成冻结的过渡载荷，兼容历史文件数和每文件 4 MiB 限制。旧客户端仍取 main 的旧 URL。过渡入口在本地按固定表核验并展开全部字节，最后替换入口。安装后切到 stable。首次同步前按以下步骤维持旧端升级。

1. **首次同步前保留旧签名桥。** 仓库级 `RELEASE_MANIFEST_PRIVATE_KEY` 和仅用于快进 main 的原 `OFM_RELEASE_PUSH_TOKEN` 继续供 `legacy-release-bridge` 使用。仅由 main 推送触发，不接收 PR 或手动输入。每次检查最新 main，清单漂移时只签该提交的 Git 字节。作业在无密钥步骤中应用补丁并跑完整 release 套件，通过后仅推送清单和三份目录记录。自身推送再次检查时不重签。该桥不能写入 channels。正式签名和提升仍需审批。
2. **每次合并后检查桥的结果。** 旧客户端固定同一主线提交下载清单和文件。合入到重签推回之间可能暂存失败，确认最新 main 已重签后重试。若并发推送令旧作业过期，检查最新提交的作业，勿强推。3.0.5 可走这条路径，受 80 个文件等旧上限限制的客户端仍须等待冻结载荷，或手工安装已核验的正式包。过渡期装到新版升级器后，stable 尚未发布时检查会失败，绝不回退读取 main。
3. **永久停用。** 首次同步 PR 将 `feed/bootstrap/` 合入 main 后即停止自动签名。只创建 channels 或发布 Release 不会停桥。完整主线第一父链保留该目录的出现记录，日后误删也不重启，浅克隆拒绝签名。在最新 main 运行 `node scripts/legacy-release-bridge.mjs` 确认为 `frozen`，检查作业已跳过签名和推送。立即删除仓库级 `RELEASE_MANIFEST_PRIVATE_KEY`、`OFM_RELEASE_PUSH_TOKEN`，撤销旧令牌的 main 推送权限，移除可能继承的同名组织级授权。保留受保护 `release-signing` 环境的正式版密钥及独立渠道令牌。

- `node scripts/transition-upgrade-test.mjs` 运行标签固定提交中的实际 1.3.1、2.5.9、3.0.5 升级器。另以 3.1.1 发布提交与链接目录重放 [#1304](https://github.com/Ebony-Vinyl/dsh-our-free-model/issues/1304) 的 3.1.1 → 3.1.2 路径：在导入入口前经宿主路径读取 overlay 和客户端，必须与目标 Git 字节一致。两端的发布字节均取自主线固定提交，完整历史检出无需历史标签。可加 `--archives DIR`，把前三个版本的官方归档分别存为 `1.3.1.tgz`（标签源码包）、`2.5.9.tgz` 和 `3.0.5.tgz`（正式发布包）。测试逐文件比对原标签清单，只用一次性密钥和模拟网络。另用 3.0.5 复现首次发布前连续两次修改主线，检查重签前暂存失败、重签后安装成功及同步后永久停桥。
- **1.3.1 没有验签逻辑且写死旧仓库名**。仓库更名后旧地址可能不可达。请备份数据，关闭宿主，核对[官方正式发布页](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases)的版本和资产摘要，使用 DSH 插件管理器从已核验的新包重新安装，再重启并确认设置页版本。不要把新旧文件手工混拷。包管理器托管的版本沿用原安装渠道。过渡包无法追溯增强旧客户端的验签、崩溃恢复或网络能力。

### 已冻结的四文件过渡包：恢复与发布边界（#1304）

- **已卡在更新后的四文件目录：** 如果日志显示从 3.1.1 安装了四个文件，而 DSH 在加载入口之前就报缺少 `cordis.patch.yml`，重启或再次点击检查更新不能补出这些文件。先保留日志和用户数据备份，关闭宿主。通过原来的插件管理入口安装[正式发布页](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases)提供的完整 TGZ，核对同版本校验和；包管理器托管的副本从原渠道完整重装，不向旧目录拼拷单个文件。重启后验证插件激活、设置页版本和模型列表。不要删除账号和配置目录。
- **尚未升级：** 在维护者确认旧入口已经修复之前，不要把再次运行旧版内置更新当作修复；可改走以上完整包流程。Windows 独立应用和社区 macOS 安装包不是 DSH 过渡包。
- **维护者验收：** 生成器修复仅影响新生成的过渡载荷。后续常规 `release-sign` 会保留首次同步的旧桥，发布更高版本也不会重建它。生成器不改动既有的已签字节、生产指针或账本，不能据此标记修复已分发。若要恢复旧客户端的原地更新，须另行审批针对冻结载荷的发布方案；不允许通过改已发布标签、降低序号、手编清单、重启旧签名桥或直接覆盖 main 来处理。审批前，可用完整包恢复；不要把旧桥标为已恢复。
- **另行审批时要验证什么：** 锁定第一份过渡包所对应的原始标签和源提交，确认额外携带的两个声明文件与该签名版本完全一致；保留版本账本和每文件尺寸限制。用旧升级器应用载荷后、导入入口之前，先经 DSH 的安装路径读取 `dsh.bundle.patch` 与 `exports["./client"]` 声明的文件，再验证完整展开、后续稳定更新，以及 Windows 上真实 DSH 的激活。最终从旧客户端读取的实际 main 镜像回读清单和逐文件摘要，再通知用户，不以绿色 CI 或新 Release 代替。

## npm 渠道：scoped 产物必须由脚本改名（issue #725 / #835）

仓库树是裸包（`dsh-our-free-model`，`private: true`）：应用内升级器下载的就是这份
裸名字节，`client-lint` 与 `catalog` 套件也按裸名钉死，所以树本身不许改成 scoped。
npm 渠道发布的是同一份已审树在 `@ebony-vinyl/` scope 下的**改名产物**。

改名必须走 `node scripts/publish-scoped.mjs --out <目录>`，不要手工复制后改
`package.json`：产物里有三处「包自称」的注册字面量必须跟着新名字走，漏掉任何一处
都会让用户装到半改名的包——2.7.4 到 2.8.5 每一版都是这么坏的（#725 / #835 / #796 /
#797 / #785 / #779 / #773：桌面端启动报 `1 entry did not activate` 与
`duplicate factory registration`，设置页里根本看不到本插件）：

| 文件 | 字面量 | 作用 |
| --- | --- | --- |
| `client.js` | `id: '<包名>',` | 浏览器半身的工厂注册 id |
| `cordis.patch.yml` | `name: '<包名>'` | Host 半身的 loader 挂载行 |
| `src/updater.js` | `const PACKAGE_NAME = '<包名>'` | pnpm 托管安装的所有权探测键 |

第三处最隐蔽：scoped 安装被 pnpm 记在 scoped 键下，裸常量让
`isPackageManagerOwned` 永远探测不到托管安装，应用内升级器就会在包管理器的头顶
改写安装目录。脚本只改这三处注册字面量与 `package.json` 的 `name`/`private`/
`publishConfig.access`；User-Agent 与 `data-plugin` 等其余裸名拼写是线上身份或
装饰属性，**刻意不改**。`--check` 模式不落盘，只做一致性断言，已接进测试套件
（`scoped-publish`）。发布 npm 渠道时：

```bash
node scripts/publish-scoped.mjs --out /临时目录/scoped
npm publish /临时目录/scoped --access public   # 或把该目录打成 tarball 附进 Release
```

---

# Releasing and announcements (repository owner)

Main contains candidates. Announcements remain independently editable. Only explicit stable promotion makes a release visible to the current in-app updater.

## Push an announcement

Edit [`feed/announcements.json`](../feed/announcements.json) and add one entry:

```json
{
  "id": "2026-10-01-something",        // unique; a seen id never re-alerts
  "title": "One-line title",
  "level": "info",                     // info | update | warn | urgent
  "pinned": false,                     // optional
  "createdAt": "2026-10-01T00:00:00Z",
  "expiresAt": "2026-10-15T00:00:00Z", // optional
  "link": { "url": "https://…", "label": "Read more" },
  "html": "<p>Body with <strong>allowlisted HTML</strong></p>"
}
```

`urgent` opens a full-screen modal. Bodies are rendered by a client-side allowlist
parser — scripts, event handlers, `javascript:` URLs, iframes and friends are all
dropped (see `scripts/sanitize-test.mjs`), so a compromised repository does not
become code execution.

## Stable channel runbook

The [Chinese runbook above](#稳定渠道与一次性配置) includes the commands. Keep the signed release branch separate from main. Complete the following setup manually before the first promotion.

1. Protect main, release tags and `channels`. Restrict creation and fast-forward updates of channels to the identity behind the dedicated push token. Enforce no force pushes and no deletions with separate rules that have no bypass. Restrict the `release-signing` environment to main, require independent review, block self-approval and configure `RELEASE_MANIFEST_PRIVATE_KEY` and a dedicated channels-only `OFM_RELEASE_PUSH_TOKEN` in that environment. Until the first bootstrap sync, keep the existing repository secrets for the main-only `legacy-release-bridge`. It re-signs drifted main files, runs the full release suite before updating just the four legacy records, and never promotes a release. Check its result after each merge. PRs without the bootstrap still run the full release suite. Review the workflow and imported main scripts before each approval.
2. Create a release branch that includes current main. Use a strictly newer stable X.Y.Z. Keep the root, desktop and standalone versions and README pins aligned. Review the package scope and generated bytes, run contributor and both type checks. Record the full candidate SHA.
3. Dispatch **prepare-release** on main with `candidate_sha`. Match the receipt to the exact commit and verify the patch hash. On that candidate apply the patch with `git apply --check` followed by `git apply --index`. Inspect the four metadata files, check the staged diff, commit metadata separately and run `node scripts/test-all.mjs --mode all`. Restart preparation after any code change. Only the trusted main job reads the signing key. It hashes Git blobs and rejects text that would require normalization.
4. After approval, publish the reviewed commit as a protected vX.Y.Z tag and a public stable GitHub Release. Dispatch **release-sign** on main with `version` (no v), `release_sha` (the tagged commit) and `sequence` (1 initially, then the previous sequence plus one). An isolated runner runs the full suite. The protected job checks the public Release, tag, Git bytes, manifest, catalog and sequence, signs the pointer, fast-forwards channels and reads back the uploaded commit. It never creates tags or Releases.
5. Check the new `stable.json` and `versions/X.Y.Z.json`. Open a separate synchronization PR on current main. Bring over the reviewed version changes and the exact channel files listed in step 6 above. The first merge of `feed/bootstrap/` into main permanently disables the bridge, even if the directory is later removed. Confirm `node scripts/legacy-release-bridge.mjs` prints `frozen` on main with full history and the signing and push steps were skipped. Immediately remove both repository secrets and any organization grants exposing them, revoke the old token's main access, and keep only the protected environment secrets. Keep `feed/manifest.json` and `feed/bootstrap/` frozen from that sync onward. Only `feed/released.json` and the matching catalog track the latest released tree. Run `node scripts/live-audit.mjs` and check the reported version and full SHA for each mirror. Stop on drift. Recover from a bad release by publishing a higher version and sequence.
6. Raw comes first. jsDelivr [documents a 12 hour cache for branches](https://github.com/jsdelivr/jsdelivr/blob/master/README.md#caching). Edge and proxy delays vary, plus the polling interval (six hours by default). Authorized operators can try the [purge service](https://www.jsdelivr.com/tools/purge) for the mutable stable pointer and, once, the main bootstrap. Observe purge limits and verify actual results. Pinned commit bytes must never change. The public [REST API limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) and connectivity on shared networks are why only the publication runner queries the Release API.
7. Keep the signed high-water records in `stable-releases/` on a filesystem supporting hard links. They reject rollback and conflicting observations. **Freeze attacks remain possible** when mirrors keep serving the same valid pointer. New installations and reset state cannot infer previously unseen releases. There is no expiry policy.
8. The original legacy test used the current updater on an old installation. The new transition test runs actual historical clients with simulated transport and disposable keys. Before the first sync, 3.0.5 can retry once the re-signed records reach main. Older clients with an 80-file limit may need to wait for the bootstrap or reinstall manually. Clients that already require stable will not fall back to main while the first pointer is pending. Version 1.3.1 lacks signature checks and uses an old repository name. Back up the profile, stop the host, verify an [official release package](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases), reinstall through the DSH plugin manager and check the version after restart. Keep managed installations on their package manager.

## The npm channel: the scoped artifact must be renamed by the script (#725 / #835)

The repository tree is the bare package (`dsh-our-free-model`, `private: true`):
the in-app upgrader ships exactly these bare bytes, and `client-lint` and the
catalog suite pin the bare name, so the tree itself must never be scoped. The
npm channel publishes a **renamed artifact** of the same reviewed tree under the
`@ebony-vinyl/` scope.

Produce it with `node scripts/publish-scoped.mjs --out <dir>` — never by copying
files and hand-editing `package.json`. Three "package names itself" registration
literals must follow the new name, and a half-renamed artifact bricks every
desktop install that takes it (that is how every version from 2.7.4 through
2.8.5 shipped broken — #725 / #835 / #796 / #797 / #785 / #779 / #773: boot died
with `1 entry did not activate` and `duplicate factory registration`, and the
plugin never appeared in settings):

| File | Literal | Role |
| --- | --- | --- |
| `client.js` | `id: '<pkg>',` | the browser half's factory registration id |
| `cordis.patch.yml` | `name: '<pkg>'` | the host half's loader mount row |
| `src/updater.js` | `const PACKAGE_NAME = '<pkg>'` | the pnpm-ownership probe key |

The third is the subtle one: a scoped install is recorded under the scoped key,
so the bare constant makes `isPackageManagerOwned` blind to package-manager-
owned installs, and the in-app updater then rewrites the directory out from
under the pack that owns it. The script renames exactly these three literals
plus `package.json`'s `name`/`private`/`publishConfig.access`; every other bare
spelling — the request User-Agent, the cosmetic `data-plugin` attribute — is
wire identity or decoration and **deliberately untouched**. `--check` asserts
both trees stay self-consistent without writing, and runs in the test suite as
`scoped-publish`. To publish the npm channel:

```bash
node scripts/publish-scoped.mjs --out /tmp/scoped
npm publish /tmp/scoped --access public   # or attach that directory as a tarball to a Release
```
