# OFM 手机端开发交接

## 分支与基线

- 开发分支：`feat/ofm-mobile`
- 远端：`origin`
- 基线：`origin/main`（`0c7b6e8952081906c9c04f37b85a4b431b5a82ca`）
- 工作树：`D:\our free model\ofm-mobile`
- 原始维护工作区：`D:\our free model\dsh-our-free-model`（未改动）

## 当前交付

### 移动端 UI

- 四栏底部导航：对话 / 酒馆 / OFM / 我的。
- Apple/iOS 风格设计系统：浅色、深色、安全区、移动断点、减少动态效果。
- DeepSeek 风格聊天：
  - 欢迎页、60px 顶栏、300px 历史抽屉、24px 输入卡。
  - 流式回复、模型选择、DeepThink、联网搜索。
  - 图片、PDF、文本、DOCX/XLSX/PPTX 附件进入模型上下文。
  - 语音输入、Markdown、代码高亮、KaTeX、Mermaid。
  - 消息分支、编辑重发、重新生成、继续、复制、朗读、导出、分享。
- 酒馆：
  - Character Card V2/V3 JSON/PNG 导入导出。
  - 角色、Persona、世界书、长期记忆、Preset、Regex、群聊、完整备份。
- OFM Tab：
  - 仪表盘、模型目录、用量统计。
  - 手机局域网网关、配对码/二维码、设备吊销、API Key、服务控制。
  - 桌面核心页、Local Studio 18 个工具、动态插件页入口。
- 我的：
  - 主题、语言、模型/角色/预设/Persona 默认项。
  - 数据备份与导入、聊天清理、连接管理、API Key 管理。

### Android 与 PWA

- Android 原生 WebView 容器：`apps/mobile/`
- 离线连接页：`apps/mobile/app/src/main/assets/setup.html`
- PWA manifest、Service Worker、图标：`packages/standalone/mobile-assets/`
- 独立移动端构建入口：`packages/standalone/frontend/mobile.html`、`vite.mobile.config.mjs`
- 手机网关与移动服务：
  - `packages/standalone/mobile/store.mjs`
  - `packages/standalone/mobile/entities.mjs`
  - `packages/standalone/mobile/service.mjs`
  - `packages/standalone/mobile/prompt.mjs`
  - `packages/standalone/mobile/gateway.mjs`
  - `packages/standalone/mobile/web.mjs`

## 关键未完成事项

1. **当前 APK 仍是远程 WebView 壳，不是真正的手机本地应用。**
   - 当前流程是：手机输入电脑 OFM 地址，或通过手机网关配对电脑服务。
   - 用户明确要求改为手机本地应用：安装 APK 后无需电脑，模型请求由手机直接发起，数据保存在手机，并提供本机 OpenAI 兼容 API 供其他应用一键接入。
   - 下一阶段应优先完成“手机本地运行时”改造，而不是继续扩展远程壳。
2. **手机网关权限隔离未完成。**
   - 当前网关代理整个 `/api/management/*`。
   - 需要按设备 scope 做 allowlist，隔离密钥、供应商、插件 secret、Native RPC、桌面更新等高权限接口。
3. **存储仍为 `state.json` schema v1。**
   - 尚未迁移到按会话拆分的 v2 存储布局。
4. **真实渠道与真机联调仍待完成。**
   - 已用本机替身上游与 Android 模拟器验证。
   - 用户会提供真机，需要继续验证真实配对、聊天、附件、酒馆 CRUD、OFM 设置写入和网关回归。
5. **Local Studio 尚未全部移动原生化。**
   - 18 个入口已接深链，部分页面仍通过经典 iframe 打开。
6. **附件提取为轻量实现。**
   - 支持文本型 PDF 与 OOXML。
   - 不支持扫描版 PDF、旧版 `.doc/.xls/.ppt`。
7. **`streaming` 设置尚未在服务端真正切换非流式响应。**
8. **真实渠道尚未完成账号级验证。**
   - 不能把 fixture 通过写成真实渠道可用。

## 已验证

以下结果来自本轮实现阶段：

