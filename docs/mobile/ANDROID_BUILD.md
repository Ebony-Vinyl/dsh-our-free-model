# OFM Android 容器构建与使用

`apps/mobile` 是一个纯 Java 的 Android WebView 容器。首次启动显示本地
`setup.html`，用户保存服务器地址后加载 `${server}/mobile`；配对、会话、模型和
文件内容都由远端 OFM Web 应用提供，Android 壳只保存规范化后的服务器 URL。

## 工程约束

- package / applicationId：`com.ourfreemodel.mobile`
- `minSdk 26`、`compileSdk 35`、`targetSdk 34`
- JDK 17、Gradle 8.9、Android Gradle Plugin 8.7.3
- 不依赖 AndroidX、Kotlin、Compose 或第三方 Maven 运行库
- `apps/mobile/local.properties` 由本机构建生成，已由 `.gitignore` 忽略，不提交

## D 盘环境构建

主控环境使用以下 D 盘工具链。`ANDROID_HOME` 或 `ANDROID_SDK_ROOT` 指向
Android SDK 即可，仓库内不写机器路径。

```powershell
$env:JAVA_HOME = 'D:\Tools\jdk\jdk-17.0.19+10'
$env:ANDROID_HOME = 'D:\zcode-mobile\tools\android-sdk'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = 'D:\Cache\gradle'
$env:Path = "$env:JAVA_HOME\bin;$env:Path"
Set-Location 'D:\our free model\ofm-mobile'

& 'D:\zcode-mobile\tools\gradle\gradle-8.9\bin\gradle.bat' `
    -p apps/mobile --offline clean assembleDebug
```

如果主控已生成 `apps/mobile/local.properties`，也可以省略 `ANDROID_HOME`；文件
内容示例（不要提交）：

```properties
sdk.dir=D:/zcode-mobile/tools/android-sdk
```

APK 输出位置：

```text
apps/mobile/app/build/outputs/apk/debug/app-debug.apk
```

`--offline` 要求本机 `GRADLE_USER_HOME` 已缓存 AGP 8.7.3 及 Android 构建依赖。
本仓库的配置不会触发任何第三方运行库下载。若主控使用 wrapper，请先确认
`D:\Cache\gradle\wrapper\dists` 已有 Gradle 8.9 分发包，再运行：

```powershell
Set-Location 'D:\our free model\ofm-mobile\apps\mobile'
.\gradlew.bat --offline assembleDebug
```

wrapper 配置为 `gradle-8.9-bin.zip`，`distributionBase` /
`zipStoreBase` 均为 `GRADLE_USER_HOME`。wrapper jar 来自本机 Gradle 8.9 的
`gradle-wrapper-main-8.9.jar` 内嵌副本；正式联网环境可使用同一版本的
`gradle wrapper --gradle-version 8.9` 刷新脚本和 jar。

可选 Release 构建签名只从环境变量读取，不在仓库中保存凭据：

```powershell
$env:OFM_ANDROID_KEYSTORE = 'D:\path\to\release.jks'
$env:OFM_ANDROID_KEYSTORE_PASSWORD = '<密钥库口令>'
$env:OFM_ANDROID_KEY_ALIAS = '<alias>'
$env:OFM_ANDROID_KEY_PASSWORD = '<密钥口令>'
& 'D:\zcode-mobile\tools\gradle\gradle-8.9\bin\gradle.bat' `
    -p apps/mobile --offline assembleRelease
```

未设置上述变量时仍可构建未签名 release APK；正式发布需要主控注入签名配置。

## 安装与连接

### USB + adb reverse（推荐本地调试）

将 `tcp:18900` 反向映射到电脑上的 OFM standalone 服务：

```powershell
& 'D:\zcode-mobile\tools\android-sdk\platform-tools\adb.exe' devices
& 'D:\zcode-mobile\tools\android-sdk\platform-tools\adb.exe' reverse tcp:18900 tcp:18900
& 'D:\zcode-mobile\tools\android-sdk\platform-tools\adb.exe' install -r `
    'apps/mobile/app/build/outputs/apk/debug/app-debug.apk'
