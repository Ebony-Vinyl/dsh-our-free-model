# 安装说明

README 只给最短路径。这里补齐每一种安装方式与常见报错的原因。

---

## 从 npm 安装

> **⚠️ 不要安装 npm 上那个裸名的 `dsh-our-free-model`。**
>
> npm 上的 `dsh-our-free-model` 包**不是本仓库发布的**。它由第三方打包，内容与本仓库
> 不一致：`index.js`、`client.js` 被改动，并额外包含本仓库从未有过的
> `src/channel-visibility.js`。装到它得不到本项目审核过的构建，也拿不到本仓库的签名
> 清单校验与应用内升级。
>
> 本仓库自己发布的是带 scope 的 **`@ebony-vinyl/dsh-our-free-model`**，与 Release 的
> `dsh-our-free-model-<版本>.tgz` 同源、同版本。只想走 npm 时可以装它：
>
> ```
> dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model
> ```
>
> 不写版本号就装 npm 上的最新版。
>
> 注意它的包名带 scope，因此挂载条目是 `@ebony-vinyl/dsh-our-free-model`，与下文
> 裸包名的本地安装方式不能混用（同一个 profile 里只选一种）。
> npm scoped 产物的浏览器注册 id 也带 scope；本仓库源码与 Release 本地包的挂载名和
> `client.js` 注册 id 则都使用裸名 `dsh-our-free-model`。注册 id 必须与实际安装的
> 挂载条目一致。若以前安装过自动给 `client.js`「加 scope」的补丁或守护脚本，升级
> Release 本地包前应先停用它，再恢复该发行包原始文件；不要把 scoped npm 包的 id
> 手工改成裸名，也不要只改其中一个文件。两种产物由打包脚本同步处理注册信息。
>
> 其它渠道出现的同名包一律以本仓库为准。

---

## 命令行安装（纯 dsh web）

```
dsh plugin --profile web add /绝对路径/dsh-our-free-model
```

安装完成后重启应用一次。`--profile` 填写实际使用的 profile 名称。

---

## 手工安装（本地 tarball）

部分 DSHEAC AIO / 旧版桌面整合包在启动 web 服务之前会执行 profile 闸门，
限制 profile 中的符号链接或目录 junction。若当前宿主包含该检查，可能报错：

```
PROFILE_UPGRADE_REQUIRED: offline dependency migration is not yet available
```

遇到该闸门时，不要使用 `link:` 依赖或 junction；使用应用内插件管理器，
或下方的本地 tarball 安装。不同宿主的限制以自身日志和安装机制为准。

以真实目录手工安装时，使用可信源码打出的本地 tarball：

1. 创建 `<DSH_HOME>/profiles/<profile>/vendor/`，在审核过的本仓库目录运行 `npm pack --ignore-scripts --pack-destination "<DSH_HOME>/profiles/<profile>/vendor"`，或将本仓库正式发布的同版本 tarball 放入该目录。本地打包不执行 npm 发布。
2. 在 profile 的 `package.json` 的 dependencies 中加入 `"dsh-our-free-model": "file:./vendor/dsh-our-free-model-2.9.1.tgz"`。文件名版本跟随仓库 `package.json`，不要改成同名 npm 注册表版本；再通过宿主的安装流程解析依赖。
3. 在 dsh.profile.bundles 末尾追加 `"dsh-our-free-model"`。

包管理器拥有这份安装的字节时，同时将 bundle config 或插件 `settings.json` 的 `distribution` 设为 `managed`，由包管理器统一更新；应用内升级、公告 feed 与热重载会停用，模型功能保留。以后更新时替换可信 tarball 并同步依赖路径，避免包管理器按旧锁文件恢复旧版本。

若手工复制发布文件，必须复制完整包，包括 `adapter/`、`src/`、`locale/`、`vendor/` 下的引擎资源目录（`engine.json`、LICENSE、NOTICE 与对应二进制），以及 `vendor/channel-pack/` 下的 `pack.js`、WASM、LICENSE、NOTICE；只复制入口脚本会导致渠道加载失败。

不要再向 cordis.patch.yml 添加条目。被 dsh.profile.bundles 引用的包，其自带的
patch 层会自动生效；两处同时注册将报错 duplicate loader entry id: our-free-model。

