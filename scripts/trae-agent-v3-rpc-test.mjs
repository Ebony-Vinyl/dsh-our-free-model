import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/** Exercise the mounted host RPC with a private channel directory. */
export async function verifyTraeAgentV3Rpc({ call, scratch, adapters }) {
  const dir = path.join(scratch, 'channel-pack')
  const file = path.join(dir, 'trae-agent-v3.json')
  const stateFile = path.join(dir, 'state.json')
  const before = fs.readFileSync(stateFile, 'utf8')
  const env = process.env.DSH_TRAE_AGENT_V3
  const mountedProduct = adapters.get('trae').product
  const provider = { provider: 'trae' }
  const get = () => call('model.getAgentV3', provider)
  const set = on => call('model.setAgentV3', { ...provider, on })
  const reply = (on, overriddenByEnv = false) => ({ ok: true, value: { on, overriddenByEnv } })
  try {
    delete process.env.DSH_TRAE_AGENT_V3
    assert.deepEqual(await get(), reply(false), 'TRAE Agent v3 is off before any configuration')
    assert.equal(mountedProduct.agentV3, false)
    assert.equal(fs.existsSync(file), false, 'reading the default creates no file')
    for (const payload of [{}, { provider: 'cline', on: true }, { ...provider, on: 'true' }, { ...provider, on: null }]) {
      const invalid = await call('model.setAgentV3', payload)
      assert.equal(invalid.error?.code, 'bad-request')
    }
    assert.equal((await call('model.getAgentV3', { provider: 'cline' })).error?.code, 'bad-request')
    for (const corrupt of ['{broken', '{"on":"true"}', '[]', 'null']) {
      fs.writeFileSync(file, corrupt)
      assert.deepEqual(await get(), reply(false))
    }
    assert.deepEqual(await set(true), reply(true))
    assert.deepEqual(await get(), reply(true))
    assert.equal(mountedProduct.agentV3, true, 'the mounted adapter sees the new value immediately')
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('trae-agent-v3.json')), ['trae-agent-v3.json'])
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before, 'the account state document has no Agent v3 flag')
    fs.writeFileSync(file, '{"on":false}')
    assert.equal(mountedProduct.agentV3, false, 'another profile can change the mounted adapter without restarting it')
    fs.writeFileSync(file, '{"on":true}')
    process.env.DSH_TRAE_AGENT_V3 = ' off '
    assert.deepEqual(await get(), reply(false, true))
    assert.equal(mountedProduct.agentV3, false)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: true }, 'the env override does not rewrite the saved file')
    process.env.DSH_TRAE_AGENT_V3 = ' YES '
    assert.deepEqual(await set(false), reply(true, true), 'the env override wins over writes')
    assert.equal(mountedProduct.agentV3, true)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: false })
    delete process.env.DSH_TRAE_AGENT_V3
    assert.deepEqual(await get(), reply(false))
    fs.unlinkSync(file)
    fs.mkdirSync(file)
    assert.deepEqual(await get(), reply(false), 'an unreadable path remains off')
    assert.equal((await set(true)).ok, false, 'a failed rename is a failed save')
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('trae-agent-v3.json')), ['trae-agent-v3.json'])
  } finally {
    if (env === undefined) delete process.env.DSH_TRAE_AGENT_V3
    else process.env.DSH_TRAE_AGENT_V3 = env
    fs.rmSync(file, { force: true, recursive: true })
  }
  console.log('ok  TRAE Agent v3 RPC: fail-closed reads, atomic saves, environment priority and immediate adapter effect')
}
