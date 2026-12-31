# 旧版 Magpie 引擎保留与新装收敛设计

## 0. 审计说明

- 基线：`origin/main` 的 3.2.13（`da950649`）。
- 范围：只读审计，不修改源码，不执行升级、发布或联网操作。
- 行号：本文所有行号均取自 `HEAD`。审计期间工作树出现了并行未提交改动；本文不依赖这些改动，落地时以最终 diff 重新核对行号。
- 结论中的“新安装”指通过 npm/DSH 插件包、桌面安装包或独立服务正式包安装的副本，不指 Git 源码检出。

## 1. 结论摘要

1. **3.2.13 正式新安装没有内嵌引擎二进制或分片。** `package.json#files`、3.2.13 发布清单、桌面 staging、npm scoped 打包都排除了 `vendor/magpie/bin`、`src/engine-parts`、`vendor/magpie/engine.json`。
2. **但 3.2.13 仍随包发布“可选工作台/下载管理器”代码和入口。** `src/plugin-platform/dist/host.mjs` 内含 `createOptionalWorkbench` 和 GitHub 下载地址；`index.js`/`service.mjs` 无条件创建该管理器；客户端无条件显示“检查更新/下载”。
3. **老用户升级后，引擎文件即使还在 `dataDir`，3.2.13 也不会使用它。** 基线 `createMagpieEngine` 只认包内 `vendor/magpie/bin` 或包内 `src/engine-parts`；升级删掉包内载荷后，`dataDir/engine-runtime` 没有读取路径。
4. **升级器当前不会在删除前把引擎落到 `dataDir`。** 生产代码中唯一把引擎写入 `dataDir` 的调用是 `src/magpie-engine.js:629` 的 `materializeEngine`，它只在包内还有 `engine.json` 和分片时触发；升级器只暂停引擎，不复制。
5. **最小安全方案是：先发桥接版，再发 cut 版。** 旧版本运行时的升级器不会执行新版本代码；直接让旧版升级到“无载荷”版本，会在新代码加载前删掉包内引擎。桥接版必须仍带载荷，并在启动/升级前把已验证引擎复制到 `dataDir`；cut 版再移除载荷和下载入口。
6. **老 optional store 可以继续可用。** 它的版本、校验和、启动器都在 `dataDir/optional-magpie`，升级不触碰；但必须只在检测到旧 store 时才创建管理器，并禁止新的下载动作。

## 2. 3.2.13 新安装到底装了什么

### 2.1 `package.json#files`

`package.json:51-392` 是发布文件白名单。与 Magpie 相关的条目只有：

| 条目 | 行号 | 是否随包 |
|---|---|---|
| `src/engine-payload.js` | `package.json:83` | 是（仅代码，负责旧分片还原） |
| `src/magpie-engine.js` | `package.json:93` | 是（引擎包装器代码） |
| `src/magpie-models.js` | `package.json:94` | 是（模型目录桥） |
| `src/magpie-policy.js` | `package.json:95` | 是（策略过滤） |
| `vendor/magpie/LICENSE` | `package.json:362` | 是（许可证） |
| `vendor/magpie/NOTICE.md` | `package.json:363` | 是（第三方声明） |
| `src/plugin-platform/dist` | `package.json:364` | 是（含 optional workbench 的 bundled host） |
| `src/magpie/LICENSE.magpie` | `package.json:390` | 是（许可证） |
| `src/magpie/launcher-worker.mjs` | `package.json:391` | 是（旧 optional store 的启动辅助） |

白名单中没有：

- `vendor/magpie/bin`（引擎可执行文件）
- `src/engine-parts`（压缩分片）
- `vendor/magpie/engine.json`（载荷元数据）
- `vendor/magpie/engine-parts`（更老的分片目录）

因此，npm/DSH 插件安装得到的包目录不会出现这些路径。`scripts/pack-scoped-npm.mjs:14-20` 先执行 `npm pack --dry-run --json`，再只复制 `source.files` 到 staging，进一步证明 `files` 是最终 tarball 的权威清单。DSH 插件实际安装位置是 `<profile>/node_modules/dsh-our-free-model`（`src/updater.js:1106-1118`），同样只得到 tarball 内容。

### 2.2 3.2.13 发布清单

当前仓库有两个清单，必须区分：

- `feed/manifest.json` 是 3.1.2 的 bootstrap 过渡清单：`feed/manifest.json:2-6`，只有 4 个文件（`ofm-transition-0.gz`、`src/upgrade-files.js`、`package.json`、`index.js`），不含任何引擎载荷。
- `feed/released.json` 是 3.2.13 的完整发布记录：`feed/released.json:2`，共 496 个文件、25,601,524 字节；按 `path` 过滤 `engine-parts`、`vendor/magpie/bin`、`vendor/magpie/engine.json`，命中数为 0。
- `catalog/integrity.json` 与 `feed/released.json` 对齐：`catalog/integrity.json:2-4` 为 3.2.13、sha256、496 个文件；同样没有引擎载荷条目。
- `scripts/catalog-test.mjs:133-140` 明确说明：contributor 模式下 `feed/manifest.json` 是 bootstrap 时，完整发布清单取 `feed/released.json`。

3.2.13 清单里与 Magpie 相关的实际条目只有代码/许可证：

- `src/engine-payload.js`：`feed/released.json:1718`
- `src/magpie-engine.js`：`feed/released.json:1818`
- `src/magpie/launcher-worker.mjs`：`feed/released.json:1833`
- `src/magpie/LICENSE.magpie`：`feed/released.json:1838`
- `src/plugin-platform/dist/host.mjs`：`feed/released.json:2063`
- `vendor/magpie/LICENSE`：`feed/released.json:2443`
- `vendor/magpie/NOTICE.md`：`feed/released.json:2448`

### 2.3 桌面与独立服务 staging

- `scripts/pack-standalone.mjs:53-54` 把 `engine-payload`、`magpie-engine` 作为运行时代码加入 `sourceFiles`；没有把 `vendor/magpie/bin`、`src/engine-parts`、`vendor/magpie/engine.json` 加入。
- `scripts/pack-standalone.mjs:97-98` 只加入 `vendor/magpie/LICENSE` 与 `vendor/magpie/NOTICE.md`。
- `scripts/standaloneSourceFiles()`：`scripts/pack-standalone.mjs:148-169` 汇总 `sourceFiles`、Local Hub、平台 bundle、native bundle，不含引擎载荷。
- `scripts/prepare-desktop.mjs:34` 逐个复制 `standaloneSourceFiles()` 到桌面 `resources/service`，所以桌面安装包同样没有引擎载荷。
- `scripts/desktop-engine-resources-test.mjs:59` 直接断言：除 `LICENSE`/`NOTICE.md` 外，`vendor/magpie/*` 和 `src/engine-parts/*` 不得进入桌面 staging；`:62` 又断言许可证/NOTICE 必须存在。

### 2.4 源码检出与正式安装的差别

源码检出中仍有完整载荷，这是构建输入，不是发布内容：

