# 安装后认证与模型重绑设计记录

- 状态：待确认；未实施生产变更，也未注册预期失败的测试。
- 日期：2026-12-06。
- 基线：集成提交 `6a9a2037`；复现脚本与本文由同一提交交付。
- 用户操作：已启动 candidate 上安装新包或升级现有包，再认证、发现模型及调用。
- 实际入口：`candidate.dispatch` 的 `packages.install` → `auth.begin` / `models.list` / `request.execute`，以及 `createNativeProductModels`。

## 已核实的边界

`candidate.mjs` 的安装 `onChanged` 只对账凭据删除 epoch、provider state 与网络 origin。`authBindings`、请求 `registrations`、凭据 `bindings`、signer 注册与 host contribution 均来自启动时可信配置。`product-models.mjs` 的 scopes 来自启动 snapshot；candidate 的包管理分支提前返回，未通知业务 `onChanged` 订阅者。手动刷新目录也不会加入新 scope。

`AuthAuthority.registerProvider` 拒绝同 package/provider 的重复注册，没有替换或注销接口。`production.mjs` 只在构建启动候选时按明确工厂表创建 host；目前没有安装后为新 digest 准备可信 host 的接口。仅刷新 Map 无法解决同 provider 升级，也不能将安装获准等同于 in-process adapter 获准。

来源签名与安装 authorize 可以确认新制品可安装；旧 adapter digest 与当前安装 digest 不同仍必须拒绝。相同已绑定 digest 的禁用→启用已可恢复认证，卸载后重装同 digest 也有现有回归覆盖，不能笼统声称所有 enable 都缺重绑。

## 复现

在主仓根目录执行：

```powershell
$env:TMP = 'D:\our free model\.ofm-tmp'
$env:TEMP = $env:TMP
node scripts/probes/rebind-probe.mjs
```

默认只读同级 `ofm-extensions` 的现有构建器，可用 `OFM_EXTENSIONS_ROOT` 指向另一个已有检出。不安装依赖、不出网、不访问用户账号目录。所有制品、临时签名与合成账号只写 `os.tmpdir()` 下的新建目录；签名私钥只在内存中生成。退出前验证删除目标仍在该临时父目录，关闭 host/runtime 并移除临时目录。Windows 的默认临时目录 ACL 可能不符合安装/vault 要求，上述 TMP/TEMP 路径沿用本轮指定的私有临时目录。

脚本以退出码 0、`REPRODUCED` 表示观察到预期缺口；它不是正常测试注册表的一部分。异常只输出错误代码与最多三层代码栈位置，不输出错误正文、合成凭据或认证 DTO。

| 阶段 | 已有运行路径 | 观察到的缺口 |
| --- | --- | --- |
| 启动 | 已绑定包认证、目录与合成 completion 成功 | 正向对照 |
| 安装新包 | 签名校验与精确 digest authorize 成功，F02 worker 可返回版本和模型 | `AUTH_PROVIDER_UNKNOWN`；没有账号，candidate 模型/请求为 `AUTH_ACCOUNT_NOT_FOUND`；包变更通知为 0，手动目录刷新只查询旧 scopes |
| 升级已有包 | F02 worker 返回新版本，当前 digest 与获准制品一致 | 旧绑定认证策略为 `AUTH_POLICY_DENIED`；已有账号模型/请求为 `CANDIDATE_ACCOUNT_UNAVAILABLE`；目录刷新为空 |
| 回滚与启用 | 回滚原 digest 后原账号 completion 恢复；禁用→启用后认证成功 | 说明相同 digest 已有路径可恢复 |

新包模型/请求失败包含“没有可认证账号”的结果，不单独证明模型 reader 代码损坏；worker 模型读取与 scopes 查询记录用于分别定位包可运行、认证未接线和目录快照未更新。没有将未批准的 adapter 注入运行时来绕过这个边界。

2026-12-06 在本记录基线执行上述命令：退出码 0，`result: REPRODUCED`，表中各阶段均符合预期，`temporaryDirectoryRemoved: true`。这只证明合成制品的机制缺口，不代表真实上游验收，也不表示生产重绑已经实现。生产源码未变，本轮没有重跑 native-product 聚合套件。

## 共同前提：准备获准绑定

两条候选均需要可信宿主入口，例如仅 in-process 的 `preparePackageBindings({ packageId, artifactDigest, provenance })`，返回显式 factory 产生的 provider/package/operation registration、初始化与释放句柄。它必须由已审核工厂白名单控制；F08 验证制品字节、来源批准、当前安装 digest 与 identity admission 全部通过后才能激活。不得从 RPC 接收函数，不得扫描目录或任意导入安装包中的 `host.mjs`。是否允许未来制品预登记、由谁批准新工厂及哪些权限需要重新确认，须由负责人决定。

候选准备必须在旧 binding 可回退期间完成。新 generation 同时发布 auth、transport signer/profile、provider services 与模型 scopes；不能混用新 worker 和旧 adapter。删除 epoch 对账仍先于重新授权，不能复活已删除凭据。包贡献绑定和 non-chat operation 注册也需要纳入影响分析；本轮不扩展这些生产模块。

## 候选 A：candidate 关闭并重开 authority

接口草案：candidate 私有 `rebuildBindings(snapshot)`，复用 `openAuthAuthority({ directory, policy, host })` 和 `options.bindAuthAuthority(nextAuthority)`。安装生命周期写锁阻止新业务读取并等待现有 read/stream 完成；随后关闭旧 authority、以原 vault 目录重开、对账 purge epochs、注册全部获准 provider、重新发布请求 Map 与 scopes。

