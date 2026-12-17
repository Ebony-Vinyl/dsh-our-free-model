# OFM 内置 Bun 运行时

Local Studio 在“引擎与设置”页提供 **运行环境 / Bun** 卡片。它管理一个
OFM 私有、可复用的 Bun v1.4.5 运行时，供 OpenCode 免费车道和社区适配器使用。
安装、修复、更新和移除都必须由用户点击触发；读取状态不会下载、启动进程或
修改桌面应用配置。

## 为什么不是 Node-only

OFM 的免费车道需要 Bun 的原生 POST 客户端行为。上游会按客户端指纹处理请求，
因此 Node-only 传输仍保留为 `OUR_FREE_MODEL_FREE_TRANSPORT=node` 的明确回退，
但它可能收到 403。Bun 运行时只服务需要 Bun 指纹的传输；它不会替换 OFM 的
Node 服务，也不会把 Bun 加入系统 PATH。

## 安装布局和状态

Local Hub 的私有 `dataDir` 下使用以下布局：

```text
<hub dataDir>/runtime/bun/
  <version>/bun.exe           # Windows；macOS/Linux 为 bun
  <version>/.ofm-bun-owned.json
  active.json
```

standalone 的产品目录是 `OFM_HOME`，未设置时为 `~/.our-free-model`；hub 会在
该目录下创建 `local-hub`。`src/bun-fetch.js` 检查这个产品目录的
`local-hub/runtime/bun/active.json` 和传统的 `runtime/bun/active.json`。
DSH 的 `<resolveDshHome>/<DATA_DIR_NAME>/local-hub/runtime/bun/active.json`
和 `<resolveDshHome>/<DATA_DIR_NAME>/runtime/bun/active.json` 也继续可发现。
发现顺序是 `OUR_FREE_MODEL_BUN`、OFM 托管版本、BUN_INSTALL、
`~/.bun/bin`、PATH 和平台系统路径。活动记录、文件类型、版本目录和 Windows
`.exe` 后缀都会安全校验；无效记录会被忽略。

托管版本不会写注册表、启动项或 PATH。激活前会在私有 staging 目录完成：

1. 只从列出的 GitHub release 主机手动跟随允许的 HTTPS 重定向；
2. 流式计算 SHA-256，并拒绝超过 128 MiB 的归档；
3. 通过 Local Hub 的系统归档 authority 解压到不存在的 quarantine 目录；
4. 在干净环境中执行固定 argv `[bun, "--version"]`，15 秒内输出必须为 `1.4.5`；
5. 写入 ownership receipt，原子移动到版本目录，再原子写 `active.json`。

状态 DTO 是 `GET /api/management/local-hub/runtime/bun/status`：

```ts
type BunRuntimeStatus = {
  version: string
  platform: { os: string; arch: string }
  asset: { name: string; sha256: string; sizeBytes: number | null; maxSizeBytes: number } | null
  managed: { state: 'ready' | 'not-installed' | 'unavailable'; version: string | null;
    path: string | null; sha256: string | null; installedAt: string | null; errorCode?: string }
  system: { available: boolean; version: string | null; path: string | null }
}
```

状态里的托管路径是相对 hub 数据目录的公开路径；绝对路径、令牌、环境变量和
子进程信息不会进入 DTO。`unavailable` 会显示固定 reason code，避免把失败伪装成
“未安装”。

## 固定版本、主机和哈希

版本固定为 **Bun v1.4.5**，发行源为 oven-sh/bun 的官方 GitHub release：

| 平台/架构 | 归档 | SHA-256 | 已知大小 |
| --- | --- | --- | ---: |
| Windows x64 | `bun-windows-x64.zip` | `815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30` | 54,437,990 |
| Windows arm64 | `bun-windows-aarch64.zip` | `41f57d49c3c6811888d9633c569e40b4eb1f7e92b5e5336e3abd3af03187d77a` | — |
| macOS arm64 | `bun-darwin-aarch64.zip` | `b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10` | — |
| macOS x64 | `bun-darwin-x64.zip` | `a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd` | — |
| Linux x64 | `bun-linux-x64.zip` | `94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb` | — |
| Linux arm64 | `bun-linux-aarch64.zip` | `18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84` | — |

