import { getLocale } from '../i18n.mjs'

const REASON_MESSAGES = {
  REVISION_CONFLICT: ['工作流已被其他页面修改；可覆盖远端版本，或先复制本地修改再刷新。', 'This workflow was changed in another page. Overwrite the remote version, or copy your local changes before refreshing.'],
  WORKFLOW_TRIGGER_MISSING: ['需要一个开始节点。', 'Add a start node.'],
  WORKFLOW_OUTPUT_MISSING: ['需要一个输出节点。', 'Add an output node.'],
  WORKFLOW_CYCLE: ['图中存在循环，请使用循环节点。', 'The graph contains a cycle. Use a loop node instead.'],
  WORKFLOW_UNREACHABLE_NODE: ['存在未连接到开始节点的节点。', 'Some nodes are not connected to the start node.'],
  WORKFLOW_MODEL_REQUIRED: ['请为所有模型节点选择模型。', 'Choose a model for every model node.'],
  MODEL_RUNTIME_UNAVAILABLE: ['模型运行时暂不可用。', 'The model runtime is unavailable.'],
  MODEL_FAILED: ['模型调用失败。', 'The model call failed.'],
  MEMORY_UNAVAILABLE: ['记忆服务不可用。', 'The memory service is unavailable.'],
  KNOWLEDGE_UNAVAILABLE: ['知识库服务不可用。', 'The knowledge base service is unavailable.'],
  APPROVAL_UNAVAILABLE: ['人工审核不可用。', 'Human approval is unavailable.'],
  AI_PLAN_INVALID: ['AI 生成的工作流无效，请调整提示后重试。', 'The AI-built workflow is invalid. Adjust the prompt and try again.'],
  AI_PROMPT_INVALID: ['请输入有效的描述。', 'Enter a valid description.'],
  TEMPLATE_UNKNOWN: ['模板不存在。', 'The template does not exist.'],
  GRAPH_INVALID: ['工作流图无效。', 'The workflow graph is invalid.'],
  CODE_TIMEOUT: ['代码执行超时。', 'Code execution timed out.'],
  WORKFLOW_CODE_FAILED: ['代码执行失败。', 'Code execution failed.'],
  WORKFLOW_TOOL_UNAVAILABLE: ['所选工具不可用。', 'The selected tool is unavailable.'],
  WORKFLOW_TASK_DEPENDENCY: ['任务依赖引用了不存在的任务。', 'A task depends on a task that does not exist.'],
  WORKFLOW_TASK_CYCLE: ['任务依赖存在循环，请调整依赖关系。', 'Task dependencies contain a cycle. Adjust them and try again.'],
  WORKFLOW_TASK_DUPLICATE: ['任务 ID 重复。', 'Task IDs must be unique.'],
  WORKFLOW_DOCUMENT_TOO_LARGE: ['Markdown 文档过大。', 'The Markdown document is too large.'],
  MARKDOWN_INPUT_INVALID: ['请输入要转换的文字。', 'Enter text to convert.'],
  AI_TASKS_INVALID: ['AI 返回的任务规划无效，请重试。', 'The AI returned an invalid task plan. Try again.'],
  AI_TASKS_REQUIRED: ['请先生成或添加任务。', 'Generate or add tasks first.'],
  AI_TASK_MODE_INVALID: ['任务规划模式无效。', 'The task-planning mode is invalid.'],
  AI_MODEL_INVALID: ['AI 未返回可用的模型，已保留当前选择。', 'The AI did not return a usable model. The current selection was kept.'],
  AI_DOCUMENT_INVALID: ['Markdown 文档无效。', 'The Markdown document is invalid.'],
  AI_DOCUMENT_TOO_LARGE: ['Markdown 文档过大。', 'The Markdown document is too large.'],
  MODEL_NOT_CONFIGURED: ['尚未配置可用模型。', 'No model is configured yet.'],
  CLI_PLAN_UNAVAILABLE: ['CLI 计划服务暂不可用。', 'The CLI planning service is unavailable.'],
  CLI_CLIENT_NOT_READY: ['客户端尚未就绪，请先安装或接入本地网关。', 'The client is not ready. Install or connect it to the local gateway first.'],
  CLI_PLAN_TIMEOUT: ['CLI 生成超时，请重试或换一个模型。', 'CLI planning timed out. Retry or choose another model.'],
  CLI_PLAN_FAILED: ['CLI 生成失败，请检查客户端是否可用。', 'CLI planning failed. Check that the client is available.'],
  AGENT_MCP_UNAVAILABLE: ['Agent MCP 服务暂不可用。', 'The Agent MCP service is unavailable.'],
  AGENT_MCP_FAILED: ['配置 Agent MCP 失败，请重试。', 'Could not configure Agent MCP. Try again.'],
  CLIENT_RUNNING: ['请先停止运行中的客户端再修改 MCP 配置。', 'Stop the running client before changing MCP settings.'],
  CLIENT_NOT_READY: ['未找到可用的 CLI 客户端。', 'No usable CLI client was found.'],
  APPROVAL_NOTE_REQUIRED: ['请填写审批备注后再批准或拒绝。', 'Enter an approval note before approving or rejecting.'],
  RUN_INPUT_INVALID: ['运行输入无效，请检查后重试。', 'The run input is invalid. Check it and try again.'],
  RUN_INPUT_REQUIRED: ['请填写必填的运行输入。', 'Fill in the required run inputs.'],
  RUN_INPUT_TYPE: ['运行输入的类型不正确。', 'A run input has an invalid type.'],
  ACTIVE_RUN_LIMIT: ['当前运行中的工作流过多，请稍后重试。', 'Too many workflows are running. Try again shortly.'],
  AGENT_MCP_ROLLBACK_FAILED: ['回滚 Agent MCP 配置失败，请检查客户端配置。', 'Could not roll back the Agent MCP configuration. Check the client setup.'],
  WORKFLOW_INVALID: ['工作流内容无效，请检查后重试。', 'The workflow is invalid. Check it and try again.'],
}