---

## 整合包（托管安装）

插件由整合包（EAC 整合包、Mojobox 等）安装时，更新时机与文件字节由安装方控制：
安装时将 bundle config 设为 distribution: 'managed'（或向 settings.json 写入
同一字段），插件的应用内升级、公告 feed 与热重载即全部停用——两个写入方同时操作
同一安装目录只会导致目录损坏；模型 lane 不受影响。相关验收见
scripts/offline-test.mjs；目录就绪记录（manifest 0.15 / 出处 / 许可 / 完整性）
位于 catalog/ 下。

---

## 启动桌面端前的自检

可直接调用桌面端自身的闸门代码进行自检：

```
node -e "
const g = require('/sidecar/dist/lib/profile-upgrade.js');
const app = '', profile = '/profiles/';
console.log(g.planProfileUpgrade(app, profile));
g.assertProfileStartup(app, profile);
console.log('startup gate: PASS');
"
```

预期输出为 status: 'compatible'、mismatches 为空数组，随后输出 PASS。
若仅需确认 bundle 组合是否正确而不启动界面：

```
DSH_HOME= dsh --profile  --dump-config | grep our-free-model
```

应当只出现一个 id: our-free-model。

---

## 常见安装报错

### `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`

该问题源于目标 profile 的 pnpm 状态，与插件仓库无关（报错发生在下载插件之前）：profile 中已有的
node_modules 由旧版 pnpm 生成，dsh 更新后内置的 pnpm 版本发生变化，pnpm 拒绝在旧参数上继续安装。
关闭 dsh，删除该 profile 的 node_modules 与 pnpm-lock.yaml 使其重建，然后重新安装：

```
rd /s /q "%DSH_HOME%\profiles\web\node_modules"
del "%DSH_HOME%\profiles\web\pnpm-lock.yaml"
```

同时出现的 Ignoring broken lockfile 警告会随重建一同消失。

### `git ls-remote` 失败（插件市场自动安装）

插件市场（dsh-plugin-hub）对 git 源的自动安装会把 GitHub 地址交给 pnpm 解析，pnpm 再调用本机
git 执行 `git ls-remote`。若本机 git 配置了 `insteadOf` 重写（常见于把 https 改写为 ssh 的
`url."git+ssh://git@github.com/".insteadOf` 规则），或 SSH 密钥未配置，这一步会在下载任何插件
文件之前失败。处理方式二选一：

- 修正本机 git 配置（`git config --global --get-regexp insteadof` 查看重写规则），保证终端里
  `git ls-remote https://github.com/Ebony-Vinyl/dsh-our-free-model.git` 能成功；
- 改用本地安装：从 Releases 下载发布包解压后 `dsh plugin add <解压目录>`，绕开 git 解析。

### `ARTIFACT_VERIFIER_FILE_UNSAFE`（插件装上了却永远不加载）

现象是插件在列表里可见、`installed` 与 `enabled` 都是 true，但条目始终不激活，
模型选择器里没有免费车道，`~/.dsh/our-free-model/` 也从未被创建；重启无效。
日志（`~/.dsh/logs/desktop-next-*.jsonl`）里只有一行：

```
our-free-model (dsh-our-free-model): failed to import: Error: ARTIFACT_VERIFIER_FILE_UNSAFE
    at read (…/dsh-our-free-model/src/plugin-platform/dist/chunk-*.mjs:625:3)
    at verifyConsumer (…/chunk-*.mjs:631:27)
```

根因在安装方式与产物校验的冲突，不在版本兼容：插件的产物校验器在 `import` 阶段
（`apply` 之前）校验受保护文件，判据之一是

```js
requireValue(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024, 'ARTIFACT_VERIFIER_FILE_UNSAFE')
```

而 dsh 的 profile 由 pnpm 安装（`nodeLinker: hoisted`），pnpm 默认从全局 store
**硬链接**落盘，于是 `nlink >= 2`，校验必然失败。受影响的目录是
`src/plugin-platform/artifacts/consumer/` 与 `packages/plugin-sdk/`（2.9.3 版本这两棵
目录下共 35 个文件，全部带锁校验或目录遍历）。

