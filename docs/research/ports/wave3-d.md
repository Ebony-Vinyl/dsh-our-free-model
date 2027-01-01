# Wave 3-D 移植报告：snow / alma / shelley / cindy / aionui / cherrystudio / lody

源：Magpie `internal/agent`（pinned `3bf298e7`，MIT）。目标：OFM
`packages/standalone/agent-adapters/`。本轮只新增
`adapters/{snow,alma,shelley,cindy,aionui,cherrystudio,lody}.mjs`、
`tests/{...}.test.mjs` 和本报告；未修改 registry、runtime、helpers、UI，
未联网，未执行 git。

逐文件读了 `snow.go`、`alma.go`、`shelley.go`、`cindy.go`、`aionui.go`、
`cherrystudio.go`、`lody.go` 及它们调用的
`edit.Read/GetJSON/SetJSON/WriteAtomic/keepBOM`、`Agent.Detected/agentDir/Taken/binAt`、
`gatewaykey.agentKey/ourKey`、`desktopApp.installed/linuxApp.installed/macAppFolders`、
`appdir.Getenv/LookupEnv`。

## 总览

| id | 状态 | 写入 | 检测证据 |
| --- | --- | --- | --- |
| snow | 已实现（无 catalog 的子集） | `profiles/magpie.json`、`active-profile.json`、`config.json`、必要时 `profiles/default.json` | `$SNOW_CONFIG_DIR` / `profiles/magpie.json` / `~/.snow` / PATH 上的 `snow` |
| alma | `ADAPTER_UNSUPPORTED` | 不写 | 数据目录 / `Alma.app` / `Alma.exe` / `/opt` + `alma-server` |
| shelley | `ADAPTER_UNSUPPORTED` | 不写 | socket / 配置目录 / PATH 上的 `shelley` |
| cindy | `ADAPTER_UNSUPPORTED` | 不写 | `Cindy`、`CindyGlobal` 目录（Go 的 detect 就是目录） |
| aionui | `ADAPTER_UNSUPPORTED` | 不写 | userData 下的 `aionui` 目录 |
| cherrystudio | `ADAPTER_UNSUPPORTED` | 不写 | 默认或 boot-config 移动后的 userData 里 `Data` / `Local Storage` |
| lody | `ADAPTER_UNSUPPORTED` | 不写 | `~/.lody`、`~/.lody-oss` 的运行标记；userData 目录；macOS bundle 的 Info.plist |

六个拒绝项都保留 `path`/`detect`（和可用的 deeplink 构造器），只有
`apply()` 抛 `ADAPTER_UNSUPPORTED`，错误文案带源码证据，且不含密钥。

## Snow

Snow CLI（`snow`，npm snow-ai）把每套 API 设置存成一个 profile：
`profiles/<name>.json`，整个配置在 `snowcfg` 下（`baseUrl`、`baseUrlMode`、
`apiKey`、`requestMethod`、`advancedModel`、`basicModel`、
`maxContextTokens`、`maxTokens`、…）；`active-profile.json`
（`{"activeProfile": "<name>"}`）说明当前用哪个，缺文件时是 `default`，
更老的 Snow 用 `active-profile.txt`；`config.json` 是当前 profile 的副本，
Snow 每次启动按 profile 重写。

### 路径

- 目录：`$SNOW_CONFIG_DIR`（`TrimSpace` 后必须是绝对路径，Go 不做 `~` 展开），
  否则 `~/.snow`。
- `path()` = `profiles/magpie.json`（Go 的 `Agent.Path`）。
- 其余：`profiles/`、`active-profile.json`、`active-profile.txt`、
  `config.json`、`profiles/default.json`。

### 连接（等价 `Fields["model"].Set("magpie/<ref>")`）

1. 先读并解析所有会被读到的文件：`profiles/magpie.json`（JSONC）、
   `active-profile.json`（JSONC，取 `activeProfile`）、`config.json`（JSONC）、
   以当前 profile 为底稿时的那个 profile，以及 `active-profile.txt` 文本。
   任何一个坏掉 → `ADAPTER_CONFIG_MALFORMED`，一个字节都不写。
2. 当前 profile 名：`activeProfile`（存在即用，含空串）→
   `active-profile.txt`（trim 后非空）→ `default`。
3. 判断 `profiles/magpie.json` 是不是 magpie 的：`snowcfg.apiKey` 等于本次
   网关 key。是则直接以它为底稿（`mine`）；否则按 Go 取当前 profile 的
   profile 文件，没有则取 `config.json`。
