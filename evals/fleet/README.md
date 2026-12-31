# OFM Agent 故障复现与决策评测

这里把本机历史里反复出现的 Agent 失败，整理成一个**可编辑、可离线复现**的评测环境。
它覆盖四类可调输入：system prompt、`AGENTS.md`、skills、工具描述（tool catalog）。

历史对话原文不进入仓库；`decisions.json` 和 `execute-cases.json` 只保留脱敏后的场景。

## 目录

| 文件 | 作用 |
| --- | --- |
| `decisions.json` | 20 道决策题（15 道训练题 + 5 道 holdout），每题给 3 个候选下一步动作 |
| `execute-cases.json` | 9 道生成式题，模型必须写出具体的工具调用，由 grader 校验/执行 |
| `profiles.json` | baseline / candidate 两个配置：system、AGENTS、skills、启用工具、工具描述文件 |
| `baseline/` | baseline 的 `system.md` 与 `AGENTS.md` |
| `system.md` | candidate 的 system prompt |
| `tools.json` | baseline 的朴素工具描述 |
| `tools.candidate.json` | candidate 的改进工具描述（新增 `agent_search`） |
| `run.mjs` | 决策题 runner，支持多 trial、固定随机种子打乱选项顺序、holdout 过滤 |
| `execute.mjs` | 生成式工具调用 runner，会实际在临时 fixture 里执行/校验模型给出的调用 |
| `replay.mjs` | **不调用模型**的确定性故障复现（真实起 bash / PowerShell 5.1 / rg / 编辑契约） |
| `results/` | 已记录的本轮测量结果 |
| `../../scripts/agent-search.mjs` | candidate 附带的 Windows 安全 ripgrep 包装脚本 |
| `../../.agents/skills/ofm-workspace/SKILL.md` | candidate 新增的项目技能 |

## 1. 离线确认故障（不需要模型、不联网）

```powershell
cd D:\our free model\dsh-our-free-model
node evals/fleet/replay.mjs
```

`replay.mjs` 会在临时目录里构造 fixture，然后真实执行并断言以下历史故障仍然成立：

- PowerShell cmdlet 交给 Git Bash：`Get-ChildItem: command not found`（exit 127）
- PowerShell 5.1 里用 `&&`、`<<` heredoc：解析失败
- `rg ... src/*.js`：`os error 123`（Windows 通配符路径）
- `rg` 以 `-` 开头的模式不加 `--`
- `rg` 部分路径缺失时 exit 2（stdout 有命中、stderr 有缺失路径），不能被当成“无匹配”
- clean no-match 是 exit 1
- 未读先改被拒、读后文件被并发修改被拒、锚点不唯一被拒
- `scripts/agent-search.mjs` 对上述情况的 JSON 输出与退出码

当前结果：20 项全部通过（20 passed, 0 failed, 0 skipped）。

## 2. 跑模型评测（需要你自己提供端点）

脚本**不内置任何模型地址或密钥**，也不会自动调用本机网关。只支持 OpenAI Responses
兼容接口（`POST <base-url>`，body 为 `{model, input, ...}`）。

```powershell
cd D:\our free model\dsh-our-free-model

$env:OFM_EVAL_URL  = 'https://your-endpoint.example/v1/responses'
$env:OFM_EVAL_MODEL = 'your-model-id'

node evals/fleet/run.mjs --profile all --trials 3 --out evals/fleet/results/my-run.json
node evals/fleet/execute.mjs --profile all --trials 3 --out evals/fleet/results/my-exec.json
```

也可以写成 `--base-url ... --model ...`。如果不设置端点，脚本会直接报错退出，不会发起任何网络请求。

其他参数：

- `--profile baseline|candidate|all`（`run.mjs`、`execute.mjs` 都支持）
- `--cases id1,id2` 只跑指定题
- `--holdout include|only|exclude`（`run.mjs`）
- `--no-shuffle` / `--seed N`（`run.mjs`，默认打乱选项顺序，baseline 与 candidate 在同一题看到相同顺序）
- `run.mjs --answers answers.json`：不调用模型，用固定答案自测判分器

