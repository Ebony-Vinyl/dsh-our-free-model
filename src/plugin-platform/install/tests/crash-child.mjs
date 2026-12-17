// Invoked only by transactions.test.mjs. IPC readiness precedes a real OS kill.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { openSources } from '../../sources/index.mjs'
import { NativeRuntime } from '../../runtime.mjs'
import { openInstallStore } from '../index.mjs'
import { host } from './fixtures.mjs'

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const { verifyArtifact } = await import(pathToFileURL(config.verifier).href)
const catalog = await openSources(config.catalog)
const runtime = new NativeRuntime({ host })
const store = await openInstallStore({
  directory: config.directory, sources: catalog, runtime, verifyArtifact,
  migrations: { upgrade: { from: 1, to: 2, run: async ({ data }) => { fs.appendFileSync(config.witness, 'migration\n'); await data.write('value', 'migrated') } } },
  onPhase: async row => { if (row.kind === 'apply' && row.phase === config.phase) { process.send({ phase: row.phase, pid: process.pid }); await new Promise(() => {}) } },
})
await store.install({ id: 'fixture-package', version: '2.0.0' }, { timeoutMs: 25_000 })
throw Error('crash phase was not reached')