4. 生成 magpie profile（`snowProfileFor`）：
   - 底稿深拷贝；`snowcfg` 不是对象则新建；`delete snowcfg.oauth`（用户订阅
     登录绝不进 magpie 的 profile）。
   - 不是 `mine` 时执行 `snowOwnVision`：用户的 vision model 只有
     `visionModel`/`visionBaseUrl`/`visionApiKey` 三者 trim 后都非空才保留，
     且 `visionRequestMethod`/`visionBaseUrlMode` 为空时从
     `requestMethod`/`baseUrlMode` 继承；否则五个 `vision*` 键全删（防止它
     走网关地址或把 magpie 的 key 发到用户端点）。
   - `maxContextTokens=200000`、`maxTokens=min(64000, 200000)`、
     `supportsVision=false`（catalog 未知时 Go 的兜底）。
   - `baseUrl=<gateway>/v1`、`baseUrlMode="base"`、`apiKey=<key>`、
     `requestMethod="chat"`。
   - `basicModel` 跟随 `advancedModel`；只有 `mine` 时保留“已单独选过”的
     `basicModel`（非空且不同于旧 `advancedModel`）。
   - 序列化与 Go 的 `json.MarshalIndent(cfg, "", "  ")` 等价：键按字典序、
     两空格缩进、结尾无换行、`<>&`/U+2028/U+2029 按 `encoding/json` 转义。
5. 写 `profiles/magpie.json` → `active-profile.json`
   （`{\n  "activeProfile": "magpie"\n}`，无结尾换行，与 Go 逐字节一致）
   → `config.json`（magpie profile 的副本，等价 `mirror`）。
6. 老版 Snow（只有 `config.json`，没有 profile）：连接前先把
   `config.json` 原样写成 `profiles/default.json`，让 Snow 下次启动迁移的是
   用户的配置而不是 magpie 的（`TestSnowNoProfiles`）。
7. 每个被写文件写前 `snapshotFile`，`apply` 返回
   `[{file, format, before}]`；目标文件原有 BOM 会被保留（等价
   `WriteAtomic` 的 `keepBOM`）。

### 断开

runtime 逆序回放快照：`config.json`、`active-profile.json` 逐字节还原（原来
没有就删除），`profiles/magpie.json` 删除（用户自己同名 profile 的字节原样
回来），连接时新建的 `profiles/default.json` 删除。等价于 Go 的 stash
（`keyHad`/`keyActive`/`keyNone`），且是字节级、更强。

### 检测

Go：`Path`（`profiles/magpie.json`）→ `Dir`（`agentDir(~/.snow)`）→
`Bin`（PATH 上的 `snow`），且 `Taken(dir)` 为真（`~/.snow` 是个文件）时直接
不是 Snow。本移植照做：`skills`/`.DS_Store`/`logs|log|debug|diagnostics|cache`
目录不算 Snow 自建目录；Windows 按 `PATHEXT` 找 `snow`。

### 未移植 / 差异（都有依据）

- catalog：`maxContextTokens`/`maxTokens`/`supportsVision` 取 Go 对未知模型
  的兜底（200000/64000/文本），不猜模型能力。Go 对已知模型会取 catalog 与
  Vision 设置（`TestSnowSees`/`TestSnowVisionThroughMagpie`），本 port 没有
  这条数据。
- stash `snow:<dir>:wrote`：Go 会记住自己上次写的三个 synced 值，用户在
  Snow 里改过就保留；本 port 无持久 stash，重连前 runtime 又会先还原快照，
  因此每次连接都按兜底重写这三项（等价 Go 在没有 stash 时的行为）。
- “是不是 magpie 的 profile”：Go 认 `gateway.Token`、`TokenFor` 以及它们
  的前缀；本 port 只有当前 key，旧 key 留下的 profile 会被当成用户自己的
  底稿读取，断开时由快照原样还原（不会丢数据）。
- 坏配置：Go 对 `active-profile.json`/底稿读失败会静默回落；本 port 按 OFM
  规则整轮拒绝（`ADAPTER_CONFIG_MALFORMED`）。
- `profiles/default.json`：连接时创建、断开时随快照删除；Go 断开后保留它。
  两者断开后的可见状态相同（`config.json` 已还原，Snow 下次启动会再迁移）。