- `node scripts/mobile-backend-test.mjs`：14/14
- `node scripts/test-all.mjs --only mobile-backend`：通过
- `node scripts/standalone-management-test.mjs`：24/24
- `node scripts/standalone-frontend-test.mjs`：通过
- `node scripts/standalone-nav-test.mjs`：7/7
- `node scripts/build-standalone-ui.mjs --check`：266 个资源一致
- `npx tsc --noEmit -p packages/standalone/tsconfig.json`：通过
- `git diff --check`：通过
- 浏览器移动视口 smoke：四 Tab、聊天、历史、模型 Sheet、Local Studio `monitor` 深链通过，390px 无横向溢出
- 手机网关 E2E：配对、HttpOnly Cookie、PWA 资源、真实聊天流通过
- DOCX 文本提取额外自检通过
- Android Gradle 离线构建：`BUILD SUCCESSFUL`
- 真机 `RMX3820`（真我 GT5，Android 16，1240×2772）已安装旧版 APK；旧版安装后首屏为远程连接页，证明当前 APK 仍是远程壳。

## 构建与连接

### 环境变量

```powershell
$env:JAVA_HOME = 'D:\Tools\jdk\jdk-17.0.19+10'
$env:ANDROID_HOME = 'D:\zcode-mobile\tools\android-sdk'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_USER_HOME = 'D:\Cache\gradle'
$env:Path = "$env:JAVA_HOME\bin;$env:Path"
```

### Android 构建

```powershell
Set-Location 'D:\our free model\ofm-mobile'
& 'D:\zcode-mobile\tools\gradle\gradle-8.9\bin\gradle.bat' `
  -p apps/mobile --offline clean assembleDebug
```

APK 输出：

```text
D:\our free model\ofm-mobile\apps\mobile\app\build\outputs\apk\debug\app-debug.apk
```

### 真机 ADB

```powershell
$adb = 'D:\zcode-mobile\tools\android-sdk\platform-tools\adb.exe'
& $adb devices -l
& $adb -s 192.168.0.104:41837 install -r -t --no-streaming `
  'apps\mobile\app\build\outputs\apk\debug\app-debug.apk'
& $adb -s 192.168.0.104:41837 shell am start -n com.ourfreemodel.mobile/.MainActivity
```

无线调试配对信息需由手机端重新生成；配对成功后使用 `adb connect <手机IP>:<无线调试端口>`。

### 本地预览服务

```powershell
Set-Location 'D:\our free model\ofm-mobile'
node scripts/standalone-ui-preview.mjs
```

已知端口：

- 管理页：`http://127.0.0.1:18901`
- 手机网关：`http://127.0.0.1:18911`

## 用户约束

- 不得影响原始维护工作区 `dsh-our-free-model`。
- 所有依赖、SDK、Gradle、缓存、模拟器尽量放 D 盘，不能新增 C 盘安装。
- 子智能体路由：
  - 除审美设计任务外，只允许 Trae CN 的 `deepseek-v4.1-flash-1214-max`。
  - 必须选上方 Trae CN 四账号池 routing group。
  - 绝不能选 provider 显示 `codex`、一直 503 的直连路由。
- 审美设计可参考 WorkBuddy 的 MiniMax M4 Max。
- 所有文档与代码中的凭据、密钥、配对码不得写入仓库。

## 下一步建议

1. 确定手机本地运行时方案并实现：
   - 优先评估内嵌 Node.js Mobile 运行时，复用现有 `packages/standalone/mobile/*` 与 `src/*` 业务逻辑。
   - 若内嵌运行时成本过高，再评估 Java/Kotlin 原生本地服务，但需保证聊天、酒馆、记忆、模型渠道、OpenAI 兼容网关功能对齐。
2. 在本地模式中内置移动端 UI 资源，应用启动后直接进入本地服务，不再要求填写电脑地址。
3. 增加本机 API 配置页：
   - Base URL：`http://127.0.0.1:<port>/v1`
   - 本机 API Key 生成/复制/轮换
   - 一键复制 OpenAI 兼容配置片段
4. 修复手机网关 `/api/management/*` 的设备 scope allowlist。
5. 完成真机上的端到端验收。
