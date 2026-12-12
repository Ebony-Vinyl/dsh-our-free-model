# ADR-0003：首次启动的 ACL 与内置包安装预算

- 状态：Accepted
- 日期：2026-12-06

## 背景

3.0.0 起，独立端首次启动会通过安装 store 装入 22 个内置包。实测在负载较高的 Windows 机器上：

- 单次 `Get-Acl` PowerShell 启动可超过 10s；
- 22 包的 plan/apply（逐文件摘要与 SDK 校验）可超过 60s。

原实现把 ACL 检查超时设为 10s、安装默认超时设为 60s，于是慢机器会把「合法但慢」误报为 `AUTH_STORAGE_UNSAFE` / `INSTALL_CANCELLED`，首次启动直接失败。

## 决策

1. `auth/security.mjs`、`install/disk.mjs`、`helpers/filesystem.mjs` 的 ACL/文件系统 PowerShell 调用上限提高到 30s。
2. 内置 bundle 的首次 plan/apply 使用 300s（store 允许的最大值）；公开安装 RPC 仍保留 60s 默认。
3. 这些是上限，不是预期延迟；真正卡死的操作仍会被有限预算终止。

## 后果

- 慢机器上首次启动不再因 ACL/安装预算误报失败。
- 公开 RPC 的 60s 语义不变，避免把用户发起的单包操作无限拖长。
- 测试套件的 Windows 集成预算同步提高；这是测试超时，不是产品放宽授权。