| 路径 | 实测 |
|---|---|
| `src/engine-parts/win32-x64.000.part` … `.010.part` | 11 个文件，合计 44,158,442 字节 |
| `vendor/magpie/bin/magpie-win32-x64.exe` | 101,889,536 字节 |
| `vendor/magpie/engine.json` | 20,254 字节；`binaries.win32-x64.path` 在 `vendor/magpie/engine.json:30`，分片路径从 `:37-41` 开始 |

因此：

- **正式新安装：无二进制、无分片。**
- **源码检出/开发构建：有二进制、有分片；`createMagpieEngine` 会直接使用 `vendor/magpie/bin`，这是开发路径。**

### 2.5 随包发布的“下载入口”仍然存在

虽然载荷不在包里，下载管理器和入口仍在：

- `src/plugin-platform/dist/host.mjs:10282-10283` 定义 `https://github.com/yetone/magpie-releases` 与 `releases/latest`。
- `src/plugin-platform/dist/host.mjs:10794` 定义 `openWorkbenchDownload`。
- `src/plugin-platform/dist/host.mjs:11339-11359` 定义 `createOptionalWorkbench`，目录为 `dataDir/optional-magpie`。
- `src/magpie/product.mjs:26-47` 是同一逻辑的源码；`product.mjs:28` 明确 `path.join(dataDir, 'optional-magpie')`。
- `src/magpie/product.mjs:67-84` 的 `dispatch` 允许 `check`、`download`、`retry`。
- `src/magpie/index.mjs:76-126` 的 `check`/`download` 仍访问官方 GitHub release。
- `index.js:652` 和 `packages/standalone/service.mjs:541` 无条件创建 `optionalWorkbench`。
- `packages/standalone/management.mjs:1114-1123` 暴露 `/engine/optional` 与 `/engine/optional/:action`。
- 客户端 `client/src/60-pages/70-workspace.js:191` 读取 `/engine/optional`，`:352` 显示“检查”，`:368` 显示“下载/重试”。
- 独立服务 `packages/standalone/frontend/workspace.tsx:9-20` 无条件渲染同一个 `OptionalWorkbenchPanel`。

所以，当前新安装的实际体验是：**没有引擎，但工作台入口仍在，页面仍提供“检查更新/下载引擎”**。这正是需要收敛的部分。

## 3. 老用户的引擎可能在哪里

### 3.1 路径矩阵

| 路径 | 产生者/来源 | 升级会删吗 | 3.2.13 会读取吗 |
|---|---|---|---|
| `dataDir/engine-runtime/<sha256>[.exe]` | `src/engine-payload.js:58` 的 `materializeEngine` | 不会，`dataDir` 不在升级删除范围 | **不会**。只有包内 `entry?.compressed` 存在时才会调用 `materializeEngine`（`src/magpie-engine.js:627-629`） |
| `dataDir/native/engine-runtime/<sha256>.exe` | 旧集成把 `dataDir/native` 当作 engine 的 `dataDir`；`scripts/legacy-upgrade-test.mjs:166` 传 `path.join(installed.dataDir, 'native')`，`:170` 断言该路径 | 不会 | 不会（同上，且路径更深一层） |
| `dataDir/magpie/bin/magpie-<platform>-<arch>[.exe]` | 更老的“引擎放在 settings 旁”布局；新代码应兼容 | 不会 | 不会；基线只在 `dataDir/magpie` 下建 config/cache/data/state（`src/magpie-engine.js:556`），不读 bin |
| `dataDir/magpie/magpie-<platform>-<arch>[.exe]` | 同上，更老的扁平布局 | 不会 | 不会 |
| `dataDir/optional-magpie/` | `createOptionalWorkbench`：`src/magpie/product.mjs:28`；store 结构见 `src/magpie/store.mjs:37-42` | 不会 | **会**，但只在 `optionalWorkbench` 被创建时 |
| `pkgDir/vendor/magpie/bin/magpie-<target>[.exe]` | 旧包直接携带；`vendor/magpie/engine.json:30` 的 `path` 指向它 | 会 | 会（`src/magpie-engine.js:555` 直接拼 `vendor/bin`） |
| `pkgDir/src/engine-parts/*.part` | 旧包携带的压缩分片；`vendor/magpie/engine.json:37-41` | 会 | 会，但仅当 `engine.json` 仍有 `compressed` 时（`src/magpie-engine.js:627-629`） |
| `pkgDir/vendor/magpie/engine-parts/*.part` | 更老的分片目录；`src/upgrade-files.js:216` 明确列入 legacy | 会 | **不会**，`src/engine-payload.js:26` 只接受 `src/engine-parts/...` 路径 |
| `pkgDir/vendor/magpie/engine.json` | 旧包载荷元数据 | 会（新清单不含它，`obsoletePackageFiles` 会删） | 会；但升级后不存在 |

### 3.2 升级删除矩阵

升级写入/删除只发生在 `pkgDir`；`dataDir` 只用于 stage、rollback、状态文件：

- `src/updater.js:1330-1334`：`stageDir`、`backupDir`、`stateFile`、`cleanupFile`、`leaseFile` 都在 `dataDir`，但没有 `engine-runtime` 或 `optional-magpie`。
- `src/upgrade-files.js:843-857`：`installStagedFiles` 的删除集合是：
  - `obsoletePackageFiles(realPkgRoot, kept)`（新清单未保留的包内文件）
  - 加上 `listLegacyPayloadFiles(realPkgRoot)` 中不在新清单里的文件。
- `src/upgrade-files.js:871-897`：逐个 `fs.rmSync` 删除，删除失败（Windows 锁定）只记录 `retained`，不会回滚已删除项。
- `src/upgrade-files.js:216`：legacy 目录是 `vendor/magpie/bin`、`src/engine-parts`、`vendor/magpie/engine-parts`。
- `src/updater.js:154-155` 是同一份列表的副本。

备份/回滚并不保护引擎：

- `src/upgrade-files.js:418-427`：`listPackageFilesWithAllowlists` 在遍历时直接跳过 `LEGACY_PAYLOAD_DIRS`。
- `src/upgrade-files.js:517-529`：`backupPackage` 只复制 `packageSnapshot` 里的文件；引擎 bin/parts 不在其中。
- `src/upgrade-files.js:165-172`：`VENDOR_RUNTIME_FILES` 只包含 `vendor/magpie/engine.json`、`LICENSE`、`NOTICE.md`；备份会有 `engine.json`，但没有 bin/parts。
- `src/upgrade-files.js:619`：`rollback` 的快照过滤再次排除 `isLegacyPayload`。

结论：**包内引擎不会被备份，也不会被回滚恢复；`dataDir` 副本是唯一安全来源。**

### 3.3 升级器会不会在删除前把引擎落到 `dataDir`

不会。基线只有两处相关行为：

1. `index.js:1415` 的 `beforeInstall` 只调用 `magpieEngine.pauseForUpgrade()`，停止子进程、释放文件占用。
2. `src/magpie-engine.js:629` 的 `materializeEngine` 只在 `boot()` 发现包内 `entry?.compressed` 且 `vendor/bin` 不存在时，从分片还原到 `dataDir/engine-runtime`。

