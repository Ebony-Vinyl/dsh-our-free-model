/**
 * 豆包项目绑定单测：目标解析，以及创建请求里的项目字段。
 *
 * 项目必须在会话创建时写入请求体，事后 move 会被 712017004 拒绝；这里把
 * 请求形状钉死，避免线上再靠人肉看豆包侧栏。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-doubao-project-'))
const root = fileURLToPath(new URL('..', import.meta.url))
async function build(entry, name) {
  const outfile = path.join(scratch, name)
  await esbuild.build({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    external: ['node:*'],
    logLevel: 'silent',
  })
  return import(pathToFileURL(outfile).href)
}
const project = await build('vendor/channel-pack/src/doubao-project.ts', 'doubao-project.mjs')
const protocol = await build('vendor/channel-pack/src/doubao-protocol.ts', 'doubao-protocol.mjs')

// 1. 环境变量：id 必须纯数字，name 只做展示；两者都有时一起返回。
{
  assert.deepEqual(project.doubaoProjectTarget({}), {})
  assert.deepEqual(project.doubaoProjectTarget({ DSH_DOUBAO_PROJECT_ID: '38437186971846914' }), { projectId: '38437186971846914' })
  assert.deepEqual(project.doubaoProjectTarget({ DSH_DOUBAO_PROJECT_NAME: ' our-free-model ' }), { projectName: 'our-free-model' })
  assert.deepEqual(project.doubaoProjectTarget({ DSH_DOUBAO_PROJECT_ID: 'not-an-id', DSH_DOUBAO_PROJECT_NAME: 'x' }), { projectName: 'x' })
  console.log('ok  target: id/name parsing')
}

// 2. 解析是同步的：有合法 id 才返回绑定，只有名字不绑定。
{
  assert.deepEqual(project.resolveDoubaoProject({
    DSH_DOUBAO_PROJECT_ID: '38437186971846914',
    DSH_DOUBAO_PROJECT_NAME: 'our-free-model',
  }), { projectId: '38437186971846914', projectName: 'our-free-model' })
  assert.deepEqual(project.resolveDoubaoProject({
    DSH_DOUBAO_PROJECT_ID: '38437186971846914',
  }), { projectId: '38437186971846914' })
  assert.equal(project.resolveDoubaoProject({ DSH_DOUBAO_PROJECT_NAME: 'our-free-model' }), undefined)
  assert.equal(project.resolveDoubaoProject({}), undefined)
  // 插件配置优先于环境变量，且同样要求合法 id。
  assert.deepEqual(project.resolveDoubaoProject({ DSH_DOUBAO_PROJECT_ID: '38437000000000001' }, {
    projectId: '38437186971846914',
    projectName: 'our-free-model',
  }), { projectId: '38437186971846914', projectName: 'our-free-model' })
  assert.equal(project.resolveDoubaoProject({}, { projectName: 'our-free-model' }), undefined)
  console.log('ok  resolve: id required, config overrides env, name is display-only')
}

// 3. 创建请求体：项目字段必须在出生时写入 option 与 ext 两处，形态为工作模式。
{
  const level = { id: 'off', name: '关闭', level: 0 }
  const base = { prompt: '你好', modelKey: '0', level, deepThink: false }
  const body = protocol.buildDoubaoChatBody({
    ...base,
    project: { projectId: '38437186971846914', projectName: 'our-free-model' },
  })
  assert.equal(body.option.agent_mode, 1)
  assert.equal(body.option.conversation_init_ext.mode_id, '3')
  assert.equal(body.option.conversation_init_option.project_id, '38437186971846914')
  assert.equal(body.option.general_task_param.project_id, '38437186971846914')
  assert.equal(body.option.general_task_param.project_version, '0')
  const initExt = JSON.parse(body.ext.conversation_init_option)
  assert.equal(initExt.project_id, '38437186971846914')
  assert.equal(body.ext.agent_mode, '1')
  const task = JSON.parse(body.ext.general_task_param)
  assert.equal(task.project_id, '38437186971846914')
  const input = JSON.parse(task.task_input_json)
  assert.deepEqual(input.project_context, {
    project_id: '38437186971846914',
    project_name: 'our-free-model',
    projectUserRole: 'owner',
    folders: [],
  })
  assert.deepEqual(input.agents_md, { files: [], state: 2 })

  const plain = protocol.buildDoubaoChatBody(base)
  assert.equal(plain.option.agent_mode, 2)
  assert.equal(plain.option.conversation_init_ext.mode_id, '1')
  assert.equal('project_id' in plain.option.conversation_init_option, false)
  assert.equal('project_id' in JSON.parse(plain.ext.conversation_init_option), false)
  assert.deepEqual(plain.option.general_task_param, { server_do_compare: true })
  console.log('ok  body: project fields at birth; plain chat unchanged')
}

fs.rmSync(scratch, { recursive: true, force: true })
console.log('doubao-project: all checks passed')
