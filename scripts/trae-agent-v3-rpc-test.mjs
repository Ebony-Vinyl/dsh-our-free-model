import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

async function verifyAgentSwitchRpc({ call, scratch, adapters, suffix, file, envKey, productKey, label }) {
  const dir = path.join(scratch, 'channel-pack')
  const target = path.join(dir, file)
  const stateFile = path.join(dir, 'state.json')
  const before = fs.readFileSync(stateFile, 'utf8')
  const env = process.env[envKey]
  const mountedProduct = adapters.get('trae').product
  const provider = { provider: 'trae' }
  const get = () => call(`model.get${suffix}`, provider)
  const set = on => call(`model.set${suffix}`, { ...provider, on })
  const reply = (on, overriddenByEnv = false) => ({ ok: true, value: { on, overriddenByEnv } })
  try {
    delete process.env[envKey]
    assert.deepEqual(await get(), reply(false), `TRAE ${label} is off before any configuration`)
    assert.equal(mountedProduct[productKey], false)
    if (productKey === 'agentV3') assert.equal(mountedProduct.agentV3Fallback, true)
    assert.equal(fs.existsSync(target), false, 'reading the default creates no file')
    for (const payload of [{}, { provider: 'cline', on: true }, { ...provider, on: 'true' }, { ...provider, on: null }]) {
      const invalid = await call(`model.set${suffix}`, payload)
      assert.equal(invalid.error?.code, 'bad-request')
    }
    assert.equal((await call(`model.get${suffix}`, { provider: 'cline' })).error?.code, 'bad-request')
    for (const corrupt of ['{broken', '{"on":"true"}', '[]', 'null']) {
      fs.writeFileSync(target, corrupt)
      assert.deepEqual(await get(), reply(false))
    }
    assert.deepEqual(await set(true), reply(true))
    assert.deepEqual(await get(), reply(true))
    assert.equal(mountedProduct[productKey], true, 'the mounted adapter sees the new value immediately')
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(file)), [file])
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before, `the account state document has no ${label} flag`)
    fs.writeFileSync(target, '{"on":false}')
    if (productKey === 'agentV3') assert.equal(mountedProduct.agentV3Fallback, false)
    assert.equal(mountedProduct[productKey], false, 'another profile can change the mounted adapter without restarting it')
    fs.writeFileSync(target, '{"on":true}')
    process.env[envKey] = ' off '
    assert.deepEqual(await get(), reply(false, true))
    assert.equal(mountedProduct[productKey], false)
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { on: true }, 'the env override does not rewrite the saved file')
    process.env[envKey] = ' YES '
    assert.deepEqual(await set(false), reply(true, true), 'the env override wins over writes')
    assert.equal(mountedProduct[productKey], true)
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { on: false })
    delete process.env[envKey]
    assert.deepEqual(await get(), reply(false))
    fs.unlinkSync(target)
    fs.mkdirSync(target)
    assert.deepEqual(await get(), reply(false), 'an unreadable path remains off')
    assert.equal((await set(true)).ok, false, 'a failed rename is a failed save')
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(file)), [file])
  } finally {
    if (env === undefined) delete process.env[envKey]
    else process.env[envKey] = env
    fs.rmSync(target, { force: true, recursive: true })
  }
  console.log(`ok  TRAE ${label} RPC: fail-closed reads, atomic saves, environment priority and immediate adapter effect`)
}

/** Exercise the mounted host RPC with a private channel directory. */
export async function verifyTraeAgentV3Rpc({ call, scratch, adapters }) {
  await verifyAgentSwitchRpc({
    call, scratch, adapters,
    suffix: 'AgentV3', file: 'trae-agent-v3.json', envKey: 'DSH_TRAE_AGENT_V3', productKey: 'agentV3', label: 'Agent v3',
  })
}

export async function verifyTraeAgentV5Rpc({ call, scratch, adapters }) {
  await verifyAgentSwitchRpc({
    call, scratch, adapters,
    suffix: 'AgentV5', file: 'trae-agent-v5.json', envKey: 'DSH_TRAE_AGENT_V5', productKey: 'agentV5', label: 'Agent v5',
  })
}

export async function verifyTraeAgentIncrementalRpc({ call, scratch, adapters }) {
  await verifyAgentSwitchRpc({
    call, scratch, adapters,
    suffix: 'AgentIncremental', file: 'trae-agent-incremental.json', envKey: 'DSH_TRAE_AGENT_INCREMENTAL', productKey: 'agentIncremental', label: 'incremental sending',
  })
}