升级器 `src/updater.js` 没有调用 `materializeEngine`，也没有复制 `vendor/magpie/bin` 到 `dataDir`。`src/upgrade-files.js` 同样只操作包目录。

因此：

- 如果老用户曾经启动过引擎，且当时包内还有分片，`dataDir/engine-runtime/<sha>.exe` 可能已经存在；但 3.2.13 不会读取它。
- 如果老用户只通过 `vendor/magpie/bin` 直接运行、从未 materialize，升级会把唯一的二进制删掉。
- 如果老用户使用 optional store，`dataDir/optional-magpie` 不受影响，3.2.13 仍能通过管理器启动；这是当前唯一“升级后继续可用”的路径。

### 3.4 另一个删除窗口：updater 构造时的旧载荷迁移

`PluginUpdater` 构造函数在 `src/updater.js:1322` 调用 `retryDeferredCleanup({ migrate: true })`。这个调用发生在 `index.js` 创建 `magpieEngine` 之前（`index.js:560` 构造 updater，`index.js:651` 创建 engine）。

`retryDeferredCleanup` 的逻辑：

- 如果当前 `package.json#files` 仍声明 legacy 目录，`src/updater.js:1355-1357` 直接返回，不删。
- 如果 `files` 不声明，且 `migrate` 为真，`src/updater.js:1359-1361` 把 `listLegacyPayloadFiles` 的结果加入 cleanup，随后在 `:1372-1381` 删除。

所以，**包内还有引擎但 `package.json#files` 已经改成新白名单**（例如手工替换 package.json、半升级、或某些重装流程）时，引擎会在 engine 创建之前被删。任何保留方案必须在删除前检查/复制，不能只依赖“引擎启动时 materialize”。

## 4. 最小改动方案

### 4.1 不变量

1. 迁移和升级只读/写 `pkgDir` 与 `dataDir` 的明确子路径；**绝不自动删除 `dataDir` 下的 `engine-runtime`、`optional-magpie`、`magpie`**。
2. `dataDir` 里的引擎是唯一跨包升级的权威副本；包内载荷只是迁移来源。
3. 新安装：`retired=true`，没有引擎、没有下载入口、没有工作台工具页。
4. 老安装：`legacy=true`（dataDir 引擎）或 `optional=true`（旧 optional store）时，继续显示入口并允许启动/管理。
5. 删除前必须验证副本；验证失败时**中止升级**，保持包原样，而不是“删了再说”。
6. 首次从旧版升级的代码是旧版 updater；必须用桥接版解决时序，不能假设新代码会先运行。

### 4.2 新模块 `src/magpie-legacy.js`

建议新增只读/迁移模块，保持无网络、无下载、无删除：

```js
readLegacyRuntime(dataDir)
// 读 dataDir/magpie/runtime.json：
// { schemaVersion:1, platform, version, revision, sha256, savedAt }
// 只接受 64 位 sha256、平台匹配、字段类型正确；损坏返回 null。

findLegacyEngine(dataDir, platform = process.platform, arch = process.arch)
// 只读候选，返回 { path, sha256, version, revision, source } 或 null。
// 顺序：
// 1) runtime.sha256 指向 dataDir/engine-runtime/<sha>[.exe]
// 2) dataDir/engine-runtime/<64hex>[.exe]（按 mtime 降序）
// 3) dataDir/native/engine-runtime/<...>（旧嵌套 dataDir）
// 4) dataDir/magpie/bin/magpie-<platform>-<arch>[.exe]
// 5) dataDir/magpie/magpie-<platform>-<arch>[.exe]
// 只接受 lstat().isFile()（拒绝 symlink/junction），大小 <= 128 MiB。
// 文件名中的 64hex 或 runtime.sha256 作为 expectedSha；启动前再完整校验。

hasLegacyPackagePayload(pkgDir, platform, arch)
// 只做 stat，不读大文件：
// - engine.json 的 entry.path 存在且是普通文件；
// - 或 entry.compressed.parts 全部存在且是普通文件；
// - 或 vendor/magpie/bin/magpie-<target>[.exe] 存在。
// 用于 status/retired 判定，不触发复制。

hasLegacyOptionalWorkbench(dataDir)
// 只有 state.json 存在、format === 'ofm-magpie-store/1'、且至少一个
// versions/<id>/install.json 存在时才返回 true。
// state.json 缺失但 versions 非空时必须返回 false：不能打开 store，
// 因为 store.restore 会把“未出现在 state 中”的版本目录当作垃圾删除。

preserveLegacyEngine({ pkgDir, dataDir, platform, arch })
// async，迁移用，不删除 dataDir：
// - 读 pkgDir/vendor/magpie/engine.json；
// - entry.path 直接二进制：校验大小/sha256，复制到临时文件，fsync，rename 到
//   dataDir/engine-runtime/<sha>[.exe]；
// - entry.compressed：复用 engine-payload.materializeEngine（它已逐 part 校验、
//   校验压缩流和输出 sha256、原子 rename）；
// - engine.json 缺失但 vendor/magpie/bin 有二进制：计算 sha256 后落盘，
//   version/revision 置 null；
// - 目标已存在且 sha256 一致：直接复用；不一致：写新的 <sha>.exe，不覆盖旧文件；
// - 最后写 dataDir/magpie/runtime.json（原子写、0600、Windows ACL 收紧）；
// - 返回 { hadPayload, preserved, path, sha256, reason }。
```

路径安全：

- `entry.path` 必须匹配 `bin/magpie-<target>[.exe]`，不能含 `..` 或绝对路径。
- `compressed.parts[].path` 只允许 `src/engine-parts/...` 或 `vendor/magpie/engine-parts/...`；复用 `engine-payload.js` 的正则并扩展 legacy 目录。
- 目标目录 `dataDir/engine-runtime` 必须是普通目录，拒绝 symlink/junction；文件 mode `0o700`，Windows 用 `restrictPermissions`/`protectDirectory`。

### 4.3 `src/magpie-engine.js`

改动点：

```js
import { findLegacyEngine, hasLegacyPackagePayload, preserveLegacyEngine,
  readLegacyRuntime } from './magpie-legacy.js'

export function createMagpieEngine({ dataDir, logger, binary } = {}) {
  // metadata 仍从 vendor/magpie/engine.json 读取；新包没有该文件，metadata = {}
  const packaged = !binary && hasLegacyPackagePayload(pkgDir, target)
  const legacy = binary ? null : findLegacyEngine(dataDir)
  const retired = !binary && !packaged && !legacy
  let executable = binary ? path.resolve(binary) : legacy?.path ?? ''

  const status = () => ({
    state,
    available: !retired && (Boolean(executable) || packaged),
    retired,
    legacy: Boolean(legacy),
    version: metadata.version || legacy?.version || null,
    revision: metadata.revision || legacy?.revision || null,
    error,
  })

  const boot = async () => {
    if (retired) throw engineError('MAGPIE_ENGINE_RETIRED', 410)
    if (!legacy && packaged) {
      const preserved = await preserveLegacyEngine({ pkgDir, dataDir })
      if (!preserved.preserved) throw engineError('MAGPIE_ENGINE_PRESERVE_FAILED', 503)
      executable = preserved.path
    }
    if (!executable || !existsSync(executable)) throw engineError(/* 原有 503 文案 */)
    if (!binary) {
      // 用 legacy.sha256 或 runtime.sha256 校验完整 sha256；
      // 不一致抛 MAGPIE_ENGINE_CHECKSUM_MISMATCH，不 spawn。
    }
    // 其余 ownerLease、config、spawn、readiness 不变
  }
}
```