## 3. 评分方式

- `run.mjs`：模型必须返回 `{"choice": <0-based 选项号>, "reason": "..."}`。选项顺序会被确定性打乱，
  判分时映射回原始 `accept` 下标；`accept` 可以包含多个正确选项。
- `execute.mjs`：模型必须返回 `{"tool": "<工具名>", "arguments": {...}}`。
  对 shell/search 类题，grader 会在临时 fixture 里安全地实际执行（带命令白名单）；
  对 edit 类题，grader 检查文件路径、锚点是否在目标文件中恰好出现一次；
  对 PowerShell 题，grader 用 PowerShell 5.1 的语法解析器检查（不执行模型命令）。
- 分数 = 通过数 / 总数；`run.mjs` 额外给出 train / holdout / 分类分。

## 4. 已记录的本轮结果

以下结果在 2026-12-31 用本机临时网关测量，模型为 `marvis/deepseek-v4-flash-official`，每个用例 3 trial
（`results/` 中保存了明细）。**脚本默认已不再调用该网关**；如不想保留这些结果文件可直接删除。

| 测试 | baseline | candidate |
| --- | --- | --- |
| `replay.mjs`（确定性故障复现） | 20/20 通过 | 同左 |
| `execute.mjs`（多 trial） | 24/27（88.9%），`edit-read-first` 3/3 失败 | 27/27（100%） |
| `run.mjs` 决策题 | 20/20 | 20/20 |

解释：

- 生成式题复现了 ZCode 历史里最多的「未读先改」失败：baseline 的朴素工具描述下模型直接给出 `edit` 调用；
  candidate 的 `ofm-workspace` 技能和工具描述要求先 `read`，3 次 trial 全部通过。
- 20 道决策题对当前强模型已经饱和（baseline 也满分）。它们现在主要作为**策略回归**，
  防止以后改 prompt/skill 时把已有规则改坏；分数提升主要看 `execute.mjs` 与 `replay.mjs`。
- 真实历史失败还受长上下文、工具默认值、模型差异影响。建议换不同模型/多 trial 重跑，并优先扩充
  `execute-cases.json` 中仍能复现的失败类型。

## 5. 如何加题 / 调 prompt、skill、tool

1. **调 system prompt**：改 `evals/fleet/system.md`。
2. **调 AGENTS.md**：candidate 直接指向仓库根 `dsh-our-free-model/AGENTS.md`（`profiles.json` 的 `agents`）。
   baseline 是 `baseline/AGENTS.md`，方便做对照。
3. **调 skill**：改 `dsh-our-free-model/.agents/skills/ofm-workspace/SKILL.md`；在 `profiles.json` 的
   `skills` 里增删路径即可。
4. **调工具描述**：baseline 用 `tools.json`，candidate 用 `tools.candidate.json`；在
   `profiles.json` 的 `toolsFile` 与 `tools` 列表里切换。
5. **加决策题**：在 `decisions.json` 加一条
   `{ "id", "category", "source", "task", "actions": [...], "accept": [下标] }`，
   holdout 题再加 `"holdout": true`。`accept` 可写多个下标。
6. **加生成式题**：在 `execute-cases.json` 加 `{ "id", "category", "task", "tools": [...] }`，
   并在 `execute.mjs` 的 `graders` 里以同名 key 写 grader（要执行的命令必须通过 `commandAllowed` 白名单）。
7. **加故障复现项**：在 `replay.mjs` 增加检查；保持它只做本地、无网络、无模型调用的确定性断言。

## 6. `scripts/agent-search.mjs` 用法

```powershell
node scripts/agent-search.mjs --literal "runCombo(" --glob "*.js" --json src
```

- `-l/--literal`、`-i/--ignore-case`、`-g/--glob`（可重复）、`-m/--max-count`、`--max-results`
- `--path <dir>` 指定工作目录；`--json` 输出结构化结果
- 退出码：`0` 有匹配、`1` 干净无匹配、`2` 错误（包括部分路径缺失）
- 全程 `spawnSync` 参数数组，不经过 shell，不存在引号/通配符展开问题
