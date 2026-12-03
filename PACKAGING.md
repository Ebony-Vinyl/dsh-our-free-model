# Our Free Model · 本地服务与桌面打包指南

## 产品入口

| 入口 | 用途 | 用户运行依赖 |
| --- | --- | --- |
| DSH 插件 | 在 DSH 内提供渠道与管理面板 | DSH；按 README 的插件安装说明安装 |
| 独立本地服务 | 脱离 DSH，通过浏览器管理并提供 API | Node.js 22.19+ 或 24+ |
| Windows 桌面壳 | 启动同一套独立服务，通过 Tauri 窗口管理 | WebView2；安装包包含 Node，无需另装 Node 或 Rust |

插件与独立服务分别有自己的入口。桌面壳是独立服务的另一种启动方式，复用现有渠道、管理 API 与前端，不把独立服务合并为 DSH 插件。

当前桌面代码用于开发和验证，构建安装包不等于发布正式 release。

## 独立服务

在仓库根目录执行：

```powershell
npm ci
npm --prefix packages/standalone ci
node scripts/build-standalone-ui.mjs
node packages/standalone/cli.mjs
```

使用终端输出的完整管理链接登录。默认尝试 18900，端口冲突时会选择其他可用端口；不要写死浏览器地址。DSH 插件请使用 README 的安装流程，不能只复制三个入口文件代替完整插件包。

## Windows 桌面构建

构建机需要：

- Windows 与对应架构的 Node.js 22.19+ 或 24+。
- Rust 的 Windows MSVC 工具链，以及 Visual Studio Build Tools 的 C++ 构建工具和 Windows SDK。使用支持当前 Cargo.lock 的工具链；Cargo.toml 的 rust-version 仅为本包声明，不代表全部锁定依赖的最低版本。
- 首次构建需要网络下载 Cargo 依赖、NSIS/WebView2 打包组件与当前 Node 版本的完整 LICENSE。

在仓库根目录执行：

```powershell
npm ci
npm --prefix packages/standalone ci
node scripts/build-standalone-ui.mjs
npm --prefix packages/desktop ci --ignore-scripts
# 指定已安装的 MSVC 工具链，避免默认 GNU 工具链缺少链接工具。
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-msvc'
npm --prefix packages/desktop run build
```

工具链名称须对应本机已安装版本，也可以使用 `rustup toolchain install stable-x86_64-pc-windows-msvc` 安装。开发预览使用 `npm --prefix packages/desktop run dev`。

构建钩子运行 `scripts/prepare-desktop.mjs`，将当前 Node 可执行文件和完整许可证、后端核心、独立服务、前端、渠道模块及 WASM 复制到固定生成目录。前端源码变动后应先运行上面的前端构建命令。离线环境可以设置 `OFM_DESKTOP_NODE_LICENSE` 为同一 Node 版本的完整官方 LICENSE 路径；许可证缓存命中时无需再次下载。

Tauri 将资源明确安装到 `service/` 和 `runtime/`。只复制 `ofm-desktop.exe` 无法跨电脑运行，应分发并安装完整 NSIS 包。用户需要 WebView2；Tauri 默认安装流程可引导安装缺失的运行时，离线机器需提前准备。

默认产物位置：

```text
packages/desktop/src-tauri/target/release/ofm-desktop.exe
packages/desktop/src-tauri/target/release/bundle/nsis/*-setup.exe
```

`resources/`、Node 许可证缓存、`target/`、`dist/` 都是生成产物，不提交到 Git。最终分发目录可单独整理到 `dist/`，无需改变 Tauri 默认输出目录。

## 启动、登录与退出

- 桌面壳从自己的 stdout 管道接收后端握手，使用实际端口及一次性登录入口，不通过探测固定端口判断服务身份。
- 默认数据目录为用户主目录下的 `.our-free-model`，可用 `OFM_HOME` 覆盖。不会覆盖已有配置或迁移用户数据。
- 如果同一数据目录已经运行独立服务，会显示占用错误，不接管其他服务、不删除它的锁；先停止原服务或选择另一个目录。
- 关闭面板隐藏到托盘；托盘菜单“退出”正常关闭自有服务并释放锁。启动期间退出也会清理自己的子进程。
- 安装和卸载钩子不会按端口强杀进程，不删除账号、配置和数据。升级或卸载前请先从托盘退出程序。
- 自定义标题栏编译进桌面程序，使用 Tauri v2 API；窗口操作权限仅授予本次服务地址及主窗口。

## 验证

