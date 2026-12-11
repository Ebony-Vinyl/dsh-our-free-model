import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { cleanVoiceEnv, inventory, checkInventory, runOwned, verifyCatalogExecutables } from '../../engines/voice/runtime.mjs'

test('inventory accepts Kokoro !v data and rejects tampered inventory', async () => {
  const root = await fs.mkdtemp(path.join(process.env.TEMP, 'voice-inventory-'))
  try {
    await fs.mkdir(path.join(root, 'espeak-ng-data', 'voices', '!v'), { recursive: true })
    const file = path.join(root, 'espeak-ng-data', 'voices', '!v', 'test')
    await fs.writeFile(file, 'inert voice data')
    const records = await inventory(root)
    assert.equal(records[0].name, 'espeak-ng-data/voices/!v/test')
    assert.equal(await checkInventory(root, records), true)
    await fs.writeFile(file, 'tampered data')
    await assert.rejects(checkInventory(root, records), /LH_STORAGE_UNSAFE/)
    await assert.rejects(checkInventory(root, [{ ...records[0], name: '../escape' }]), /LH_STORAGE_UNSAFE/)
  } finally { await fs.rm(root, { recursive: true }) }
})

test('catalog pins bind every executable to its exact member and digest', () => {
  const record = { name: 'release/bin/tts.exe', size: 12, sha256: '1'.repeat(64) }
  const entry = { executables: [{ path: record.name, size: record.size, sha256: record.sha256 }] }
  verifyCatalogExecutables(entry, [record], ['tts.exe'])
  assert.throws(() => verifyCatalogExecutables({}, [record], ['tts.exe']), /LH_NOT_READY/)
  assert.throws(() => verifyCatalogExecutables({ executables: [{ ...entry.executables[0], sha256: '2'.repeat(64) }] }, [record]), /LH_STORAGE_UNSAFE/)
  assert.throws(() => verifyCatalogExecutables({ executables: [{ ...entry.executables[0], size: 13 }] }, [record]), /LH_STORAGE_UNSAFE/)
  assert.throws(() => verifyCatalogExecutables({ executables: [...entry.executables, ...entry.executables] }, [record]), /LH_STORAGE_UNSAFE/)
  assert.throws(() => verifyCatalogExecutables(entry, [record, { ...record, name: 'other/tts.exe' }], ['tts.exe']), /LH_NOT_READY/)
})

test('owned execution uses clean env, frozen onExit DTO, cancellation and stop', async () => {
  const root = await fs.mkdtemp(path.join(process.env.TEMP, 'voice-process-'))
  try {
    const executable = path.join(root, 'inert.exe'); await fs.writeFile(executable, 'fixture; never executed')
    let stopped = 0, spawned = 0
    const context = result => ({ process: { async spawn(argv, options) {
      spawned++
      assert.deepEqual(argv, [executable, '--probe'])
      assert.deepEqual(options.env, cleanVoiceEnv(root))
      assert.equal(options.cwd, root)
      options.onStdout(Buffer.from('bounded output'))
      queueMicrotask(() => options.onExit(result))
      return { async stop() { stopped++ } }
    } } })
    assert.deepEqual(await runOwned(context({ code: 0, signal: null }), executable, ['--probe'], { cwd: root }), { output: 'bounded output' })
    await assert.rejects(runOwned(context({ code: 1, signal: null }), executable, ['--probe'], { cwd: root }), /LH_OPERATION_FAILED/)
    await assert.rejects(runOwned(context({ code: { code: 0 }, signal: null }), executable, ['--probe'], { cwd: root }), /LH_OPERATION_FAILED/)
    const controller = new AbortController(); controller.abort(new Error('already_cancelled'))
    await assert.rejects(runOwned(context({ code: 0 }), executable, ['--probe'], { cwd: root, signal: controller.signal }), /already_cancelled/)
    assert.equal(spawned, 3); assert.equal(stopped, 3)
    let aborted = false
    const timed = { process: { async spawn(_argv, options) {
      options.signal.addEventListener('abort', () => { aborted = true }, { once: true })
      return { async stop() { stopped++ } }
    } } }
    await assert.rejects(runOwned(timed, executable, ['--probe'], { cwd: root, timeoutMs: 10 }), /LH_OPERATION_FAILED/)
    assert.equal(aborted, true); assert.equal(stopped, 4)
  } finally { await fs.rm(root, { recursive: true }) }
})
