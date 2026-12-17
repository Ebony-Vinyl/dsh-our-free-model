import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { WORKFLOW_SCHEMAS, prepareWorkflow, validateWorkflow } from '../comfy/workflows.mjs'
import { mapComfyOutputs } from '../comfy/runner.mjs'

const fixture = JSON.parse(await readFile(new URL('../fixtures/core-object-info.synthetic.json', import.meta.url), 'utf8'))
const info = fixture.object_info, outputId = '12345678-1234-1234-1234-123456789abc'
test('all ten pinned research graphs validate and inject only schema inputs', async () => {
  assert.equal(fixture.provenance.realEngineCapture, 'NOT_RUN')
  assert.equal(WORKFLOW_SCHEMAS.length, 10)
  for (const schema of WORKFLOW_SCHEMAS) {
    const params = {}
    for (const key of ['inputImage', 'maskImage']) if (schema.inputs[key]) params[key] = `ofm-${outputId}.png`
    if (schema.inputs.prompt) params.prompt = 'A blue boat; "quotes" are plain data'
    if (schema.inputs.seed) params.seed = 145
    const result = await prepareWorkflow(schema.id, params, info, { outputId })
    assert.match(result.workflowHash, /^[a-f0-9]{64}$/)
    assert.equal(result.templateHash, schema.sha256)
    for (const [name, spec] of Object.entries(schema.inputs)) for (const [id, key] of spec.bindings) assert.deepEqual(result.graph[id].inputs[key], result.parameters[name])
    assert(result.graph[schema.outputNodes[0]].inputs.filename_prefix.startsWith('ofm/'))
  }
})
test('custom and missing classes, path/unknown params, bad frames and cyclic links fail closed', async () => {
  assert.throws(() => validateWorkflow({ '1': { class_type: 'CustomDownloadAndExecute', inputs: {} } }, info), { reason: 'NODE_UNAVAILABLE' })
  assert.throws(() => validateWorkflow({ '1': { class_type: 'KSampler', inputs: {} } }, {}), { reason: 'NODE_UNAVAILABLE' })
  await assert.rejects(prepareWorkflow('sdxl-txt2img', { arbitrary_code: 'bad' }, info, { outputId }))
  await assert.rejects(prepareWorkflow('sdxl-txt2img', { checkpoint: '../bad.safetensors' }, info, { outputId }))
  await assert.rejects(prepareWorkflow('wan21-1p3b-txt2vid', { frames: 18 }, info, { outputId }))
  const prepared = await prepareWorkflow('sdxl-txt2img', {}, info, { outputId })
  prepared.graph['5'].inputs.latent_image = ['5', 0]
  assert.throws(() => validateWorkflow(prepared.graph, info), { reason: 'WORKFLOW_INVALID' })
  const customInfo = structuredClone(info); customInfo.KSampler.python_module = 'custom_nodes.evil'
  assert.throws(() => validateWorkflow(prepared.graph, customInfo), { reason: 'NODE_UNAVAILABLE' })
})
test('output mapping trusts only reviewed save nodes, completed history and confined locations', async () => {
  const prepared = await prepareWorkflow('sdxl-txt2img', {}, info, { outputId })
  const location = { filename: 'image_00001.png', subfolder: 'ofm', type: 'output' }
  const history = { status: { completed: true, status_str: 'success' }, outputs: { '7': { images: [location] }, '1': { images: [{ filename: '../secret' }] } } }
  assert.equal(mapComfyOutputs(history, prepared.graph).length, 1)
  history.outputs['7'].images[0] = { ...location, subfolder: '../' }
  assert.throws(() => mapComfyOutputs(history, prepared.graph), { reason: 'OUTPUT_INVALID' })
})
