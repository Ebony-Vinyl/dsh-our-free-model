import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const WORKFLOWS_MCP_SERVER = 'ofm-workflows'
export const WORKFLOWS_MCP_INSTRUCTION = 'ofm-workflows-instructions'
export const WORKBENCH_BRIDGE_SCRIPT = fileURLToPath(new URL('../mcp/bridge.mjs', import.meta.url))

export const WORKFLOWS_AGENT_INSTRUCTION = [
  'OFM Workflow Studio is connected through the MCP server `ofm-workflows`.',
  'When the user asks to plan a project, break work into tasks, draw a task dependency graph, estimate task difficulty, or build an AI workflow:',
  '1. Call `ofm-workflows/plan` with a concise `prompt` and/or the user Markdown in `document`. `save` defaults to true, so the workflow is stored in OFM Workflow Studio.',
  '2. Use the returned `workflowId`, `tasks`, `dependsOn`, `difficulty` and `document` to summarise or refine the plan. Use `ofm-workflows/get` to read a saved workflow and `ofm-workflows/save` to replace or update it.',
  '3. Use `ofm-workflows/set_task_status` to move tasks between todo, in_progress, pending_acceptance, done and blocked.',
  '4. Use `ofm-workflows/list` to discover existing workflows before creating duplicates.',
  'Keep task dependencies acyclic. Never put credentials or absolute local paths in workflow text.',
  'After saving, tell the user the workflow name and that the dependency view is available in OFM Workflow Studio -> Tasks.',
].join('\n')

export function workflowsMcpResources({ bindingPath, nodePath = process.execPath } = {}) {
  if (typeof bindingPath !== 'string' || !path.isAbsolute(bindingPath)) throw new Error('WORKFLOWS_MCP_BINDING_REQUIRED')
  return [
    {
      kind: 'mcp',
      name: WORKFLOWS_MCP_SERVER,
      content: JSON.stringify({
        mcpServers: {
          [WORKFLOWS_MCP_SERVER]: {
            command: nodePath,
            args: [WORKBENCH_BRIDGE_SCRIPT, '--service', 'workflows', '--binding', bindingPath],
          },
        },
      }),
    },
    { kind: 'prompt', name: WORKFLOWS_MCP_INSTRUCTION, content: WORKFLOWS_AGENT_INSTRUCTION },
  ]
}
