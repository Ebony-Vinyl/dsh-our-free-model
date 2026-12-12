import { randomUUID } from 'node:crypto'
import { writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { aborted, mediaFail, safeReason, MediaError } from './errors.mjs'
import { privateRoot, ownedDirectory, diskPreflight } from './storage.mjs'

// This schedules access to engines/VRAM; ctx.jobs is the sole public Job authority.
export function createMediaJobs(ctx, { engines, gallery, execute, maxQueuedPerEngine = 16, leaseTimeoutMs = 15000, protectDirectory, preflight = diskPreflight } = {}) {
  const pending = [], counts = new Map(), requests = new Map(), active = new Set()
  let locked = false, closed = false, requestDirectory, residencyUnconfirmed = false
  const ownJobs = new Set()
  function releaseLane() {
    locked = false
    while (pending.length) {
      const item = pending.shift()
      item.signal.removeEventListener('abort', item.abort)
      if (item.signal.aborted || residencyUnconfirmed) { item.reject(new MediaError(item.signal.aborted ? 'CANCELLED' : 'INSUFFICIENT_VRAM')); continue }
      locked = true; item.resolve(); break
    }
  }
  async function lane(signal) {
    aborted(signal)
    if (residencyUnconfirmed) mediaFail('INSUFFICIENT_VRAM')
    if (!locked) { locked = true; return }
    await new Promise((resolve, reject) => {
      const item = { signal, resolve, reject, abort() { const index = pending.indexOf(item); if (index >= 0) pending.splice(index, 1); reject(new MediaError('CANCELLED')) } }
      signal.addEventListener('abort', item.abort, { once: true }); pending.push(item)
    })
  }
  async function vram(request, job, engine) {
    const status = await engine.status()
    if (status.backend === 'cpu') return null
    if (typeof ctx.events?.subscribe !== 'function' || typeof ctx.events?.publish !== 'function') mediaFail('HOST_PORT_MISSING')
    const leaseId = randomUUID()
    await new Promise((resolve, reject) => {
      let unsubscribe = () => {}, finished = false
      const timer = setTimeout(() => settle(false), leaseTimeoutMs)
      const abort = () => settle(false)
      function settle(granted) {
        if (finished) return
        finished = true; clearTimeout(timer); unsubscribe(); job.signal.removeEventListener('abort', abort)
        if (granted) resolve()
        else {
          try { ctx.events.publish('vram.cancelled', { leaseId, jobId: job.id, engineId: request.engineId }) } catch {}
          reject(new MediaError(job.signal.aborted ? 'CANCELLED' : 'INSUFFICIENT_VRAM'))
        }
      }
      unsubscribe = ctx.events.subscribe(event => {
        const value = event.data ?? event.payload
        if (value?.leaseId !== leaseId || value.jobId !== job.id) return
        if (event.type === 'vram.granted' && value.granted === true) settle(true)
        if (event.type === 'vram.denied') settle(false)
      })
      job.signal.addEventListener('abort', abort, { once: true })
      try { ctx.events.publish('vram.request', { leaseId, jobId: job.id, engineId: request.engineId, kind: request.kind, minimumBytes: request.minimumVramBytes ?? null }) }
      catch { settle(false) }
    })
    return leaseId
  }
  function submit(input) {
    if (closed) mediaFail('CLOSED')
    if (residencyUnconfirmed) mediaFail('INSUFFICIENT_VRAM')
    if (!['image', 'video'].includes(input?.kind) || !engines.has(input.engineId) || typeof input.workflowId !== 'string') mediaFail('INVALID_INPUT')
    const count = counts.get(input.engineId) ?? 0
    if (count >= maxQueuedPerEngine) mediaFail('QUEUE_FULL')
    const request = structuredClone(input), engine = engines.get(request.engineId)
    counts.set(request.engineId, count + 1)
    let created
    try {
      created = ctx.jobs.run({ kind: request.kind, phase: 'preflight' }, async originalJob => {
        active.add(originalJob.id)
        let leased = null, acquired = false, success = false
        const saved = [], start = (ctx.clock ?? Date.now)()
        const job = { ...originalJob, update(patch) {
          originalJob.update(patch)
          const progress = patch.progress
          const percent = progress?.total > 0 ? Math.round(progress.done / progress.total * 1000) / 10 : null
          const seconds = ((ctx.clock ?? Date.now)() - start) / 1000
          ctx.events.publish('media.progress', { jobId: originalJob.id, phase: patch.phase ?? 'generate', step: progress?.done ?? null,
            steps: progress?.total ?? null, percent, etaSeconds: progress?.done > 0 && progress.total > progress.done ? Math.round(seconds * (progress.total - progress.done) / progress.done) : null })
        } }
        try {
          requestDirectory ??= await ownedDirectory(await privateRoot(ctx.dataDir, protectDirectory), 'state/media-requests')
          // Private immutable replay input, not a second job/status ledger.
          await writeAtomic(requestDirectory, `${originalJob.id}.json`, { schemaVersion: 1, request })
          // Both engines are admitted before GPU/model load. Gallery performs
          // the exact byte/quota check again before committing encoded output.
          await preflight(ctx.dataDir, request.kind === 'video' ? 512 * 1024 ** 2 : 128 * 1024 ** 2)
          aborted(job.signal)
          await lane(job.signal); acquired = true
          leased = await vram(request, job, engine)
          aborted(job.signal)
          job.update({ phase: 'load', progress: null })
          if ((await engine.status()).state !== 'running') await engine.start({}, job)
          const generated = await execute(request, job)
          if (!Array.isArray(generated.artifacts) || !generated.artifacts.length || generated.artifacts.length > 4) mediaFail('OUTPUT_INVALID')
          job.update({ phase: 'save', progress: null })
          for (const artifact of generated.artifacts) {
            aborted(job.signal)
            saved.push(await gallery.save(artifact, { ...generated.parameters, ...artifact, batchIndex: saved.length, engineId: request.engineId,
              modelId: request.modelId, workflowId: request.workflowId, workflowHash: generated.workflowHash,
              ...(request.inputId ? { inputId: request.inputId } : {}), ...(request.maskId ? { maskId: request.maskId } : {}),
              ...(request.parentJobId ? { parentJobId: request.parentJobId } : {}),
              ...(generated.templateHash ? { templateHash: generated.templateHash } : {}),
              ...(request.componentSha256 ? { componentSha256: request.componentSha256 } : {}) }, job.signal))
          }
          aborted(job.signal)
          job.evidence({ level: 'SOURCE' }) // external evidence review controls real inference promotion
          success = true
          return { outputs: saved, engineId: request.engineId, modelId: request.modelId, experimental: true }
        } catch (error) {
          if (safeReason(error) !== 'UPSTREAM_ERROR') job.log(`MEDIA_${safeReason(error)}`)
          throw error
        } finally {
          if (!success) for (const item of saved) await gallery.delete(item.id).catch(() => {})
          try {
            if (leased) {
              try {
                await engine.stop()
                try { ctx.events.publish('vram.released', { leaseId: leased, jobId: job.id, engineId: request.engineId, reason: job.signal.aborted ? 'cancelled' : 'finished' }) }
                catch (error) { if (error.code !== 'LH_CLOSED') throw error }
              } catch {
                residencyUnconfirmed = true
                for (const item of saved) await gallery.delete(item.id).catch(() => {})
                job.log('MEDIA_RESIDENCY_RELEASE_UNCONFIRMED'); throw new MediaError('CANCEL_UNCONFIRMED')
              }
            }
            if (job.signal.aborted) {
              for (const item of saved) await gallery.delete(item.id).catch(() => {})
              mediaFail('CANCELLED')
            }
          } finally {
            if (acquired) releaseLane()
            active.delete(originalJob.id)
          }
        }
      })
      ownJobs.add(created.id); requests.set(created.id, request)
      // B0 may cancel queued work before invoking its handler. Capacity follows
      // the public authority's terminal promise, not handler entry/exit alone.
      Promise.resolve(ctx.jobs.wait(created.id)).finally(() => {
        counts.set(request.engineId, Math.max(0, (counts.get(request.engineId) ?? 1) - 1))
      }).catch(() => {})
      return created
    } catch (error) { counts.set(request.engineId, count); throw error }
  }
  return {
    submit,
    async retry(id) {
      const job = await ctx.jobs.get(id)
      if (!ownJobs.has(id) || !job || !['failed', 'cancelled'].includes(job.state)) mediaFail('INVALID_INPUT')
      const request = requests.get(id)
      if (!request) mediaFail('INVALID_INPUT') // after restart explicit new request; no blind replay
      return submit({ ...request, parentJobId: id })
    },
    snapshot: () => ({ active: active.size, waiting: pending.length, queuedByEngine: [...counts].map(([engineId, count]) => ({ engineId, count })) }),
    owns: id => ownJobs.has(id),
    async close() {
      if (closed) return
      closed = true
      for (const id of ownJobs) {
        let job
        try { job = await ctx.jobs.get(id) } catch { continue } // shared authority may have trimmed terminal history
        if (job && ['queued', 'running'].includes(job.state)) await ctx.jobs.cancel(id)
      }
      await Promise.allSettled([...ownJobs].map(id => ctx.jobs.wait(id)))
    },
  }
}