```

在应用启动页输入 `http://127.0.0.1:18900`，测试并连接。USB 重插、设备重启或
`adb reverse --remove-all` 后需重新执行反向映射。此方式只影响当前 adb 设备。

### 同一局域网

1. 在电脑启动 OFM standalone，确认服务监听 `0.0.0.0:18900` 且已启用手机访问。
2. 在电脑防火墙允许专用网络访问 TCP 18900；关闭路由器 AP 隔离。
3. 查看电脑 IPv4 地址，在手机启动页输入 `http://<电脑IP>:18900`。
4. 按电脑端页面提示生成一次性配对码并在手机 Web 页面中完成配对。

Android 模拟器访问宿主机时通常使用 `http://10.0.2.2:18900`，无需 adb reverse。

### 地址与错误恢复

- 仅接受 `http://` / `https://`，去除末尾 `/`，最长 2048 字符；拒绝内嵌账号、
  查询串、片段、空白及 `file:`、`javascript:`、`intent:` 等协议。
- 局域网 HTTP 依赖 `network_security_config` 的 cleartext 许可；公网部署应使用
  HTTPS。WebView 不绕过证书错误。
- 主框架加载失败时打开 `file:///android_asset/setup.html?failed=1&url=...`，保留
  最近地址供编辑或重试。启动页的“测试连接”只做网络可达性探测，保存并进入仍由
  原生 `OfmHost.saveServer` 校验后完成。

## PWA 与 iOS Safari 安装

同一套 `/mobile` Web 应用可直接在手机浏览器使用：

- **Android Chrome / Edge（PWA）**：打开 `http://<server>:18900/mobile`，浏览器菜单
  选择“安装应用”或“添加到主屏幕”。完整 PWA 安装、Service Worker 与离线能力在
  公网部署中需要 HTTPS（`localhost` 例外）；局域网 HTTP 可能只能创建快捷方式。
- **iOS Safari**：打开同一地址，点“分享”→“添加到主屏幕”。iOS 的安装提示、
  Web Push、后台执行和文件/麦克风权限弹窗由 Safari 与系统策略决定，与 Android
  WebView 容器不同。
- **Android APK**：通过应用内启动页配置地址，适合固定使用单一 OFM 服务并希望有
  独立桌面图标的场景。

浏览器和 WebView 都不保存 OFM 业务数据；实际登录、配对和会话状态由 OFM 服务及
Web 页面管理。

## WebView 能力边界

- 启用 JavaScript、DOM Storage、Database、WebView Safe Browsing，并允许无需手势
  的媒体播放；禁止 file URL 跨源访问、混合内容与多窗口弹出。
- 主框架只允许当前服务器同源；其他 HTTP(S) 链接交给系统浏览器，非 HTTP(S) 链接
  被丢弃。`OfmHost.openExternal` 也只接受安全 HTTP(S) 地址。
- 文件上传通过系统文件选择器返回 `Uri[]`，不直接暴露文件系统路径；Android 13+
  请求 `READ_MEDIA_IMAGES`，旧版本请求 `READ_EXTERNAL_STORAGE`。应用仍可让用户
  通过系统选择器选择文件。
- 麦克风仅在当前服务器同源且 Web 请求只包含 `RESOURCE_AUDIO_CAPTURE` 时，取得
  `RECORD_AUDIO` 运行时授权后放行；视频捕获和其他资源请求一律拒绝。
- 下载链接不启动后台下载器，而是通过系统“打开/分享”处理；文件保存和打开行为
  取决于手机已安装的应用。
- 不提供相机直采、Web Bluetooth、WebUSB、NFC、后台定位、推送服务或任意本地
  文件访问；需要这些能力的流程应提供网页内替代方案或在系统浏览器中打开。
- WebView 返回键优先执行 `webView.goBack()`，无历史时退出；应用自身只保存服务器
  URL，不保存配对码、账号、聊天内容或其他业务配置；网页 Cookie 由 WebView 管理。