无 AVX2 的可选 baseline 变体也固定在模块资产表中：Windows x64
`3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b`、macOS x64
`fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891`、Linux x64
`dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463`。

## API、进度和取消

- `GET /runtime/bun/status`：只读状态。
- `POST /runtime/bun/install` body `{ "baseline": boolean }`：返回 `{ jobId }`。
- `POST /runtime/bun/remove` body `{}`：返回 `{ jobId }`。

安装 Job 的阶段为 `download`、`extract`、`verify`、`activate`；下载阶段以
bytes 进度发布到 Local Hub 的既有 SSE Job 流。取消会终止网络流、子进程和
quarantine，并删除 staging；校验失败不会写 active 记录。移除只接受 OFM 自己
写出的活动版本和 ownership receipt，不会删除系统 Bun 或旁边的用户目录。
相同版本和归档已安装时，安装器重新计算可执行文件 SHA-256 并执行版本自检，
成功后直接复用原活动记录，不重复下载。文件缺失或摘要变化时重新下载并走完整
校验与原子替换流程；fixture 覆盖了文件被改动后的修复。

## 回滚、移除和复用

更新先把现有活动版本放入同一 hub 目录的临时备份，新的版本通过版本检查后才
替换活动记录；任何失败会恢复旧目录和 `active.json`。用户点击“移除 OFM 托管版本”
后，只有当前活动版本目录会被删除。

DSH 插件和使用同一公共运行时的 companion adapter 经 `src/egress.js` 调用
`findBunExecutable()`，读取同一活动记录，再将绝对路径传给既有 `bunFetch`。
默认 standalone 目录可直接复用；使用自定义产品目录时，消费者也需要相同的
`OFM_HOME`。`OUR_FREE_MODEL_BUN` 仍可显式指定路径并优先于托管发现。
安装完成后重启相关服务 / 插件，确保它们加载包含此发现逻辑的版本。

## 网络和安全边界

必要主机和请求规则见 [packages/local-hub/NETWORK_HOSTS.md](../../packages/local-hub/NETWORK_HOSTS.md)。
下载无授权头、无 cookie、无后台检查；GitHub 初始 URL 和每个重定向都按 allowlist
校验。归档由既有路径穿越、链接、设备名、大小和压缩比防护处理；执行由既有
`ctx.process.spawn` authority 管理，argv、cwd、环境和进程树均受限。

## 验证状态

安装器的资产表、哈希失败、非法重定向、取消清理、所有权移除和 UI 状态通过了
synthetic fixture 测试（**TESTED**）。2026-12-12 在 owner PC 上通过真实
`createLocalHub` 网络、系统归档和进程接口完成 Windows x64 安装与第二次安装，
状态为 **VERIFIED-REAL（Windows x64 Bun 1.4.5 安装、自检和托管发现）**。

- 官方归档：54,437,990 字节，SHA-256 与上表固定值完全一致。
- 解压后的 `bun.exe`：115,378,776 字节，SHA-256
  `e06ad0864463c68892ae71a2a64af7eae1585cac5dd9b80bc042f45605587cb1`。
- 首次安装 574.874 秒，其中系统解压 7.775 秒；干净环境下 `--version` 输出
  `1.4.5`，退出码 0，进程耗时 2.671 秒，低于 15 秒期限。
- 第二次安装 2.347 秒，仅重新校验文件和版本；无新网络请求，活动记录保持原值，
  staging/备份无残留。文件被改动后的修复另由 fixture 验证。
- 运行时保留在 `~/.our-free-model/local-hub/runtime/bun/1.4.5/bun.exe`；
  `findBunExecutable()` 直接返回它，托管 Bun 的回环字节/解压/流测试通过。

原始记录在工作区 `.ofm-task-data/local-hub/evidence/bun/real-smoke.json`、
`real-smoke.log` 和 `continuation-discovery-managed.log`，复现脚本为同目录的
`real-smoke.mjs`。首轮传输曾由 smoke 的 240 秒期限取消，随后延长期限完成；
首轮错误与清理结果保留在 `real-smoke-attempt1.json`，不作为成功证据。
此结果不代表其他平台、UI 浏览器操作或真实 OpenCode 上游推理已经验收；运行时
能力仍标为 experimental。Node 回退 `OUR_FREE_MODEL_FREE_TRANSPORT=node` 可能收到 403。