注意：

- `status.available` 是“有可用候选”而不是“已完整校验”。完整 sha256 校验放在 `boot()`，避免每次 `/engine/status` 读 100 MB。
- `status.legacy=true` 表示来自 `dataDir`；`status.retired=true` 只在“无显式 binary、无包内载荷、无 dataDir 引擎”时成立。
- `home = dataDir/magpie`、`ownerLease`、`pauseForUpgrade`、代理/策略逻辑不变。
- 删除 `hasEnginePayload`/`materializeEngine` 的普通路径调用；`materializeEngine` 只由 `preserveLegacyEngine` 调用。

### 4.4 `src/engine-payload.js`

建议保留该文件作为“旧分片迁移器”，不把它当作新安装的运行路径：

- `descriptor()` 的 part 路径正则从 `^src/engine-parts/...` 扩展为 `^(?:src/engine-parts|vendor/magpie/engine-parts)/...`，兼容旧目录。
- `materializeEngine` 继续负责：逐 part 校验、压缩流 sha256、输出大小/哈希、原子 rename、`dataDir/engine-runtime/<sha>.exe`。
- `hasEnginePayload` 可以保留给测试/开发，不再从 `createMagpieEngine.status` 调用。
- 新安装没有 `engine.json`/parts，所以该模块不会被触发；它不构成“内嵌引擎”，只是迁移代码。
- 如果要求二期彻底删除代码：在桥接版完成迁移窗口后删除 `engine-payload.js`，把解压逻辑移入 `magpie-legacy.js`，同时删除 `package.json:83` 和 `scripts/pack-standalone.mjs:53` 的条目。

### 4.5 `src/updater.js`：删除前复制

这是最关键的安全闸门。建议在 `applyLocked` 中、`beforeInstall` 之后、`retryDeferredCleanup`/swap 之前执行：

```js
if (typeof beforeInstall === 'function') await beforeInstall()
const preserved = await preserveLegacyEngine({
  pkgDir: pkgRoot,
  dataDir: this.deps.dataDir,
})
if (preserved.hadPayload && !preserved.preserved) {
  throw Object.assign(new Error('legacy engine could not be preserved before upgrade'),
    { code: 'UPDATE_ENGINE_PRESERVE_FAILED' })
}
this.retryDeferredCleanup({ force: true })
```

顺序理由：

1. `beforeInstall` 先暂停并停止 engine 子进程，释放 Windows 文件占用。
2. `preserveLegacyEngine` 校验并复制到 `dataDir`；失败则抛错，`updater.apply` 尚未 swap，包保持原样。
3. 只有 `installStagedFiles` 在 swap 阶段删除包内 legacy 载荷；`retryDeferredCleanup` 构造期不删。

同时给 `retryDeferredCleanup` 加保守闸门。这里不要用 `findLegacyEngine` 的“存在”作为删除依据：同步构造期无法廉价完成 100 MB sha256 校验，坏文件也可能被误判为可替代。最安全的做法是：**构造期和普通 cleanup 永不删除 legacy 载荷，只把它们留给 `installStagedFiles` 在 `preserveLegacyEngine` 成功之后删除。**

```js
const legacyFiles = Array.isArray(shipped) ? listLegacyPayloadFiles(realRoot) : []
if (legacyFiles.length > 0) {
  // 构造期没有 engine 实例可暂停，也不能先删唯一来源。
  // 这些文件只允许在 applyLocked 的 preserve 成功后由 installStagedFiles 删除。
  this.deps.log?.('our-free-model: legacy engine payload retained until the next verified upgrade')
  entries = entries.filter(entry => !isLegacyPayload(entry.path))
}
// 不再把 legacyFiles 加入 entries；installStagedFiles 负责最终删除。
```

这样即使 `PluginUpdater` 构造早于 `createMagpieEngine`，也不会在复制前删掉唯一载荷；代价是包内旧载荷可能多留一个版本周期，但这是可接受的磁盘成本。

`src/upgrade-files.js` 本身不需要改变删除逻辑：`installStagedFiles` 仍负责在 swap 时删除 legacy 文件；安全保证由调用方在删除前完成迁移。若希望更防御，可以在 `installStagedFiles` 增加可选的 `dataDir` 参数，在删除前再次调用 `preserveLegacyEngine` 并失败即抛；但最小改动可先放在 `updater.applyLocked`。

### 4.6 `index.js`

#### 4.6.1 创建与关闭

- 引入 `hasLegacyOptionalWorkbench`。
- `index.js:652` 改为：

```js
const optionalWorkbench = hasLegacyOptionalWorkbench(dataDir)
  ? createOptionalWorkbench({ dataDir, logger, managerOptions: { timeoutMs: 600000 } })
  : undefined
```

- `index.js:656-660` 的 `magpieModels` 改为 `magpieEngine.status().retired ? undefined : createMagpieModels(...)`；旧包载荷存在时 `retired=false`，仍会创建。
- `index.js:2050` 改 `magpieModels?.close()`；`index.js:2057` 改 `optionalWorkbench?.close()`。
- `index.js:1442` 升级后的 `magpieModels.refresh()` 改 `magpieModels?.refresh()`。

#### 4.6.2 自动恢复

`index.js:2062` 改为：

```js
if (!optionalWorkbench && settings.get().magpieEnabled === true
  && !magpieEngine.status().retired) { ... }
```

老用户 `magpieEnabled=true` 且 dataDir 有引擎时继续自动启动；新安装不会因为残留设置而反复报错。

#### 4.6.3 `/summary`

`buildSummary()`（`index.js:3597-3689`）增加：

```js
const engine = deps.magpieEngine?.status?.() ?? {
  state: 'unavailable', available: false, retired: true, legacy: false,
}
// return { ...,
//   engine: {
//     ...engine,
//     optional: Boolean(deps.optionalWorkbench),
//     entry: Boolean(engine.available || deps.optionalWorkbench),
//     download: false,
//   },
// }
```

`entry` 是 UI 唯一应该使用的“是否显示工作台”判断；不要用 `!retired`，因为旧 optional store 的 `retired` 可能为 true，但 `optional` 为 true。

#### 4.6.4 路由

当前 `index.js:2479-2519` 的分支需要加统一判断：

```js
const status = deps.magpieEngine?.status?.()
const engineEntry = Boolean(status && (!status.retired || deps.optionalWorkbench))
```

