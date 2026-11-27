# OFM 反馈服务

插件内「反馈与许愿」的接收端。零依赖 Node，一个 JSON 文件存数据。

## 为什么独立部署

反馈与推理网关没有任何共享状态：网关崩了反馈照收，反馈服务发版也不该重启
网关。所以它是独立进程、独立端口，由反向代理挂在同一个域名下的 `/feedback/*`。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查，`configured` 表示 GitHub 登录是否可用 |
| POST | `/api/auth/start` | 发起 GitHub device flow，返回 `userCode` 与验证地址 |
| POST | `/api/auth/poll` | 轮询授权结果；成功后发放本服务令牌（一次性） |
| POST | `/api/feedback` | 提交反馈，需要 `Authorization: Bearer <令牌>` |

## 部署

```bash
GITHUB_CLIENT_ID=<oauth app client id> \
FEEDBACK_DATA_DIR=/var/lib/ofm-feedback \
PORT=4319 node server.mjs
```

`GITHUB_CLIENT_ID` 对应的 OAuth App 必须在 GitHub 后台勾选
**Enable Device Flow**，否则 `start` 会返回 `device_flow_disabled`。
本服务不需要 `GITHUB_CLIENT_SECRET` —— device flow 的公共客户端模式不校验它。

### 反向代理与限流归属

`/api/auth/start` 按客户端地址限流（`START_PER_IP_PER_HOUR`），因为每次调用都
消耗全体用户共用的 GitHub device-code 配额。客户端地址**只在对端是受信代理时**
才从 `X-Forwarded-For` 读取，且取**最右侧**那一跳（那是代理自己写入的；左侧全部
由调用方控制）。对端默认受信的是回环地址，足以覆盖 README 里
`proxy_pass http://127.0.0.1:4319` 的部署方式。

`CF-Connecting-IP` **不参与判定**：它是单值头、没有追加语义，只有一份到达本进程时
无法区分「CDN 写的」和「调用方自己发的」，优先采信等于把桶键交回调用方。前面有
CDN 时请让代理把真实客户端折进 `X-Forwarded-For`（nginx 的 `real_ip` 模块：
`set_real_ip_from <CDN 段>; real_ip_header CF-Connecting-IP;`）。

代理不在本机时，用 `FEEDBACK_TRUSTED_PROXIES` 显式列出它的地址（逗号分隔），
否则所有请求会共用代理自身地址这一个桶，限流形同按代理总量限制：

```bash
FEEDBACK_TRUSTED_PROXIES=10.0.0.12,fd00::12
```

数据按 UTC 日期分目录：`$FEEDBACK_DATA_DIR/2026-11-14/<id>.json`。
备份就是 `cp -r`。文件权限 0600，目录 0700。

## 隐私

落盘内容只有：GitHub 数字 id、login、反馈类型、标题、正文、客户端版本与平台。
**不存任何令牌** —— GitHub 的 access token 用完即弃，本服务令牌只存在内存里，
服务重启后全部失效（用户重新登录即可）。