- 当前 profile 名含 `/`、`\`、`:` 或是 `..` → `ADAPTER_PATH_UNSAFE`（Go 的
  `filepath.Join` 会读出 `profiles/`，Windows 上还会变成盘符相对路径，这里
  不跟）。
- 本 runtime 的适配器只有“模型”一个字段，Go 的 `small`/`effort` 字段、
  `Check`/`Sync`/`Notice` 不在适配器契约里，未移植。
- 文件权限：helpers 的原子写统一 0600（Go 多是 0644），沿用既有 port 约定。

## Alma（拒绝写入）

- 源码：`alma.go`。Alma 把 provider 和设置放在应用自己里面，只在运行时通过
  `http://localhost:23001` 的本地 REST API 读写：
  `GET/POST /api/providers`、`PUT /api/providers/:id`、
  `PUT /api/providers/:id/models`、`GET/PUT /api/settings`
  （`chat.defaultModel`、`imageGen.model`）。magpie 的 provider 名
  `magpie`、type `openai`、baseURL 网关 `/v1`，id 用 Alma 自己 Magpie 预设的
  `magpie`；模型表是 Magpie 整个 catalog。
- 为什么拒绝：没有可写的配置文件；状态归应用所有，只有 Alma 自己改；OFM 的
  journal 只会快照/还原文件，断开时没有钩子回调 API 把 provider 取下来。
  一个断开后仍指向网关、而 OFM 显示未连接的连接比不连接更糟。
- 已移植：`path()` 返回 `http://localhost:23001`（Go 的 `Agent.Path`）；
  `detect` 用 Go 的真实证据——macOS `Alma.app`（`/Applications`、
  `~/Applications`）、Windows `%LOCALAPPDATA%\Programs\Alma\Alma.exe`、
  Linux `/opt/alma`/`/opt/Alma` 的 `alma`+`resources/app.asar`、Linux PATH 上
  的 `alma-server`——外加 Alma 自己建的数据目录（`almaDir`：userConfigDir
  `/alma`，Linux 还有 `ALMA_DATA_DIR`、`$XDG_DATA_HOME/alma`、
  `~/.local/share/alma`）。本环境没有注册表/应用清单，electron-builder 的
  guid 安装目录未读。

## Shelley（拒绝写入）

- 源码：`shelley.go`。自定义模型和 profile 在 Shelley 自己的数据库里
  （`shelley.db`，`-db` 指到哪算哪），只能通过它给 CLI 开的 Unix socket
  API 改（`$SHELLEY_SOCKET`，否则 `$XDG_CONFIG_HOME/shelley/shelley.sock`，
  `~/.config/shelley`）：`/api/custom-models`、`/api/profiles` 等。magpie 的
  模型是 type `openai`、endpoint 网关 `/v1` 的 custom model，默认 profile
  的 `model`/`thinking_level` 被改并在断开时还原。
- 为什么拒绝：状态在应用数据库里、入口是 socket API，没有配置文件；journal
  只还原文件，断开时没有 socket/API 撤销钩子；直写数据库不是 Go 的行为。
- 已移植：`path()` = socket 路径（`$SHELLEY_SOCKET` 优先，其次
  `shelleyDir()/shelley.sock`）；`detect` = socket 存在 / 配置目录是
  `agentDir` / PATH 上的 `shelley`。

## Cindy（拒绝写入）

- 源码：`cindy.go`。provider 存在 Cindy 自己的 SQLite（登录后
  `cindy-<account>.db`，之前 `cindy-local-v1.db`，在 userConfigDir 的
  `Cindy`/`CindyGlobal` 下），key 加密；新 provider 只能通过
  `cindy://provider/import?v=1&data=<base64url>` 由用户在 Cindy 里确认导入。
  Go 只读数据库判断“是否已添加”（id/name、或 `runtimes` 里有网关地址），
  从不写。
- 为什么拒绝：文件适配器没有可写的配置；provider 是应用所有的 SQLite + 加密
  key，导入必须用户在 Cindy 里确认 deeplink，断开也无法撤销。
- 已移植：`path()` = 第一个数据目录（存在过的优先）；`detect` = 任一目录
  （Go 的 detect 就是 `isDir`）；`cindyLink(ctx)` 按 Go 原样生成：一个
  `custom` provider `Magpie`/id `magpie`，`auth {method:"apiKey",apiKey}`，
  三条 endpoint（`anthropic-messages`→base/`claude-code`、`openai-responses`
  →base+/v1/`codex`、`openai-chat`→base+/v1/`pi`，modelsUrl 均为
  base+/v1/models），base64url 无填充。

## AionUi（拒绝写入）