- `GET /engine/optional` / `POST /engine/optional/:action`：
  - 无 `optionalWorkbench`：`410 { error: 'MAGPIE_ENGINE_RETIRED' }`。
  - 有 `optionalWorkbench`：允许 `enable`、`disable`、`rollback`、`remove`、`cancel`；
    `check`、`download`、`retry` 返回 `410 { error: 'MAGPIE_DOWNLOAD_RETIRED' }`。
- `GET /engine/status`：始终 `200`，返回 `retired/legacy/optional`；无 engine 时 `{state:'stopped',available:false,retired:true}`。
- `POST /engine/start`：
  - 有 optional store：`enable`（原有逻辑）。
  - 无 optional 且 `!engineEntry`：`410 MAGPIE_ENGINE_RETIRED`。
  - 否则 `magpieEngine.start()`。
- `POST /engine/refresh`：
  - 有 optional store：snapshot。
  - 无 optional 且 `!engineEntry`：`200 { ok:true, retired:true }`，避免旧 UI 轮询报错。
  - 否则刷新模型。
- `GET /engine/ui`：
  - `!engineEntry`：`410 MAGPIE_ENGINE_RETIRED`。
  - 有 optional store：`withConnection` 代理。
  - 有 legacy engine：本地代理。
- `pluginAsset` 的 503 分支（`index.js:2466`）在 retired 时改 410。
- 错误处理（`index.js:3252-3257`）不要把这些 410 送进 `workbenchHttpFailure`（它目前只白名单 400/401/403/404/413/429/499/503，410 会变 500）；在分支内直接 `send(410, ...)`，或把 410 加入映射并重建 `host.mjs`。

### 4.7 `packages/standalone/service.mjs`

与插件侧保持一致：

- `service.mjs:541` 改为按 `hasLegacyOptionalWorkbench(dataDir)` 条件创建。
- `service.mjs:545-549` 的 `magpieModels` 按 `retired` 可选创建。
- `service.mjs:814` 自动恢复加 `!retired`。
- `service.mjs:756` 的 `capabilities.modelWorkspace` 改为动态：

```js
modelWorkspace: Boolean(magpieEngine && (!magpieEngine.status().retired || optionalWorkbench))
```

- 关闭路径 `service.mjs:902-903` 已有 `?.`，不需要改。
- `createManagement` 的 `info()`/`summary` 增加 `engine` 字段；见下。

### 4.8 `packages/standalone/management.mjs`

- `createManagement` 的 `summary`（`management.mjs:622-650`）增加：

```js
const engine = magpieEngine?.status?.() ?? {
  state: 'unavailable', available: false, retired: true, legacy: false,
}
// engine: { ...engine, optional: Boolean(optionalWorkbench),
//           entry: Boolean(engine.available || optionalWorkbench), download: false }
```

- 路由 `management.mjs:1114-1160` 与 `index.js` 使用同样的 `engineEntry` 判断和 410 语义。
- 错误处理 `management.mjs:1509-1512` 对 retired/optional 路由直接返回 410，不交给 `workbenchHttpFailure`。
- `management.mjs:1142` 的 `/engine/ui` 检查保持：有 optional store 时允许代理；无 store 且 engine 未 ready 时，若 retired 返回 410，否则 503。

### 4.9 客户端 UI

#### DSH/插件客户端

- `client/src/60-pages/70-workspace.js:145` 的 `OptionalWorkbenchPanel` 增加 `entry`/`allowDownload` 输入，或在 `ModelWorkspace` 外层判断。
- `:191` 的 `request('/engine/optional')` 只有在 `entry !== false` 时才发；新安装不请求、不显示错误。
- 删除/隐藏下载入口：
  - `:352` 的“检查”按钮；
  - `:360-370` 的 plan/下载/重试区域；
  - `:368` 的下载按钮。
- 保留旧 store 的生命周期操作：启用、禁用、回滚、移除（移除仍由用户显式确认，`purgeData` 不由迁移自动调用）。
- `ModelWorkspace`（`:414-416`）：

```js
const engine = summary?.data?.engine
if (engine && engine.entry === false) return null
return h(OptionalWorkbenchPanel, { t, summary, entry: engine?.entry !== false })
```

- `WorkspacePage`（`:418-443`）的 sections 过滤：

```js
const sections = [['tools', t('engine.tools')], ['accounts', t('sub.title')]]
  .filter(([id]) => id !== 'tools' || summary?.data?.engine?.entry !== false)
```

  如果 `section === 'tools'` 但 tools 被隐藏，默认切到 `accounts`，避免空白页。
- `client/src/60-pages/71-shell.js:8` 的 `TABS` 仍保留 `workspace`，因为 `accounts`（订阅）还在；不要为了隐藏工具页把订阅入口一起删掉。`:120` 的计数和 `:550` 的路由保持不变。

#### 独立服务前端

- `packages/standalone/frontend/workspace.tsx:9-20` 接收 `summary`；当 `summary.engine?.entry === false` 时返回 `null` 或一句“本版本不再内置模型工作台”，不要挂载 `OptionalWorkbenchPanel`。
- `packages/standalone/frontend/components/shell.tsx:115` 的 `workspace` 导航项按 `summary?.engine?.entry !== false` 过滤；`:315` 的 `shownPages` 和 `:331` 的渲染都要过滤，否则命令面板/键盘导航仍能进入空页。
- `packages/standalone/frontend/types.ts:254-262` 的 `Summary` 增加：

```ts
engine?: {
  state?: string
  available?: boolean
  retired?: boolean
  legacy?: boolean
  optional?: boolean
  entry?: boolean
  download?: boolean
  version?: string | null
  revision?: string | null
  error?: string | null
}
```

- `packages/standalone/frontend/runtime/pages.ts:28` 的懒加载映射可保留；是否进入由导航/页面自身判断。

### 4.10 打包与发布

- `package.json` 增加 `"src/magpie-legacy.js"`（靠近 `src/magpie-engine.js`）。如果保留 `engine-payload.js`，两者都要在 `files` 中；`src/magpie-legacy.js` 是 `index.js`/`magpie-engine.js`/`updater.js` 的运行时依赖，漏掉会让新安装启动即 `ERR_MODULE_NOT_FOUND`。
- `scripts/pack-standalone.mjs` 的 `sourceFiles` 增加 `'magpie-legacy'`；桌面 staging 通过 `standaloneSourceFiles` 自动获得。
- `scripts/build-manifest.mjs` 不需要改代码；它按 `package.json#files` 生成。但必须重新生成/发布 `feed/released.json` 与 `catalog/integrity.json`，并跑 `manifest:check`。
- `feed/released.json`/`catalog/integrity.json` 必须出现 `src/magpie-legacy.js`，且继续不出现 `engine-parts`/`vendor/magpie/bin`/`vendor/magpie/engine.json`。
- `scripts/desktop-engine-resources-test.mjs:59` 的排除断言保留；增加 `magpie-legacy.js` 存在断言。
- `scripts/pack-scoped-npm.mjs` 不需要改；用 `npm pack --dry-run --json` 验证最终文件列表。
- `src/engine-parts`、`vendor/magpie/bin`、`vendor/magpie/engine.json` 可以继续留在 Git 源码树作为构建输入；只要发布 `files`/manifest/staging 排除它们，正式安装就没有载荷。
- 桥接版若要把载荷放进 updater 清单，优先放 `vendor/magpie/engine.json` + `src/engine-parts`（每个 part 4 MiB，符合 `src/updater.js:151-153` 的 4 MiB/512 文件预算）；`vendor/magpie/bin/magpie-win32-x64.exe` 约 97 MiB，虽然 `src/updater.js:255` 对 `ENGINE_BINARY` 有 128 MiB 特例，但 `scripts/build-manifest.mjs:164` 仍按 4 MiB 拒绝，不能直接把 bin 放进桥接清单而不改构建器。桌面/npm 包可以带 bin，插件升级链以 parts 为准。

