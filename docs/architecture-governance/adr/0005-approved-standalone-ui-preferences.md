# ADR-0005：独立端 UI 偏好的 localStorage 白名单

- 状态：Accepted
- 日期：2026-12-20

独立端 UI 可以把少量非权威的界面偏好保存在 `localStorage`，但不得保存凭据、业务状态或后端数据的唯一副本。所有键必须同时出现在架构治理门白名单、架构 README 和本 ADR 中。

批准键：

1. `ofm-lang`：界面语言。
2. `ofm-theme`：亮/暗主题。
3. `ofm-motion`：动效开关。
4. `ofm-workflow-plan-model`：工作流规划对话框上次选择的模型 id；后端仍校验模型可用性，缺失时回退到默认模型。
5. `ofm-code-review-workspace`：代码审查页面上次查看的 workspace UUID；服务端仍是工作区与权限的权威，失效 id 回退到第一个 workspace。
6. `ofm-agent-graph-view`：Agent 图谱的卡片/树形视图选择。
7. `ofm-agent-graph-fold`：Agent 图谱是否折叠已完成节点。
8. `ofm-agent-graph-follow`：Agent 图谱是否自动跟随活动节点。
9. `ofm-agent-favorites`：客户端模型选择器中的收藏模型 id 列表；仅影响展示与筛选，不改变模型可用性。

约束：

- 这些值只影响展示和默认选项，不构成授权、持久化记录或跨设备同步。
- 读取失败、存储不可用或值无效时必须回退到安全默认值。
- 治理门检查字面量 `getItem`/`setItem`/`removeItem` 键，以及以 `KEY`/`STORAGE` 结尾、值为 `ofm-*` 的常量，避免通过变量间接绕过白名单。
