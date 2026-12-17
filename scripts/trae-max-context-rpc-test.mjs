import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/** Exercise the mounted host RPC with a private channel directory. */
export async function verifyTraeMaxContextRpc({ ctx, call, scratch, adapters }) {
  const dir = path.join(scratch, 'channel-pack')
  const file = path.join(dir, 'trae-max-context.json')
  const stateFile = path.join(dir, 'state.json')
  const before = fs.readFileSync(stateFile, 'utf8')
  const env = process.env.DSH_TRAE_MAX_MODE
  const mountedProduct = adapters.get('trae').product
  const originalEmit = ctx.emit
  const broadcasts = []
  let brokenBroadcast = false
  ctx.emit = (event, ...args) => {
    if (event !== 'llm/adapters-updated') return originalEmit.call(ctx, event, ...args)
    broadcasts.push(JSON.parse(fs.readFileSync(file, 'utf8')))
    if (brokenBroadcast) throw new Error('fixture event delivery failed')
  }
  const provider = { provider: 'trae' }
  const get = () => call('model.getMaxContext', provider)
  const set = on => call('model.setMaxContext', { ...provider, on })
  const reply = (on, overriddenByEnv = false) => ({ ok: true, value: { on, overriddenByEnv } })
  try {
    delete process.env.DSH_TRAE_MAX_MODE
    assert.deepEqual(await get(), reply(false), 'TRAE Max is off before any configuration')
    assert.equal(mountedProduct.maxMode, false)
    assert.equal(fs.existsSync(file), false, 'reading the default creates no file')
    for (const payload of [{}, { provider: 'cline', on: true }, { ...provider, on: 'true' }, { ...provider, on: null }]) {
      const invalid = await call('model.setMaxContext', payload)
      assert.equal(invalid.error?.code, 'bad-request')
    }
    assert.equal((await call('model.getMaxContext', { provider: 'cline' })).error?.code, 'bad-request')
    assert.deepEqual(broadcasts, [])
    for (const corrupt of ['{broken', '{"on":"true"}', '[]', 'null']) {
      fs.writeFileSync(file, corrupt)
      assert.deepEqual(await get(), reply(false))
    }
    assert.deepEqual(await set(true), reply(true))
    assert.deepEqual(await get(), reply(true))
    assert.equal(mountedProduct.maxMode, true, 'the mounted adapter sees the new value immediately')
    assert.deepEqual(broadcasts, [{ on: true }], 'one notification after the new value is durable')
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('trae-max-context.json')), ['trae-max-context.json'])
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before, 'the account state document has no Max flag')
    fs.writeFileSync(file, '{"on":false}')
    assert.equal(mountedProduct.maxMode, false, 'another profile can change the mounted adapter without restarting it')
    fs.writeFileSync(file, '{"on":true}')
    process.env.DSH_TRAE_MAX_MODE = ' off '
    assert.deepEqual(await get(), reply(false, true))
    assert.equal(mountedProduct.maxMode, false)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { on: true })
    brokenBroadcast = true
    process.env.DSH_TRAE_MAX_MODE = ' YES '
    assert.deepEqual(await set(false), reply(true, true), 'a failed broadcast cannot undo the save')
    assert.equal(mountedProduct.maxMode, true)
    assert.deepEqual(broadcasts, [{ on: true }, { on: false }])
    delete process.env.DSH_TRAE_MAX_MODE
    assert.deepEqual(await get(), reply(false))
    fs.unlinkSync(file)
    fs.mkdirSync(file)
    assert.deepEqual(await get(), reply(false), 'an unreadable path remains off')
    assert.equal((await set(true)).ok, false, 'a failed rename is a failed save')
    assert.equal(broadcasts.length, 2, 'failure before persistence never broadcasts')
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('trae-max-context.json')), ['trae-max-context.json'])
  } finally {
    if (env === undefined) delete process.env.DSH_TRAE_MAX_MODE
    else process.env.DSH_TRAE_MAX_MODE = env
    ctx.emit = originalEmit
    fs.rmSync(file, { force: true, recursive: true })
  }
  console.log('ok  TRAE Max RPC: fail-closed reads, atomic saves, environment priority and one post-save broadcast')
}
