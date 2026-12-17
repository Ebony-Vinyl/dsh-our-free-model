import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isRecord } from '../../contracts.mjs'
import { mediaFail } from '../errors.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const schemas = JSON.parse(await readFile(new URL('../workflows/schemas.json', import.meta.url), 'utf8'))
export const WORKFLOW_SCHEMAS = Object.freeze(schemas)
const coreClasses = new Set(schemas.flatMap(schema => schema.class_types))

export function validateWorkflow(graph, objectInfo) {
  if (!isRecord(graph) || !isRecord(objectInfo) || !Object.keys(graph).length || Object.keys(graph).length > 100) mediaFail('WORKFLOW_INVALID')
  const visiting = new Set(), visited = new Set()
  function visit(id) {
    if (visited.has(id)) return
    if (visiting.has(id)) mediaFail('WORKFLOW_INVALID')
    const node = graph[id]
    if (!isRecord(node) || !coreClasses.has(node.class_type) || !isRecord(node.inputs)) mediaFail('NODE_UNAVAILABLE')
    const info = objectInfo[node.class_type]
    if (!isRecord(info) || info.python_module && !/^(?:nodes|comfy_extras\.[a-zA-Z0-9_.]+)$/.test(info.python_module)) mediaFail('NODE_UNAVAILABLE')
    const required = info.input?.required ?? {}, optional = info.input?.optional ?? {}, fields = { ...required, ...optional }
    for (const key of Object.keys(required)) if (!Object.hasOwn(node.inputs, key)) mediaFail('WORKFLOW_INVALID')
    visiting.add(id)
    for (const [key, value] of Object.entries(node.inputs)) {
      if (!Object.hasOwn(fields, key)) mediaFail('WORKFLOW_INVALID')
      const [type, rules = {}] = fields[key]
      if (Array.isArray(value)) {
        if (value.length !== 2 || typeof value[0] !== 'string' || !Number.isInteger(value[1]) || value[1] < 0 || !graph[value[0]]) mediaFail('WORKFLOW_INVALID')
        const sourceInfo = objectInfo[graph[value[0]].class_type], outputType = sourceInfo?.output?.[value[1]]
        if (!outputType || typeof type === 'string' && type !== '*' && outputType !== '*' && type !== outputType) mediaFail('WORKFLOW_INVALID')
        visit(value[0])
      } else if (Array.isArray(type)) {
        if (!type.includes(value)) mediaFail(['ckpt_name', 'unet_name', 'clip_name', 'clip_name1', 'clip_name2', 'vae_name', 'model_name'].includes(key) ? 'MODEL_MISSING' : 'WORKFLOW_INVALID')
      } else {
        if (type === 'INT' && !Number.isSafeInteger(value) || type === 'FLOAT' && !Number.isFinite(value) || type === 'STRING' && typeof value !== 'string' || type === 'BOOLEAN' && typeof value !== 'boolean') mediaFail('WORKFLOW_INVALID')
        if (typeof value === 'number' && (rules.min !== undefined && value < rules.min || rules.max !== undefined && value > rules.max)) mediaFail('WORKFLOW_INVALID')
      }
    }
    visiting.delete(id); visited.add(id)
  }
  for (const id of Object.keys(graph)) if (!/^[a-zA-Z0-9_-]{1,60}$/.test(id)) mediaFail('WORKFLOW_INVALID'); else visit(id)
  return true
}
function parameter(value, name, spec) {
  if (spec.type === 'integer' && !Number.isSafeInteger(value) || spec.type === 'number' && !Number.isFinite(value) || spec.type === 'string' && typeof value !== 'string') mediaFail('INVALID_INPUT')
  if (typeof value === 'string' && (value.length > (['prompt', 'negative'].includes(name) ? 12000 : 200) || value.includes('\0'))) mediaFail('INVALID_INPUT')
  if (['width', 'height'].includes(name) && (value < 64 || value > 2048 || value % 8)) mediaFail('INVALID_INPUT')
  if (name === 'steps' && (value < 1 || value > 150) || name === 'seed' && (value < 0 || value > Number.MAX_SAFE_INTEGER) || name === 'batch' && (value < 1 || value > 4) || name === 'cfg' && (value < 0 || value > 30) || name === 'strength' && (value < 0 || value > 1) || name === 'fps' && (value < 1 || value > 60)) mediaFail('INVALID_INPUT')
  if (spec.modelFile && (!/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(value) || value.includes('..') || /[. ]$/.test(value))) mediaFail('INVALID_INPUT')
  if (['inputImage', 'maskImage'].includes(name) && !/^ofm-[a-f0-9-]+\.(?:png|jpg|webp)$/.test(value)) mediaFail('INVALID_INPUT')
  return value
}
export async function prepareWorkflow(id, input, objectInfo, { outputId } = {}) {
  const schema = schemas.find(value => value.id === id)
  if (!schema || !isRecord(input) || Object.keys(input).some(key => !Object.hasOwn(schema.inputs, key)) || !/^[a-f0-9-]{36}$/.test(outputId ?? '')) mediaFail('INVALID_INPUT')
  const bytes = await readFile(new URL(`../workflows/${schema.filename}`, import.meta.url))
  if (digest(bytes) !== schema.sha256) mediaFail('INTEGRITY_FAILED')
  const graph = JSON.parse(bytes), parameters = {}
  for (const [name, spec] of Object.entries(schema.inputs)) {
    if (['inputImage', 'maskImage'].includes(name) && !Object.hasOwn(input, name)) mediaFail('INVALID_INPUT')
    const value = parameter(input[name] ?? spec.default, name, spec)
    parameters[name] = value
    for (const [node, field] of spec.bindings) graph[node].inputs[field] = value
  }
  if (schema.kind === 'video' && (!Number.isInteger(parameters.frames) || parameters.frames < 1 || parameters.frames > 121 || (parameters.frames - 1) % schema.frameStep)) mediaFail('INVALID_INPUT')
  for (const node of Object.values(graph)) if (['SaveImage', 'SaveWEBM'].includes(node.class_type)) node.inputs.filename_prefix = `ofm/${outputId}`
  validateWorkflow(graph, objectInfo)
  return { id, graph, parameters, templateHash: schema.sha256, workflowHash: digest(JSON.stringify(graph)), modelId: schema.modelId, kind: schema.kind }
}
