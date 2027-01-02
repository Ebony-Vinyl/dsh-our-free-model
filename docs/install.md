# 安装说明

README 只给最短路径。这里补齐每一种安装方式与常见报错的原因。

装好之后按 [使用指南](usage-guide.md) 走一遍：选模型来源 → 测试 → 接入客户端。遇到限流、授权、更新或插件未激活，优先看那份指南的“常见问题”。

---

## 通过 DSH 插件市场安装

按 [README 中的步骤](../README.md#通过-dsh-插件市场安装)添加 OFM 索引源。DSH 会从 npm 已发布的正式版中选择与当前宿主兼容的最高版本。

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
2. 在 profile 的 `package.json` 的 dependencies 中加入 `"dsh-our-free-model": "file:./vendor/dsh-our-free-model-3.2.10.tgz"`。文件名版本跟随仓库 `package.json`，不要改成同名 npm 注册表版本；再通过宿主的安装流程解析依赖。
3. 在 dsh.profile.bundles 末尾追加 `"dsh-our-free-model"`。

包管理器拥有这份安装的字节时，同时将 bundle config 或插件 `settings.json` 的 `distribution` 设为 `managed`，由包管理器统一更新；应用内升级、版本公告与热重载会停用，模型功能保留。以后更新时替换可信 tarball 并同步依赖路径，避免包管理器按旧锁文件恢复旧版本。

若手工复制发布文件，必须复制完整包，包括 `adapter/`、`src/`、`locale/`、`vendor/` 下的引擎资源目录（`engine.json`、LICENSE、NOTICE 与对应二进制），以及 `vendor/channel-pack/` 下的 `pack.js`、WASM、LICENSE、NOTICE；只复制入口脚本会导致渠道加载失败。

不要再向 cordis.patch.yml 添加条目。被 dsh.profile.bundles 引用的包，其自带的
patch 层会自动生效；两处同时注册将报错 duplicate loader entry id: our-free-model。

---

## 整合包（托管安装）

插件由整合包（EAC 整合包、Mojobox 等）安装时，更新时机与文件字节由安装方控制：
安装时将 bundle config 设为 distribution: 'managed'（或向 settings.json 写入
同一字段），插件的应用内升级、版本公告与热重载即全部停用——两个写入方同时操作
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

## Windows 桌面版覆盖安装

如果 3.1.0 下载完更新后安装程序没有打开，或提示「安装交接未就绪」，请手动覆盖安装一次。旧版仍负责启动第一次升级。

1. 从[正式发布页](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest)的 Assets 下载 Windows x64 安装包和同一版本的 `SHA256SUMS`。下载困难时，可以在另一台能访问 GitHub 的设备上下载这两个文件后一起拷贝。
2. 在文件所在目录打开 PowerShell，把下面命令中的 `<版本>` 换成实际版本号。命令只计算文件的 SHA-256 校验值。

   ```powershell
   Get-FileHash -Algorithm SHA256 -LiteralPath ".\Our.Free.Model_<版本>_x64-setup.exe" | Select-Object -ExpandProperty Hash
   ```

3. 用记事本打开 `SHA256SUMS`，找到安装包同名的那一行。逐字比较全部 64 位校验值，忽略字母大小写。如果找不到同名记录或数值不一致，请停止安装，重新下载并核对。
4. 确认一致后退出 OFM，运行安装程序并选择原安装位置。保留 `~/.our-free-model` 配置目录。再次打开「应用更新」检查当前版本。

## 常见安装报错

### Windows 桌面版本机连接超时

如果桌面版提示连接 `127.0.0.1` 超时，Windows 防火墙可能拦截了内置服务。请从系统托盘退出后重新打开，在 OFM 的修复提示中确认，再同意 Windows PowerShell 的管理员授权。桌面程序和后端仍以当前用户运行。若设备受组织管理或授权后仍超时，请让管理员检查阻止规则。保留原配置目录即可。

安装及覆盖安装共用一条 `Our Free Model Local Backend` 入站规则，内部名称为 `com.ourfreemodel.desktop.loopback`。程序限定为本次安装目录的 `runtime\node.exe`，协议为 TCP，源地址和目标地址均为 `127.0.0.1`，适用于所有网络配置文件。服务端口可能变化，不开放局域网访问。卸载只清理内部名称和程序路径都匹配的产品规则，同名手工规则会保留。

静默安装、静默升级和静默卸载不会弹出授权框。若当前权限不足，安装或升级后由启动自检按需提示修复。若卸载时未授权，规则可能保留。管理员可在 PowerShell 中用 `Get-NetFirewallRule -Name com.ourfreemodel.desktop.loopback | Get-NetFirewallApplicationFilter` 核对程序路径，确认属于已卸载的副本后再清理。

### `ARTIFACT_VERIFIER_FILE_UNSAFE`（旧版插件加载失败）

如果 DSH 已列出并启用 OFM，但模型选择器里没有免费车道，先在 DSH 日志里查找
`failed to import` 和 `ARTIFACT_VERIFIER_FILE_UNSAFE`。部分 2.9.3 及更早的安装使用
pnpm 硬链接，旧版校验器会因文件链接数大于 1 而拒绝加载，插件设置页也可能无法打开。
[修复 #1034](https://github.com/Ebony-Vinyl/dsh-our-free-model/pull/1034) 已随 3.0.0 发布。

请通过原安装渠道更新到包含该修复的版本，然后重启 DSH。

- DSH 桌面端用宿主的「设置 → 插件」更新。
- 纯 Web profile 如果原先安装的是官方 npm 包，运行 `dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model`。将 `web` 换成实际的 profile 名称。
- 本地安装使用[正式发布页](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest)的插件包更新。托管安装请联系整合包维护者，详见[安装归属](install-ownership.md)。

重启后确认模型选择器中出现 OFM 模型。新版仍会检查文件类型、符号链接、大小与内容摘要。如果错误仍在，请记录实际加载的插件版本、安装方式和出错文件路径，提交反馈前隐去用户名等个人信息。

### `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`

该问题源于目标 profile 的 pnpm 状态，与插件仓库无关（报错发生在下载插件之前）：profile 中已有的
node_modules 由旧版 pnpm 生成，dsh 更新后内置的 pnpm 版本发生变化，pnpm 拒绝在旧参数上继续安装。
关闭 dsh，删除该 profile 的 node_modules 与 pnpm-lock.yaml 使其重建，然后重新安装：

```
rd /s /q "%DSH_HOME%\profiles\web\node_modules"
del "%DSH_HOME%\profiles\web\pnpm-lock.yaml"
```

同时出现的 Ignoring broken lockfile 警告会随重建一同消失。

### `ERR_PNPM_UNEXPECTED_STORE`

该问题源于目标 profile 的 pnpm store 记录，与插件包内容无关。`node_modules/.modules.yaml` 里的
`storeDir` 与当前 pnpm 要使用的 store 不一致时，插件管理器的安装、升级和移除都会在改依赖之前失败。
常见起因是先前安装用了 `--store-dir` 指向 `/tmp` 一类临时目录，重启或清理后该 store 已不存在；
也可能是 pnpm 大版本或默认 store 路径发生了变化。

先记下 DSH 安装位置（Windows 可先在任务管理器或快捷方式中查看）并完全退出 DSH，确认出错的 profile。
数据根目录以 DSH 实际使用的 `DSH_HOME` 为准，未设置时默认为 macOS / Linux 的 `~/.dsh` 或
Windows 的 `%USERPROFILE%\.dsh`。进入其下的 `profiles/<profile>`（桌面版通常为 `profiles/desktop`），
核对 `package.json`、`pnpm-lock.yaml` 和 `node_modules/.modules.yaml` 中的 `storeDir`。
桌面应用独占 `desktop`，请使用该版本 DSH 自带的 Node 和 pnpm，不要改用全局 pnpm 或 `dsh plugin add`。

- 若原 store 仍在且要继续使用，先用同一套 pnpm 运行 `store path --store-dir "<记录的路径>"`，
  确认输出与记录完全一致（包括版本目录，如 `v11`），再给原来的 `add`、`remove` 或 `update`
  命令加上同一参数。这只影响本次命令。若插件管理器仍使用不同的 store，请按下面的方法重建。
- 若原 store 已消失或要恢复默认值，先确认下方两个运行文件都在，保留清单、锁文件及
  `link:`、`file:` 指向的源目录或压缩包。若源文件缺失或位于 `node_modules` 内，先停止并恢复独立的源文件。
  只把当前 profile 内的 `node_modules` 改名为一个未占用的备份名（如 `node_modules.bak`），再在同一目录按下面的方式安装。

**macOS / Linux** 在终端进入目标 profile 目录（例如 `cd "${DSH_HOME:-$HOME/.dsh}/profiles/desktop"`，按实际 `DSH_HOME` 与 profile 名称调整；macOS 访达中也可按 `Command + Shift + G` 前往该隐藏目录）。按实际安装位置调整第一行的 `deps`（Linux 通常为 `<DSH 安装目录>/resources/runtime/primary-runtime/dependencies`）：

```sh
deps="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies"
test -f package.json && test -f pnpm-lock.yaml && test ! -e node_modules && "$deps/node/bin/node" "$deps/pnpm/bin/pnpm.mjs" install
```

**Windows** 确认完全退出 DSH 后，在已记下的安装目录的运行时资源（通常位于 `resources\runtime`）中搜索 `node.exe`（不要选 `node.cmd`）与 `pnpm.mjs`（选择 `pnpm\bin\pnpm.mjs`，不要选 `pnpm\dist\pnpm.mjs`），用「复制文件地址」取得两者的完整路径。在目标 profile 文件夹的地址栏输入 `cmd` 并回车，用实际路径替换下方两处占位路径后执行（「复制文件地址」已自带双引号，不要重复套双引号）：

```bat
if exist package.json if exist pnpm-lock.yaml if not exist node_modules "完整路径\node.exe" "完整路径\pnpm.mjs" install
```

找不到内置运行文件时，请先向 DSH 维护者确认该版本的入口。安装失败时保持 DSH 关闭，
将新生成的 `node_modules` 移开，把备份改回 `node_modules`。安装成功后核对
`node_modules/.modules.yaml` 中的新 `storeDir`，重新打开 DSH，确认插件管理器能正常操作后再清理备份。
为实际使用的 profile 安装插件时，请避免将 `--store-dir` 指向会被定期清理的临时目录。无需删除账号、设置、
`<DSH_HOME>/our-free-model` 或 `~/.our-free-model`。

### `git ls-remote` 失败（插件市场自动安装）

插件市场（dsh-plugin-hub）对 git 源的自动安装会把 GitHub 地址交给 pnpm 解析，pnpm 再调用本机
git 执行 `git ls-remote`。若本机 git 配置了 `insteadOf` 重写（常见于把 https 改写为 ssh 的
`url."git+ssh://git@github.com/".insteadOf` 规则），或 SSH 密钥未配置，这一步会在下载任何插件
文件之前失败。处理方式二选一：

- 修正本机 git 配置（`git config --global --get-regexp insteadof` 查看重写规则），保证终端里
  `git ls-remote https://github.com/Ebony-Vinyl/dsh-our-free-model.git` 能成功；
- 改用本地安装：从 Releases 下载发布包解压后 `dsh plugin add <解压目录>`，绕开 git 解析。

### `profile "desktop"` 被 Electron 独占

这是宿主自身的保护，不是插件问题：桌面端（Electron）的 profile 只允许桌面应用自己管理，
命令行 `dsh plugin add` 无法写入。请在桌面端的插件管理器（设置 → 插件）里完成安装或升级；
命令行安装仅适用于纯 web profile（`dsh web`）。若插件管理器报 `ERR_PNPM_UNEXPECTED_STORE`，
按上文恢复该 profile 的 pnpm store 后再试。

---

## 桌面安装包（macOS，社区构建）

DSH 插件本体无需构建、解压即用；**桌面安装包**（Our Free Model 桌面壳）在同一 Release 中提供 Windows 版与 macOS 社区构建。macOS 版源码改动见 [PR #421](https://github.com/Ebony-Vinyl/dsh-our-free-model/pull/421)，可逐行审计；预打好的 Apple Silicon（arm64）包以该 Release 的版本和校验值为准，也可以自己从源码构建（macOS 上执行 `npm --prefix packages/desktop run build`，完整流水线见 `.github/workflows/build-macos.yml`）。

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