const CONFIG_MESSAGES = {
  'WORKFLOW_CONFIG:output.value': ['输出节点的输出内容无效或过大。', 'The output node value is invalid or too large.'],
  'WORKFLOW_CONFIG:llm.json_unsupported': ['模型节点不支持强制 JSON 输出，请移除 JSON 设置。', 'Model nodes do not support forced JSON output. Remove the JSON setting.'],
  'WORKFLOW_CONFIG:approval.noteRequired': ['审批节点的“必须填写备注”设置无效。', "The approval node's note-required setting is invalid."],
  'WORKFLOW_CONFIG:trigger.input_required': ['开始节点输入项的“必填”设置无效。', "A start input's required setting is invalid."],
  'WORKFLOW_CONFIG:trigger.input_type': ['开始节点输入项的类型无效。', 'A start input has an invalid type.'],
}

const CONFIG_FALLBACK_MESSAGES = ['工作流节点配置无效，请检查节点设置。', 'A workflow node configuration is invalid. Check the node settings.']
const INVALID_INPUT_MESSAGES = ['输入内容无效，请检查后重试。', 'The input is invalid. Check it and try again.']

const CODE_MESSAGES = {
  LH_BUSY: ['操作繁忙或版本冲突，请稍后重试。', 'The operation is busy or the workflow has a revision conflict. Try again shortly.'],
  LH_NOT_READY: ['所需服务尚未就绪。', 'A required service is not ready.'],
  LH_CANCELLED: ['操作已取消。', 'The operation was cancelled.'],
}

export function hasWorkflowErrorReason(code) {
  return typeof code === 'string' && (Object.hasOwn(REASON_MESSAGES, code)
    || Object.hasOwn(CONFIG_MESSAGES, code)
    || code.startsWith('WORKFLOW_CONFIG:')
    || Object.hasOwn(CODE_MESSAGES, code))
}

export function workflowError(reason, locale = getLocale()) {
  const english = locale === 'en' ? 1 : 0
  const value = reason && typeof reason === 'object'
    ? /** @type {{ code?: string; message?: string; details?: { reason?: string } }} */ (reason)
    : {}
  const detailReason = typeof value.details?.reason === 'string' && /^[A-Za-z][A-Za-z0-9_:.-]{0,120}$/.test(value.details.reason)
    ? value.details.reason
    : ''
  if (detailReason) {
    const messages = Object.hasOwn(REASON_MESSAGES, detailReason)
      ? REASON_MESSAGES[detailReason]
      : Object.hasOwn(CONFIG_MESSAGES, detailReason) ? CONFIG_MESSAGES[detailReason] : null
    if (messages) return messages[english]
    if (detailReason.startsWith('WORKFLOW_CONFIG:')) return CONFIG_FALLBACK_MESSAGES[english]
  }
  if (typeof value.code === 'string') {
    if (Object.hasOwn(CODE_MESSAGES, value.code)) return CODE_MESSAGES[value.code][english]
    if (value.code === 'LH_INVALID_INPUT') return INVALID_INPUT_MESSAGES[english]
  }
  if (value.message === 'LH_INVALID_INPUT') return INVALID_INPUT_MESSAGES[english]
  if (value.message) return value.message
  return english ? 'Workflow operation failed. Please retry.' : '工作流操作失败，请重试。'
}