## 5. 必须改 / 可保留 / 仅测试

### 5.1 必须改

| 文件 | 函数/路由/入口 | 改动 |
|---|---|---|
| `src/magpie-legacy.js`（新增） | `readLegacyRuntime`、`findLegacyEngine`、`hasLegacyPackagePayload`、`hasLegacyOptionalWorkbench`、`preserveLegacyEngine` | 只读发现 + 迁移复制 + 校验；绝不删除 dataDir |
| `src/magpie-engine.js` | `createMagpieEngine`、`status`、`boot`、`start` | 从 dataDir 发现 legacy；`retired`/`legacy` 状态；启动前 sha256 校验；410 |
| `src/engine-payload.js` | `descriptor`、`materializeEngine` | 扩展 legacy part 目录；只作为迁移器；不进入新装运行路径 |
| `src/updater.js` | `applyLocked`、`retryDeferredCleanup` | 删除前 `preserveLegacyEngine`；失败中止；构造期保守闸门 |
| `src/upgrade-files.js` | `installStagedFiles`、`backupPackage`、`rollback` | 首期可保留：删除逻辑不变，由 `updater.applyLocked` 先迁移；若要在删除点加二道闸门，再改 `installStagedFiles` 接收 `dataDir` 并二次 preserve |
| `index.js` | `createMagpieEngine`/`createOptionalWorkbench` 接线、`buildSummary`、`/engine/*` | optional 仅旧 store；`engine.entry`；410/404；下载动作 410；关闭可选链；`beforeInstall` 仍只暂停，迁移放在 updater |
| `packages/standalone/service.mjs` | engine/optional 接线、`capabilities.modelWorkspace`、自动恢复 | 同插件侧 |
| `packages/standalone/management.mjs` | `summary`、`/engine/optional`、`/engine/status`、`/engine/start`、`/engine/refresh`、`/engine/ui` | 同插件侧；410 映射 |
| `client/src/60-pages/70-workspace.js` | `OptionalWorkbenchPanel`、`ModelWorkspace`、`WorkspacePage` | 新装不请求/不显示工具页；移除下载控件；旧 store 保留生命周期 |
| `client/src/60-pages/71-shell.js` | `TABS`、`tabGroups`、`workspace` 路由 | 保留 workspace 作为订阅入口；tools 隐藏后默认 accounts |
| `packages/standalone/frontend/workspace.tsx` | `Workspace` | 按 `summary.engine.entry` 挂载/隐藏 |
| `packages/standalone/frontend/components/shell.tsx` | `CORE_NAVIGATION`/`shownPages`/渲染 | 新装过滤 workspace 导航项 |
| `packages/standalone/frontend/types.ts` | `Summary` | 增加 `engine` 字段 |
| `package.json` | `files` | 加入 `src/magpie-legacy.js` |
| `scripts/pack-standalone.mjs` | `sourceFiles` | 加入 `magpie-legacy` |
| `feed/released.json`、`catalog/integrity.json` | 发布记录 | 重新生成/同步，含 legacy 模块，不含载荷 |

### 5.2 可保留

| 文件/目录 | 原因 |
|---|---|
| `src/magpie/product.mjs`、`index.mjs`、`store.mjs`、`source.mjs` | 旧 optional store 的 lifecycle/inspect/enable/rollback 仍需要；但 `check/download/retry` 不再暴露 |
| `src/plugin-platform/dist/host.mjs` | 生成物，内含 optional manager；路由层收窄即可；若二期删下载实现，必须由生成器重建 |
| `src/magpie/LICENSE.magpie`、`vendor/magpie/LICENSE`、`vendor/magpie/NOTICE.md` | 许可证/第三方声明，必须保留 |
| `src/magpie/launcher-worker.mjs`、`src/plugin-platform/dist/magpie-posix.mjs` | 旧 optional store 的启动器依赖 |
| `src/engine-parts/`、`vendor/magpie/bin/`、`vendor/magpie/engine.json` | 源码构建输入；发布排除即可，不建议在迁移窗口内删除 Git 文件 |
| `src/engine-payload.js` | 迁移器；二期可删除 |
| `src/magpie/source.mjs` 的 `LATEST_URL`/下载实现 | 旧 store 的 plan 校验仍需要；只移除入口，不必立刻删代码 |

### 5.3 仅测试

| 文件 | 用途 |
|---|---|
| `scripts/magpie-legacy-test.mjs`（新增） | 直接 bin/分片/损坏/缺 engine.json/symlink/路径穿越/幂等/权限 |
| `scripts/updater-test.mjs` | `retryDeferredCleanup` 保守闸门、删除前复制、失败中止、source checkout |
| `scripts/legacy-upgrade-test.mjs` | 桥接版→cut 版真实升级；dataDir 引擎保留并启动 |
| `scripts/workbench-management-test.mjs` | 新装 retired/410；旧 embedded/optional 入口；下载 410 |
| `scripts/optional-workbench-routes-test.mjs` | `/engine/optional/*` 下载动作 410；lifecycle 仍可用 |
| `scripts/optional-workbench-ui-test.mjs` | 新装无工具页/无下载；旧 store 有版本列表 |
| `scripts/client-async-locale-test.mjs` | 新装不请求 `/engine/optional`；旧装请求一次 |
| `scripts/magpie-engine-test.mjs` | retired 410、legacy 启动、校验失败、optional 代理 |
| `scripts/desktop-engine-resources-test.mjs` | staging 排除载荷、包含 legacy 模块 |
| `scripts/standalone-package-test.mjs`、`scripts/release-package-test.mjs` | npm/独立包/发布包无载荷 |
| `scripts/standalone-nav-test.mjs`、`scripts/standalone-react-ui-test.mjs`、`scripts/standalone-frontend-test.mjs` | 新装隐藏 workspace，旧装显示 |
| `scripts/catalog-test.mjs`、`scripts/manifest` 相关 | 3.2.13/后续清单无载荷，integrity 对齐 |
| `scripts/updater-windows-test.mjs` | Windows 锁定/legacy payload 清理路径 |