影响面：candidate、product-models、可信 factory 装配（production / extensions 接线），以及所有持有 authority 引用的宿主。关闭后必须重新绑定实际引用，不能只替换 candidate 的局部变量。该方法避免修改 auth 公共实现，但把一个包变更扩展到全体 provider 的认证生命周期。

取消与持久化：现有 `close()` 中止认证 jobs、refresh flights、credential leases，等待提交尾队列，调用非终态 adapter 的 cancel，关闭 vault。它不会统一持久化所有登录为 cancelled。重开 `restore()` 会将 pending 或不可恢复会话改为 `AUTH_RESTART_REQUIRED`，可恢复 waiting 会话仍可能保留；不能承诺重开等于全会话取消。若产品要求统一终止，应先经现有 `auth.cancel` 持久化终态，再 close。已提交账号与 revision 原样保留，删除 epoch 必须继续对账；不重登录、不复制明文凭据。

风险：全局登录中断；可恢复会话被旧 adapter cancel 后又由新 adapter 接续；已提交安装后新 authority 打不开导致整机 fail-closed；恢复时须基于持久化安装状态重新准备 factory，不能静默退回旧 digest。生命周期 read drain 覆盖的调用可先结束，但后台任务及外部持有 authority 的能力未必都受此锁约束。取消策略、恢复策略与账号保留都需要产品确认。

## 候选 B：auth 增加受控 replaceProvider

接口草案（仅私有宿主，不进入 RPC）：

```js
await authority.replaceProvider({
  packageId, providerId, expectedBindingId, bindingId,
  methods, adapter, callbackUris, requirements,
}, { signal })
```

`expectedBindingId` 对旧 generation 做 CAS；`bindingId` 是 candidate 将精确 artifact digest、scope 与 generation 核验后生成的 opaque 身份。auth 校验方法/adapter 后才进入替换；显式注销可用配套 `removeProvider({ packageId, providerId, expectedBindingId })`。是否合并为批量原子 `replaceProviders` 需在 implementation ADR 中决定；逐个替换失败时 candidate 仍必须保持写锁与 recovery-required，不能暴露半批状态。

影响面：auth 的 provider registry、jobs/flights/leases、session commit 防护与单元测试；candidate 的绑定发布、signer/profile/贡献注册；production 的获准 factory 解析；product-models 的 scopes 刷新。它超过原先只允许 candidate/product-models/extensions 的文件域，需要明确扩域授权。

取消与持久化：建议仅取消变更 scope 的未终态会话、refresh 和 lease；使用旧 adapter 做 cleanup，持久化会话终态成功后才发布新 adapter。每个认证/refresh job 捕获 binding generation，提交时再次核对，防止迟到结果落入新 generation。未变更 scope 保持运行。已有账号、credentialRef 与 revision 不因 adapter 替换而变化；不兼容凭据必须经声明迁移或要求重新登录，不能自行放宽准入。删除只撤销绑定时保留账号元数据，显式 delete 仍由 purge epoch 删除数据。

风险：同 schema 的 AuthMethod 并不证明新 adapter 可接续旧 privateState；methodDigest 当前也不包含 artifact 身份。必须明确取消而非误接续，或另定义经过审核的会话迁移协议。验证/取消持久化失败时保持旧 registration 或 fail-closed；不可先替换内存再写失败。改变 auth 状态机需要独立审查与故障注入。

## 模型目录与通知

建议 candidate 在安装写锁释放后发送一次稳定 generation 的变更通知，并提供只包含已验证、启用且具备获准 provider binding 的 scopes 读取入口。`product-models.refresh()` 每次读取这些 scopes，替换目录与 completion binding，卸载/禁用时移除条目。不得在写锁内部等待会反向 dispatch 的目录 listener，否则会遇到 `CANDIDATE_PACKAGES_CHANGING` 或等待环。

刷新期间又发生包变更时应记录 generation 并重试，避免现有 pending promise 合并吞掉更新；目录发布前复核 generation。产品模型目录列出的账号和 completion 派发仍须执行既有准入、账号 revision 和 artifact 身份验证。

## 验证计划与待确认项

1. 先将本 probe 的已复现结果转为修复后的正向集成测试：已启动 host 安装新包→认证→模型目录→completion；升级→重新绑定→原账号调用；回滚→恢复旧 binding。
2. 负向覆盖未知工厂、来源未批准、签名/制品 digest 不符、绑定 digest 不符、重复 scope、identity 排除、未授予网络/secret/signers，确认均不获得新权限。
3. 覆盖禁用/启用、卸载 retain/delete、重装、purge epoch、重启恢复；确认删除数据不复活，未提交安装不改变绑定。
4. 覆盖正在认证、waiting 可恢复会话、后台 refresh、credential lease、长流、取消、迟到 adapter 返回及 generation 竞争；按选定候选确认受影响范围。
5. 故障注入 factory 初始化、session cancel 持久化、vault 重开或 CAS、绑定发布失败，确认 recovery-required 与重新启动可恢复，且没有半批暴露。
6. 模型目录覆盖新 scopes、删除 scopes、通知在解锁后发出、并发 refresh 不丢 generation、账号过期续期与旧 picker 误调用。
7. 实施后运行 auth 定向测试、`node --test src/plugin-platform/tests/candidate-product.test.mjs src/plugin-platform/tests/product-models.test.mjs` 与 `node scripts/test-all.mjs --mode contributor --only native-product`；本轮只交 probe/设计，不把现有通过测试写成重绑已修复。

待负责人确认：采用 A 或 B、获准 factory 的来源与接口、登录中断范围、旧会话取消/迁移、失败后恢复策略，以及扩展到 auth/production/transport/operation/runtime 的必要文件域。在这些决策确认前不修改生产代码。
