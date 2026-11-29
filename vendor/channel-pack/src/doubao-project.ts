/**
 * 豆包「项目」绑定。
 *
 * 豆包会话与项目的绑定发生在**创建时**：新建会话的 `/chat/completion` 请求在
 * `option.conversation_init_option.project_id` 里带上项目 id，并重复在
 * `ext.general_task_param.task_input_json.project_context`。会话建好后再调用
 * `/im/project/move_conversation` 补挂会被服务端以 `712017004`（违反约束条件）
 * 拒绝（2026-11-29 实测），所以这里只负责把「目标项目」解析成请求字段，不在
 * 会话创建后搬移，也不在聊天链路里调项目接口。
 *
 * 项目由用户在豆包侧栏自行创建；插件只按 `DSH_DOUBAO_PROJECT_ID` 绑定，
 * 不替用户建项目，避免一条聊天请求顺带产生账号侧写操作。
 *
 * @module doubao-project
 */

/** 写进创建请求的项目绑定。 */
export interface DoubaoProjectBinding {
  projectId: string
  projectName?: string
}

/** 目标项目配置；`projectId` 缺失表示不绑定。 */
export interface DoubaoProjectTarget {
  projectId?: string
  projectName?: string
}

/**
 * 从环境变量读取目标项目。
 *
 * `DSH_DOUBAO_PROJECT_ID` 必须是 10–20 位纯数字：豆包项目 id 本身就是这个形状，
 * 传错时宁可这一轮不绑定，也不要把一个坏 id 塞进请求体。
 * `DSH_DOUBAO_PROJECT_NAME` 只用于 `project_context` 的展示名与日志，不参与查找。
 */
export function doubaoProjectTarget(
  env: NodeJS.ProcessEnv = process.env,
  override: DoubaoProjectTarget = {},
): DoubaoProjectTarget {
  const rawId = (override.projectId ?? env.DSH_DOUBAO_PROJECT_ID ?? '').trim()
  const name = (override.projectName ?? env.DSH_DOUBAO_PROJECT_NAME ?? '').trim()
  return {
    .../^\d{10,20}$/.test(rawId) ? { projectId: rawId } : {},
    ...name === '' ? {} : { projectName: name },
  }
}

/**
 * 解析这一轮要绑定的项目；没有合法 id 时返回 undefined，调用方按普通聊天发送。
 *
 * 同步、无网络：项目 id 是配置项，不需要每轮去列表里查；这也让首字延迟与
 * 是否开启项目无关。
 */
export function resolveDoubaoProject(
  env: NodeJS.ProcessEnv = process.env,
  override: DoubaoProjectTarget = {},
): DoubaoProjectBinding | undefined {
  const target = doubaoProjectTarget(env, override)
  if (target.projectId === undefined) return undefined
  return {
    projectId: target.projectId,
    ...target.projectName === undefined ? {} : { projectName: target.projectName },
  }
}
