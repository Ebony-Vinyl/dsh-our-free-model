# ADR-0004：Local Hub 权威与现有运行时接线

- 状态：Accepted for implementation; real engines remain experimental until verified
- 日期：2026-12-12

Local Studio 是 standalone/desktop 内的本地模型管理功能。它不创建第二个服务、推理内核、账号账本或 provider 配置库。

1. `packages/local-hub/registry.mjs` 是显式模块、引擎、路由和能力注册权威。模块工厂返回 `{id,routes,engines,capabilities,snapshot,close}`。不扫描用户目录、不执行下载的 JavaScript。
2. `contracts.mjs` 固定 DTO 和错误码。`available` 能力必须带 `VERIFIED-REAL` 证据引用；合成测试不能提升真实能力。
3. `jobs.mjs` 是长操作状态机；`events.mjs` 提供有界重放；`store.mjs` 只存 hub 私有记录并复用 `helpers/filesystem.mjs` 的安全目录、锁和原子写入。
4. B1 的 downloads/catalog 域负责大文件恢复、hash 与签名准入。它复用已有文件系统与 Ed25519 权威；Magpie 发布格式保留原域，不被另一个引擎套用。
5. `api.mjs` 由 management 挂载到 `/api/management/local-hub/*`，全部受特权会话 fence 保护。forwardKey 单独不能安装、启动或编辑配置。
6. `gateway.mjs` 通过 `src/local-models.js` / `src/aggregate.js` 暴露 `ofm_local/<model>`。引擎连接和临时凭据只经宿主回调使用，不落设置、不进入 UI DTO、不回环到公共 OFM 网关。

现有 local-models、multimodal、audio-http、MCP、可选 Magpie 继续各司其职。新模块不得复制这些语义；用户自选外部进程不等于可再分发推理库或权重。新代码不引入运行依赖、默认出网或遥测。