## 6. 分阶段实施

### 阶段 0：基线红测（只读/测试）

- 固化 3.2.13 事实：`package.json#files`、`feed/released.json`、`catalog/integrity.json`、桌面 staging 都不含引擎载荷。
- 新增失败测试：
  - 新装 `/engine/status` 应为 retired、`/engine/optional` 不应提供下载；
  - dataDir 已有 `engine-runtime` 时，当前 `createMagpieEngine` 不识别（预期红）；
  - 旧包带 `vendor/magpie/bin`，升级后包内删除且 dataDir 没有副本（预期红）。
- 退出条件：红测能复现“新装仍有下载入口”和“老装 dataDir 引擎不被读取”。

### 阶段 1：桥接版（仍带载荷，先落地）

- 新增 `src/magpie-legacy.js`、`preserveLegacyEngine`、`findLegacyEngine`。
- `src/updater.js` 加删除前复制和构造期保守闸门；`src/magpie-engine.js` 加 dataDir 发现。
- 桥接版**仍然在 `package.json#files` 中保留** `src/engine-parts`、`vendor/magpie/engine.json`（旧分片是插件升级链的关键）；`vendor/magpie/bin` 可按桌面/npm 打包需要保留，但不要把它塞进 4 MiB/文件的 updater 清单而不改 `scripts/build-manifest.mjs:164`。
- 桥接版启动时主动 `preserveLegacyEngine`：即使用户从未点“启动工作台”，`dataDir/engine-runtime` 也已有副本。
- 桥接版可以先隐藏下载 UI/路由，但必须保留旧 optional store 的 enable/rollback。
- 退出条件：从旧版升级到桥接版后，`dataDir/engine-runtime` 有校验通过的二进制；旧 optional store 仍可启动；新装（桥接版）仍能工作（此时仍有载荷，属于过渡态）。

### 阶段 2：cut 版（新装无载荷）

- 从 `package.json#files`、发布清单、桌面 staging 中移除 `vendor/magpie/bin`、`src/engine-parts`、`vendor/magpie/engine-parts`、`vendor/magpie/engine.json`。
- `createMagpieEngine` 只从 dataDir 发现 legacy；新装 `retired=true`。
- 路由/UI 按第 4 节收窄：新装无 `/engine/optional` 下载、无 `/engine/start`、无 `/engine/ui`、无工具页。
- 旧 optional store 仍可读/启动；下载动作 410。
- 退出条件：新装所有入口无引擎/下载；桥接版升级到 cut 版后引擎仍从 dataDir 启动；dataDir 哨兵文件不变。

### 阶段 3：清理与硬化

- 删除或隔离 `engine-payload.js` 的普通路径（保留迁移器或迁入 `magpie-legacy.js`）。
- 从 `src/magpie/product.mjs` 的 `fields` 移除 `check/download/retry`；删除 `src/magpie/index.mjs` 的下载实现（若确认旧 store 不需要更新）。
- 重建 `src/plugin-platform/dist/host.mjs`、`client.js`、`packages/standalone/web/**`。
- 增加 optional store 的“缺失 state.json 不删除 versions”防护。
- 退出条件：代码层面也没有可达的下载动作；生成物由生成器重建并通过 `--check`。

## 7. 测试清单

### 7.1 单元

- `findLegacyEngine`：
  - `dataDir/engine-runtime/<sha>.exe` 正常；
  - `dataDir/native/engine-runtime/<sha>.exe` 旧嵌套；
  - `dataDir/magpie/bin/magpie-<target>.exe` 旧私有布局；
  - runtime.sha256 指向不存在文件时回退扫描；
  - symlink、目录、超大文件、错误后缀、平台不匹配全部拒绝。
- `readLegacyRuntime`：缺字段、坏 JSON、错误 sha、平台不匹配返回 null。
- `hasLegacyPackagePayload`：direct bin、compressed parts、缺 engine.json 的 fallback、坏 metadata。
- `preserveLegacyEngine`：
  - direct bin 校验并复制；
  - parts 逐块校验、压缩流校验、输出校验；
  - 目标已存在且一致时幂等；
  - 目标损坏时修复/新文件，不覆盖旧版本；
  - 路径穿越 `../`、绝对路径、symlink part 拒绝；
  - 权限 0600/0700；Windows ACL 收紧；
  - 磁盘不足/锁定返回 `preserved=false`，不删除源。
- `hasLegacyOptionalWorkbench`：
  - 正常 store 返回 true；
  - `state.json` 缺失但 versions 存在返回 false，且不打开 store；
  - `state.json` 损坏/format 不支持返回 false，不删除。

### 7.2 升级器集成

- 旧包 `package.json#files` 声明 legacy 目录，升级到新清单：`installStagedFiles` 删除包内载荷前，`dataDir` 已有校验通过的副本。
- 旧包 `package.json#files` 不声明 legacy 目录，但文件存在：构造期 `retryDeferredCleanup` 不删除；boot/`beforeInstall` 完成迁移后才允许清理。
- `preserveLegacyEngine` 失败（坏 part/权限/锁定/ENOSPC）：`updater.apply` 抛 `UPDATE_ENGINE_PRESERVE_FAILED`，包未 swap，原文件仍在。
- source checkout（`.git` 目录或文件）：`listLegacyPayloadFiles` 跳过，不删除开发用载荷。
- backup/rollback：备份不含 bin/parts；回滚后 dataDir 引擎仍可启动；不要求回滚恢复包内引擎。
- 并发：两个 updater 实例/两个进程，同一 dataDir 下 preserve 原子；不产生半文件。

### 7.3 引擎与路由

- 新装：`status.retired=true, available=false, legacy=false`；`/engine/start` 410；`/engine/ui` 410；`/engine/optional` 410；`/engine/refresh` 200 `{ok:true,retired:true}`；无工具页。
- 旧 embedded：`status.legacy=true, available=true`；启动成功；`/engine/ui` 代理；`/engine/optional` 410（无 store）；无下载。
- 旧 optional：`status.retired=true, optional=true`；`/engine/optional` 200；`enable`/`disable`/`rollback` 可用；`check/download/retry` 410；`/engine/ui` 通过 `withConnection` 代理。
- 损坏的 legacy 二进制：`boot()` 校验失败 503 `MAGPIE_ENGINE_CHECKSUM_MISMATCH`；不 spawn；UI 显示错误，不显示下载。
- 认证：所有 `/engine/*` 仍先走 owner/session 检查；410 不泄露路径或凭据。

### 7.4 打包与发布

- `npm pack --dry-run --json`：无 `vendor/magpie/bin`、`src/engine-parts`、`vendor/magpie/engine.json`；有 `src/magpie-legacy.js`、`src/magpie-engine.js`、许可证。
- `standaloneSourceFiles()`：同上；桌面 staging 无载荷；`desktop-engine-resources-test` 通过。
- `feed/released.json`/`catalog/integrity.json`：496/后续文件数一致；无载荷；有 `src/magpie-legacy.js`；`manifest:check` 通过。
- `release-package-test` 的 disallowed path 规则扩展到 `vendor/magpie/bin`、`vendor/magpie/engine.json`。