确认方法（Windows，PowerShell）：

```
fsutil hardlink list "<DSH_HOME>\profiles\<profile>\node_modules\dsh-our-free-model\src\plugin-platform\artifacts\consumer\consumer.lock.json"
```

输出多行即命中。两种处理方式任选：

1. **让 pnpm 改为复制落盘**（推荐，一次设置对后续安装与升级都生效）。关闭 dsh，在
   `<DSH_HOME>/profiles/<profile>/pnpm-workspace.yaml` 追加一行，然后重新安装插件：

   ```yaml
   packageImportMethod: copy
   ```

   注意 `.npmrc` 里的 `package-import-method` 在 pnpm 10+ 已不生效，设置必须写在
   `pnpm-workspace.yaml`。若 profile 是桌面端（Electron）独占的，重新安装仍须在桌面端
   的插件管理器里完成。

2. **就地断开已有硬链接**。关闭 dsh，对上述两棵目录下的每个文件读出字节后写回
   （先读后删再写，保留原内容），使 `nlink` 回到 1：

   ```powershell
   $pkg = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-our-free-model"
   foreach ($tree in "$pkg\src\plugin-platform\artifacts\consumer", "$pkg\packages\plugin-sdk") {
     Get-ChildItem $tree -Recurse -File | ForEach-Object {
       $bytes = [System.IO.File]::ReadAllBytes($_.FullName)
       [System.IO.File]::Delete($_.FullName)
       [System.IO.File]::WriteAllBytes($_.FullName, $bytes)
     }
   }
   ```

   改完不需要重装：插件热重载会重新 import，日志应出现 `plugin.recovered`。这种方法
   在下次升级后可能复发，复发时再执行一次即可。

背景与是否去掉该判据的讨论见
[#1029](https://github.com/Ebony-Vinyl/dsh-our-free-model/issues/1029)。

### `profile "desktop"` 被 Electron 独占

这是宿主自身的保护，不是插件问题：桌面端（Electron）的 profile 只允许桌面应用自己管理，
命令行 `dsh plugin add` 无法写入。请在桌面端的插件管理器（设置 → 插件）里完成安装或升级；
命令行安装仅适用于纯 web profile（`dsh web`）。

---

## 桌面安装包（macOS，社区构建）

DSH 插件本体无需构建、解压即用；**桌面安装包**（Our Free Model 桌面壳）官方目前只发布 Windows 版。macOS 版为社区构建：源码改动见 [PR #421](https://github.com/Ebony-Vinyl/dsh-our-free-model/pull/421)，可逐行审计；预打好的 Apple Silicon（arm64）包以社区 Release 的版本和校验值为准，也可以自己从源码构建（macOS 上执行 `npm --prefix packages/desktop run build`，完整流水线见 `.github/workflows/build-macos.yml`）。

下载后建议先核对校验和（SHA256 见 PR / Release）：

```bash
shasum -a 256 ~/Downloads/Our.Free.Model_<version>_aarch64.dmg
```

**安装后提示「已损坏」或打不开？**

社区构建没有 Apple Developer 账号签名与公证，Gatekeeper 会拦截首次启动——这不是文件真的损坏，以下几种方式任选其一：

1. **右键打开**：在访达中按住 Control 点按应用图标，选择「打开」，在弹窗中再次点按「打开」。
2. **清除隔离属性**（终端）：

   ```bash
   xattr -cr /Applications/Our\ Free\ Model.app
   ```

3. **仍提示损坏时，用 sudo 清除隔离属性**（较新 macOS 对未签名应用校验更严）：

   ```bash
   sudo xattr -rd com.apple.quarantine "/Applications/Our Free Model.app"
   ```

4. **在系统设置中放行**：打开「系统设置 → 隐私与安全性」，若出现「仍要打开」按钮，点按确认。

几点说明：

- 当前社区包为 **Apple Silicon（arm64）**；Intel 机型的 Mac 需自行从源码构建。
- 包内自带 Node 运行时与独立服务，安装后即可使用，无需登录、无需 API Key。
- 该包未经 Apple 签名与公证，是否信任请以上方可审计的源码改动与可复现的 CI 构建记录为准。
