import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { publicJson } from '../../contracts.mjs'
import { createCodeReviewModule } from '../index.mjs'

export function memoryStore() {
  const data = new Map()
  return {
    data,
    async read(area, name, fallback) {
      const key = `${area}:${name}`
      return data.has(key) ? structuredClone(data.get(key)) : structuredClone(fallback)
    },
    async write(area, name, value) {
      // Exercise the same privacy fence the real Local Hub store uses.
      data.set(`${area}:${name}`, structuredClone(publicJson(value, { maxBytes: 16 * 1024 * 1024 })))
    },
  }
}

export function fakeJobs() {
  const done = new Map()
  let next = 0
  return {
    done,
    async wait(id) {
      const promise = done.get(id)
      if (!promise) throw new Error(`unknown job ${id}`)
      return await promise
    },
    run(spec, fn) {
      const id = `job-${++next}`
      const controller = new AbortController()
      const job = {
        id, kind: spec.kind, state: 'queued', phase: spec.phase ?? 'queued', progress: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), logs: [],
      }
      let resolve
      let reject
      const promise = new Promise((res, rej) => { resolve = res; reject = rej })
      done.set(id, promise)
      const methods = {
        signal: controller.signal,
        update(patch) { Object.assign(job, patch); job.updatedAt = new Date().toISOString() },
        log(code) { job.logs.push(code) },
      }
      Object.defineProperty(job, 'signal', { value: controller.signal, enumerable: false })
      Object.defineProperty(job, 'update', { value: methods.update, enumerable: false })
      Object.defineProperty(job, 'log', { value: methods.log, enumerable: false })
      queueMicrotask(async () => {
        try {
          job.state = 'running'
          const result = await fn(job)
          job.state = 'succeeded'
          job.result = result
          resolve(job)
        } catch (error) {
          job.state = 'failed'
          job.error = error
          reject(error)
        } finally {
          job.updatedAt = new Date().toISOString()
        }
      })
      return job
    },
  }
}

function match(pattern, value) {
  const left = pattern.split('/')
  const right = value.split('/')
  if (left.length !== right.length) return null
  const params = {}
  for (let index = 0; index < left.length; index++) {
    if (left[index].startsWith(':')) params[left[index].slice(1)] = decodeURIComponent(right[index])
    else if (left[index] !== right[index]) return null
  }
  return params
}

export async function call(module, method, pathname, body, { query, signal, maxBytes = 16 * 1024 * 1024 } = {}) {
  for (const route of module.routes) {
    if (route.method !== method) continue
    const params = match(route.path, pathname)
    if (!params) continue
    const value = await route.handle({
      params,
      query: query ? new URLSearchParams(query) : new URLSearchParams(),
      body: ['GET', 'HEAD'].includes(method) ? null : body ?? {},
      signal: signal ?? new AbortController().signal,
      lang: 'en',
    })
    // Every public response must survive the Local Hub privacy/normalization fence.
    return publicJson(value ?? {}, { maxBytes })
  }
  throw new Error(`no route ${method} ${pathname}`)
}

export async function tempWorkspace(prefix = 'ofm-code-review-') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  await fs.mkdir(path.join(directory, '.git'), { recursive: true })
  await fs.mkdir(path.join(directory, 'src'), { recursive: true }).catch(() => {})
  return directory
}

export async function createFixture({
  runner, chat, models, which, clock, gitlabHost, store = memoryStore(), jobs = fakeJobs(), env = {}, bins, platform,
} = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-data-'))
  const now = clock ?? (() => Date.parse('2026-12-19T08:00:00.000Z'))
  const ctx = {
    dataDir,
    store,
    jobs,
    clock: now,
    signal: new AbortController().signal,
    providers: { runtime: chat ? { chat, ...(models ? { models } : {}) } : {} },
    logger: { warn() {}, info() {} },
  }
  const options = {
    clock: now,
    runner,
    which: which ?? (() => true),
    chat,
    gitlabHost,
    env,
    ...(bins ? { bins } : {}),
    ...(platform ? { platform } : {}),
  }
  const module = createCodeReviewModule(ctx, options)
  return { ctx, module, store, jobs, dataDir, now }
}

export const tick = () => new Promise(resolve => setTimeout(resolve, 0))