### 7.5 UI

- DSH 客户端新装：`workspace` 页只剩 `accounts`，无 `tools` 标签、无“检查/下载”、不发 `/engine/optional`。
- DSH 客户端旧 embedded/optional：`tools` 显示；版本列表可见；无下载按钮；enable/rollback/remove 可用。
- 独立服务新装：侧栏无 `workspace`；直接 URL 访问显示空/提示，不请求 engine。
- 独立服务旧装：侧栏显示 `workspace`；旧 optional store 版本列表正常。
- 缓存旧 `client.js` 请求 `/engine/optional`：返回 410 `MAGPIE_ENGINE_RETIRED`，不是 500，也不是下载。

### 7.6 Windows 手工验收

- 从 3.2.x（包内引擎）升级到桥接版，再升级到 cut 版；升级前后 `dataDir` 下 settings、optional store、`engine-runtime` 哨兵均不变。
- 在引擎运行中触发升级：`pauseForUpgrade` 停止子进程后复制成功；Windows 不报 EBUSY/EPERM。
- 在引擎未启动、只有包内 `vendor/magpie/bin` 的情况下升级：桥接版能复制，cut 版能启动。
- 在 `dataDir/engine-runtime` 文件被安全软件短暂锁定时：升级中止并保留包；重试后成功。
- 断网升级：不访问 GitHub；只使用包内载荷或 dataDir 副本。

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| **首次升级时序**：旧版 updater 先运行，新代码尚未加载 | 旧版直接升级到 cut 版会在新代码能 preserve 前删掉包内引擎 | 必须先发桥接版（仍带载荷、带 preserve）；桥接版启动即落地 dataDir；cut 版只在桥接版 adoption 后发布。直接跳过桥接版的用户只能保证已 materialize 到 dataDir 的情况 |
| **updater 构造期清理** | `retryDeferredCleanup({migrate:true})` 在 engine 创建前运行；files 不声明 legacy 时会删载荷 | 构造期/普通 cleanup 一律不删 legacy 载荷；只允许 `installStagedFiles` 在 `applyLocked` 的 preserve 成功后删除；`applyLocked` 删除前再 preserve |
| **Windows 文件占用** | 运行中的 exe、杀软、rename 覆盖导致 EBUSY/EPERM | `beforeInstall` 先 `pauseForUpgrade`；复制用临时文件 + fsync + rename；对 EBUSY/EPERM 重试；仍失败则中止升级，不删除 |
| **校验和** | 旧 `engine.json` 可能损坏/被篡改；`runtime.json` 只是提示 | direct bin 校验 `entry.sha256`；parts 逐块 + 压缩流 + 输出校验；启动前对候选完整 sha256；不一致拒绝 spawn |
| **optional store 版本** | 旧 `state.json` 格式/plan 格式不兼容；缺失 state 时 `store.restore` 会删除未登记 versions | `hasLegacyOptionalWorkbench` 要求 state 有效；`store.restore` 在 state 缺失且 versions 非空时 fail closed；未知 versions 不自动删除（至少移到 orphaned/保留） |
| **权限** | dataDir 继承宽松 ACL；复制出的 exe 可被其他用户替换 | 目录 0700、文件 0700/0600；Windows 用 `restrictPermissions`/`protectDirectory`；拒绝 symlink/junction；不跟随重定向目录 |
| **回滚** | 备份/回滚明确排除 legacy 载荷；包回滚不恢复引擎 | 删除前把引擎复制到 dataDir；preserve 失败即中止升级；文档明确“回滚恢复代码，不恢复包内引擎，dataDir 副本是恢复源” |
| **磁盘空间** | 复制 100 MB 可能 ENOSPC | 复制前检查可用空间（可选）；ENOSPC 时 `preserved=false`，升级中止；不删除源 |
| **路径穿越/链接** | 旧 engine.json 的 `path`/parts 可指向包外 | 只允许固定相对路径；`lstat.isFile()` 拒绝 symlink；`realpath` 校验父目录；part 正则白名单 |
| **状态误报** | `available=true` 但文件损坏，用户点启动才失败 | `boot()` 强制校验并返回固定错误码；UI 显示错误而非下载；可增加 `verified` 字段但不要用 `existsSync` 当安全结论 |
| **残留 `magpieEnabled`** | 新装设置仍为 true，启动时报错/日志噪音 | 自动恢复条件加 `!retired`；不删除用户设置，只忽略 |
| **旧客户端缓存** | 旧 `client.js` 仍请求 `/engine/optional/*` | 路由返回 410 固定 code；新 UI 不挂载；必要时加缓存版本参数/构建号 |
| **并发进程** | 两个 host 共用 dataDir，同时 preserve/upgrade | dataDir 升级锁已有；preserve 使用唯一临时文件 + rename；目标存在时校验后复用；不删除他人文件 |
| **“绝不删除 dataDir”与 optional remove** | 用户显式 remove/purge 会删除 store | 迁移/升级路径永不调用 remove；UI 的 remove 保留二次确认；文档写清“自动迁移不删，用户操作除外” |

## 9. 验收标准

### 新安装

- `package.json`/`feed/released.json`/`catalog/integrity.json`/桌面 staging/npm tarball 都没有 `vendor/magpie/bin`、`src/engine-parts`、`vendor/magpie/engine-parts`、`vendor/magpie/engine.json`。
- `/engine/status` 返回 `retired=true, available=false, legacy=false`。
- `/engine/optional`、`/engine/start`、`/engine/ui` 返回 410 `MAGPIE_ENGINE_RETIRED`；`/engine/refresh` 返回 `{ok:true,retired:true}`。
- DSH 客户端 `workspace` 页没有 `tools` 标签、没有检查/下载按钮、不请求 `/engine/optional`；独立服务侧栏没有 `workspace`。

### 老安装（包内引擎）

- 桥接版启动后 `dataDir/engine-runtime/<sha>.exe` 存在且 sha256 正确；`dataDir/magpie/runtime.json` 存在。
- cut 版启动时 `status.legacy=true, available=true`，引擎能启动，`/engine/ui` 可用。
- 升级后包内 `vendor/magpie/bin`/`src/engine-parts` 已删除，但 `dataDir` 引擎、settings、optional store 全部保留。

### 老安装（optional store）

- `hasLegacyOptionalWorkbench(dataDir)=true`；`/engine/optional` 200；`enable`/`disable`/`rollback` 可用；`/engine/ui` 通过 connection 代理。
- `check`/`download`/`retry` 返回 410；UI 不显示下载按钮。
- store 的 `versions`、`data`、`state.json` 在升级前后字节不变（除用户显式操作）。

### 升级安全

- 任意 preserve 失败都不会 swap；原包文件完整。
- `dataDir` 哨兵文件（settings、`optional-magpie`、`engine-runtime` 其他版本）在升级后全部存在。
- 断网升级不触发 GitHub 请求；不使用新下载。
