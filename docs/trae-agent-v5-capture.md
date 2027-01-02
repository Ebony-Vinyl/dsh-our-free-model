# agent-v5 请求抓包与续接证据

本文记录 `agent-v5` 通道（`POST /api/agent/v5/generate`）的真实请求形态，以及
跨轮 / 轮内续接在字节层面的差异。样本已脱敏，放在 [samples/v5-capture/](samples/v5-capture/)。

## 1. 开关与落盘

抓包默认关闭，开关文件 `<DSH_HOME>/channel-pack/trae-v5-capture.json`：

```json
{ "on": true, "dir": "/root/.dsh/v5-capture" }
```

也支持环境变量 `DSH_TRAE_V5_CAPTURE_DIR`。每笔清求写一对文件：

```
<ISO 时间>-<序号>-request.json   // url / pin / requestedAt / payloadBytes / httpStatus / payload 明文
<ISO 时间>-<序号>-response.sse   // 上游原始 SSE
```

请求体里**不含 token**（只含 `pin` / `requestedAt` 两个密封头字段），`payload`
是明文 JSON。即便如此，样本仍做了一次脱敏：`context_id`、`history_id_list`、
`turn` 三元组、`unique_user_id` 一律替换为占位符，长文本与工具 schema 截断。

## 2. 三个样本

| 文件 | 真实请求体 | 说明 |
|---|---|---|
| [cross-turn-resume.request.json](samples/v5-capture/cross-turn-resume.request.json) | 1,895 B | 跨轮续接：38 个 `history_id_list` + `context_id`，`run_context` 完全不发，`input` 只有一条新消息 |
| [tool-results.request.json](samples/v5-capture/tool-results.request.json) | 6,521 B | 轮内续接：只回送本笔工具结果 + `context_id` + 2 个锚点 |
| [full-turn.request.json](samples/v5-capture/full-turn.request.json) | 565,363 B | 首笔全量：压平历史 400,226 字 + `run_context.capabilities` 81,089 B，两者均已截断 |
| [turn-response.sse](samples/v5-capture/turn-response.sse) | — | 响应帧摘录：`context_config` / `history` / `token_usage` / `request_completion` |

## 3. 字节构成

首笔全量（565,363 B）：

| 字段 | 字节 | 占比 |
|---|---|---|
| `run_context.capabilities`（工具声明 + 技能目录） | 81,089 | 14.3% |
| `input.user_message.text_content`（压平历史） | 400,226 字 | 70.8% |
| 其余壳字段 | ~4 KB | <1% |

续接命中（1,895 B）：上表前两行全部为 0，只剩 `turn` + `context_id` +
`history_id_list` + 一条新消息。

即：**跨轮续接的收益不是省下“历史”，是省下历史 + 整份工具声明。**

## 4. 服务端确实加载了历史

续接轮请求体只有 1,895 B，但响应里的 `token_usage.prompt_tokens` 是 174,063：

```
01-26-31-981  payload 1,812 B  hids=36  prompt_tokens=172,392
01-27-13-759  payload 1,895 B  hids=38  prompt_tokens=174,063
```

`prompt_tokens` 逐轮单调递增，且与完整历史量同数量级，说明上游按
`history_id_list` 累计加载了完整上下文。之前把续接轮的 `prompt_tokens`
（只算新发部分）当成“服务端回放量”，才误判成“上下文被清空”。

## 5. 跨轮续接的四道前置条件

漏一个就 403 `5100013`：

1. `conversation_id` 跨轮固定（换它 → `5100013 context conversation does not match`）；
2. `turn` 三元组（`user_message_id` / `conversation_id` / `agent_run_id`）整组复用
   （单改 `agent_run_id` → `5100013 context scope does not match`）；
3. 回送 `context_id` + `history_id_list`；
4. 当轮工具声明与快照一致（声明一变就退回全量，否则新工具永远发不上去，又不报错）。

## 6. 复现

```bash
# 开抓包
echo '{"on":true,"dir":"/root/.dsh/v5-capture"}' > "$DSH_HOME/channel-pack/trae-v5-capture.json"

# 看某一笔的形态
python3 - <<'PY'
import json, glob
for p in sorted(glob.glob('/root/.dsh/v5-capture/*-request.json'))[-10:]:
    d = json.load(open(p)); pl = d.get('payload') or {}
    inp = pl.get('input') or {}
    kind = list(inp.keys())[0] if inp else '?'
    print(p.rsplit('/',1)[-1][:23], d.get('payloadBytes'), kind,
          'hids=', len(pl.get('history_id_list') or []))
PY
```

判据：`user_message` 笔的 `payloadBytes` 在 1–5 KB 且 `hids > 0` 就是跨轮命中；
500 KB 量级就是退回了全量。

> 抓包内容来自本机真实账号的真实会话，发布前已逐字脱敏；但不能保证当时的上游
> 行为永远不变，只代表 2027-01-01 的观测。