```powershell
node scripts/desktop-test.mjs
node scripts/test-all.mjs --mode contributor
node scripts/build-standalone-ui.mjs --check
npm run typecheck
npm run typecheck:standalone
cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml
```

桌面回归测试在含空格和中文的临时安装目录中使用复制的 Node 和空 PATH，验证资源完整性、端口冲突、登录会话、数据锁隔离、正常退出与父进程管道关闭。外部渠道请求由测试替身处理，不消耗真实账号额度。

这些检查不能代替完整 NSIS 安装验收。对外发布前还需在没有系统 Node、使用新的用户数据目录的 Windows 环境安装，检查 WebView2、窗口按钮、托盘退出、重启和卸载；保留实际截图及结果。

## Android 构建

构建机需要：

- Android SDK Platform 37（`android-37.0`）、Build Tools 36+、NDK 27 及对应的 `ANDROID_HOME`/`NDK_HOME`（生成的 Gradle 工程使用 `compileSdk`/`targetSdk` 37）。
- Java 21+（OpenJDK 或 Oracle JDK）。
- Rust Android 目标：`rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`。
- Tauri CLI（根目录 `npm ci` 会安装 `@tauri-apps/cli`）。

在仓库根目录执行：

```bash
npm ci
npm --prefix packages/standalone ci
node scripts/build-standalone-ui.mjs
cd packages/desktop/src-tauri
npx tauri android init --ci
npx tauri icon icons/icon.png
npx tauri android build --ci --apk --target aarch64
```

`tauri android init` 生成 `src-tauri/gen/android` Gradle 工程；`tauri icon` 会把桌面与移动端图标写入该工程及 `icons/` 目录。`tauri.android.conf.json` 只保存 Tauri 支持的 Android 配置项（例如 `minSdkVersion`），不再使用不受支持的 `bundle.android.icon`/`bundle.android.splash` 字段。

Android 清单引用 `res/xml/network_security_config.xml`：release 构建保持 `usesCleartextTraffic=false`，只对回环地址 `127.0.0.1` 和 `localhost` 放行明文，供 WebView 连接本地管理服务；debug 构建额外允许局域网或模拟器上的明文开发服务器。

注意：Android 包不再内置 Node。`prepare-desktop.mjs` 在 `platform=android` 时只打包服务文件，不复制构建机的 Node、`runtime/LICENSE` 和 `version.json`；桌面 Linux 上 glibc 链接的 Node 无法在 Android 设备上启动内置服务。启动应用时需用 `OFM_NODE_PATH` 指定 Termux 的 Node（例如 `/data/data/com.termux/files/usr/bin/node`），该环境变量只在从 Termux 或以显式环境启动应用时可用，从桌面启动器打开时不会自动设置。

应用会先校验 `OFM_NODE_PATH` 指向的文件存在；若缺失或无法启动，主窗口会显示明确错误，不会自动回退到其它路径。Android 10+ 限制应用从自身数据目录执行二进制（W^X），且访问 Termux 私有目录需要设备上的相应权限，因此服务在真实设备上能否启动仍需实测；本仓库的 `cargo check --target aarch64-linux-android` 只验证代码可为 Android 目标编译。

Android 构建产物位于：

```text
packages/desktop/src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
```

`tauri android build --apk` 生成的是未签名 release APK，安装前需要签名（也可以按 Tauri 文档配置 `keystore.properties` 交给 Gradle 签名）。以调试密钥为例：

```bash
keytool -genkeypair -keystore ~/.android/debug.keystore -storepass android \
  -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 \
  -validity 10000 -dname "CN=Android Debug,O=Android,C=US"
$ANDROID_HOME/build-tools/37.0.0/zipalign -p -f 4 \
  app-universal-release-unsigned.apk app-aligned.apk
$ANDROID_HOME/build-tools/37.0.0/apksigner sign \
  --ks ~/.android/debug.keystore --ks-pass pass:android --key-pass pass:android \
  --ks-key-alias androiddebugkey --out app-release.apk app-aligned.apk
```

`icons/android/res/` 保留了所有密度（mdpi、hdpi、xhdpi、xxhdpi、xxxhdpi）的启动图标与启动画面素材，供需要自定义原生启动画面时复制到生成的 Gradle 工程使用。

## 回退

先从托盘退出桌面程序，再安装已验证的旧版完整安装包；用户数据目录保留。也可以恢复使用独立服务 CLI。不要为回退删除数据锁或强杀未知进程，先确认原服务已经停止。