- 源码：`aionui.go`。provider 存在 AionUi 的 SQLite
  （userData 下 `aionui/aionui-backend.db`），key 加密；新 provider 只能通过
  `aionui://add-provider?api_key=…&base_url=…&name=…&platform=…` 打开添加
  表单由用户确认。Go 只读 `providers.base_url` 判断是否已添加。
- 为什么拒绝：同上——应用所有的数据库 + 用户确认的 deeplink，无可写文件、
  断开不可撤销。
- 已移植：`path()`/`detect`（userData 下有 `aionui` 目录）；
  `aionuiLink(ctx)`：query 顺序同 Go 的 `url.Values.Encode`
  （`api_key`、`base_url`=base+/v1、`name`=magpie、`platform`=custom）。

## Cherry Studio（拒绝写入）

- 源码：`cherrystudio.go`。provider 在 `Data/cherrystudio.sqlite`
  （1.x 在 Chromium 的 `Local Storage`）；新 provider 只能通过
  `cherrystudio://providers/api-keys?v=1&data=<标准 base64 的 {id,baseUrl,apiKey,name,type}>`
  由用户确认。Go 只读 `user_provider.endpoint_configs` 判断。
- 为什么拒绝：同上。
- 已移植：`cherryDirs` = 默认 userData（`CherryStudio`）+ `~/.cherrystudio/boot-config.json`
  的 `app.user_data_path` 里各绝对路径（读不出/坏 JSON 时 `ok=false`，检测不受
  影响）；`detect` = 任一目录跑过（有 `Data` 或 `Local Storage`）；
  `cherryStudioLink(ctx)`：标准 base64 后 `encodeURIComponent`
  （Cherry 的 URLSearchParams 会把 `+`→`_`、`/`→`-` 再还原，所以不能用
  URL-safe base64），baseUrl 以 `/v1` 结尾。

## Lody（拒绝写入）

- 源码：`lody.go`。没有任何配置文件：provider 只通过
  `lody://provider/import?v=1&data=<base64url>` 在 Lody 的确认弹窗里添加；
  Go 明确写着“没有公开的状态 API”，也绝不从点击、生成的运行时文件或私有文档
  库推断导入成功。
- 为什么拒绝：无可写文件，deeplink 无法被 runtime 应用或撤销。
- 已移植：`lodyLink(ctx)` 完整移植 Go 的地址规则——只接受
  `http`、无 userinfo、无 query（含裸 `?`）、无 fragment、path 为空或
  `/`、主机为 `127.0.0.1`/`localhost`/`[::1]`、结尾冒号拒绝、端口
  1–65535 且 80 省略；不满足返回 `''`。payload：`custom`/`magpie`/
  `Magpie`、`auth {method:"apiKey",apiKey}`、三条 endpoint
  （`anthropic-messages`→base/`claude-code`、`openai-responses`→base+/v1/
  `codex`、`openai-chat`→base+/v1/`pi,dsh,kimi-code,grok,bub`，modelsUrl
  均为 base+/v1/models）。`detect` = `~/.lody`、`~/.lody-oss` 里任一运行标记
  （`workspace-catalog.json`、`loro-repo`、`agent-binaries`、
  `code-collab-v2`）/ userConfigDir 下 `Lody`、`Lody OSS`、`Lody Nightly`
  目录 / macOS 上 `Lody*.app` 的 `Info.plist`（无 `CFBundleIdentifier` 或
  `ai.lody.` 前缀算 Lody，别的 vendor 的同名 app 不算）。`path()` 为 `''`
  （Go 没有 Dir/Path）。

## 验证

- `node --check` 七个 adapter 与七个测试全部通过。
- `node --test {snow,alma,shelley,cindy,aionui,cherrystudio,lody}.test.mjs`：
  30 个测试全部通过。覆盖：connect 字段精确断言、断开逐字节还原/删除新建
  文件、坏配置字节不变、无关键与注释存活、`$SNOW_CONFIG_DIR`、BOM、
  vision model 取舍、链接 payload（base64url/base64/query 转义）、检测证据。
- 全量 `node --test "packages/standalone/agent-adapters/tests/*.test.mjs"`
  （含其它并行 wave 的文件）：0 失败、1 skipped。总数随其它 wave 落盘增长
  （本轮最后一次运行为 439 个），其中本轮的 7 个测试文件占 30 个。
- `node scripts/agent-adapters-workbench-test.mjs`：通过。
- 提醒整合方：`scripts/agent-adapters-test.mjs` 里硬编码
  `rows.length === 31`，本轮完成时注册表是 89 个适配器（多轮 wave 累加），
  需要按最终数量更新；其后的 qoder connect/restore 断言本身未受影响。
