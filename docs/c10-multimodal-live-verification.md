# 多模态离线核验

EAC 模型服务升级中，暂时不可用。旧版的在线验证命令已停用，不读取本机密钥或音频，也不发起在线试调。
过往记录不能证明当前服务可用。请勿在问题报告中粘贴密钥或用户媒体。

在仓库根目录运行以下离线检查。

```sh
node scripts/verify-multimodal-live.mjs --dry-run
node scripts/multimodal-gateway-test.mjs
node scripts/eac-capability-catalog-test.mjs
```

第一项用本机回环替身检查停用请求不会外发。第二项覆盖对话、流式响应、语音、独立端管理接口与宿主入口，验证停用路径返回 HTTP 503 和 `eac_service_unavailable`，同时验证本地视觉附件仍可用。最后一项检查能力表、选单过滤和旧配置迁移。
