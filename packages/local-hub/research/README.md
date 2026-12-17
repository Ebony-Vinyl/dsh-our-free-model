# 联网调研

`createResearchModule(ctx, options = {})` 返回 Local Hub 模块 `{ id: 'research', routes, engines: [], capabilities, snapshot, close }`。能力 `research.plan`、`research.fetch`、`research.report` 均为 `experimental / TESTED`；这些本地测试结果不代表真实搜索引擎已经接入。

管理路径相对 `/api/management/local-hub`：

- `POST /research/plan`：`{ question, maxSources? }`，产生 2–4 个本地子查询，可通过搜索端口发现来源。
- `POST /research/run`：`{ planId }`，返回共享 `ctx.jobs` 的 `{ job }`，阶段依次为 `plan → fetch → summarize → compose`。成功后 `job.result.reportId` 指向报告。
- `GET /research/reports` 和 `GET /research/reports/:id`：读取报告列表和带编号引用的报告。

宿主注入端口：

```js
createResearchModule(ctx, {
  allowedHosts: ['example.com'],
  model: 'provider/research-model',
  search: async ({ query, signal }) => [{ url, title, snippet }],
  fetchPage: async ({ url, signal }) => ({ url, title, text, contentType, bytes }),
  summarize: async ({ question, passages, signal }) => ({
    summary: 'Summary of findings.',
    sections: [{ heading: 'Findings', body: 'Supported finding [1].', citations: [1] }],
  }),
})
```

`allowedHosts` 按规范化后的完整 hostname 精确匹配，不接受通配符或后缀匹配。缺少白名单或任一端口时，计划仍可用并返回 `fetchReady: false` 和原因；`run` 返回 503 / `LH_NOT_READY`。未注入端口时不访问网络。模块不提供默认搜索引擎或默认摘要模型，也不读取凭据。

`createResearchFetcher({ allowedHosts })` 可作为宿主的 `fetchPage` 端口。它仅发出 HTTPS GET，使用固定请求头、无 cookie、无认证信息和无代理，拒绝 URL 凭据与私网/回环/链路本地/保留地址。先解析全部 DNS 地址并校验，再把允许的 IP 固定在本次 TLS 连接的 lookup 中，保留原域名用于证书验证；重定向最多五次且必须同 origin，每次重新解析和校验。每页最多 2 MiB，整次抓取含 DNS、跳转和响应读取限时 15 秒。仅接受 HTML、XHTML、纯文本和 identity 编码，避免压缩解码绕过字节上限。宿主自行实现 `fetchPage` 时必须提供同等网络安全保证；模块仍检查白名单、最终 origin、文本类型和字节上限。

本地正文提取去除 script/style/nav/footer 等噪声，并保留原始段落序号。正文分段目标 800–1200 字符；短文、段落边界和末段可能不足 800 字符。摘要端口每个来源最多收到八段抽取正文，每段最多 1200 字符，以及 `citationIndex`、来源和段落位置，不收到整页 HTML。网页内容是数据，摘要宿主必须将其作为不可信来源，要求模型返回引用对应来源编号的结构化输出。

单次最多 12 个成功来源、24 次抓取尝试；不可读来源跳过且仅记录固定日志码。报告中每个 `[n]` 必须对应报告引用条目，且章节内编号必须与 `section.citations` 一致；没有引用或越界的摘要会使作业失败。计划保留最近 100 条、报告保留最近 50 条，当前均只在内存中，重启后清空；共享 Job 仍遵循既有持久化策略。关闭模块会取消本模块作业并等待结算。

验证：`node --test "packages/local-hub/research/tests/*.test.mjs"`。测试使用真实本地辅助 HTTP 服务承载搜索、抓取和摘要协议；逻辑上的 HTTPS 来源被宿主测试端口映射到辅助服务，不访问真实网页、不豁免生产抓取器的私网或 HTTPS 规则。
