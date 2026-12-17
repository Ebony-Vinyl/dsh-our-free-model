import { randomUUID } from 'node:crypto'
import { artifactLocation } from './client.mjs'
import { aborted, mediaFail, pause } from '../errors.mjs'

export function mapComfyOutputs(history, graph, { maxOutputs = 8 } = {}) {
  if (!history?.status?.completed || history.status.status_str === 'error' || !history.outputs) mediaFail('OUTPUT_INVALID')
  const result = []
  for (const [id, node] of Object.entries(graph)) {
    if (!['SaveImage', 'SaveWEBM'].includes(node.class_type)) continue
    const output = history.outputs[id]
    for (const row of [...(output?.images ?? []), ...(output?.videos ?? []), ...(output?.gifs ?? [])]) {
      if (result.length >= maxOutputs) mediaFail('OUTPUT_TOO_LARGE')
      const location = artifactLocation(row)
      if (location.subfolder !== 'ofm' && !location.subfolder.startsWith('ofm/')) mediaFail('OUTPUT_INVALID')
      result.push({ ...location, kind: node.class_type === 'SaveImage' ? 'image' : 'video' })
    }
  }
  if (!result.length) mediaFail('OUTPUT_INVALID')
  return result
}
export function createComfyRunner(client, { pollMs = 350, timeoutMs = 60 * 60 * 1000, cancelTimeoutMs = 15000, stopOnCancel, maxArtifactBytes = 64 * 1024 * 1024 } = {}) {
  async function cancel(id) {
    const signal = AbortSignal.timeout(cancelTimeoutMs)
    try {
      const queue = await client.queue(signal)
      if ((queue.queue_pending ?? []).some(row => row[1] === id)) await client.remove(id, signal)
      if ((queue.queue_running ?? []).some(row => row[1] === id)) await client.interrupt(id, signal)
      while (!signal.aborted) {
        const current = await client.queue(signal)
        if (![...(current.queue_pending ?? []), ...(current.queue_running ?? [])].some(row => row[1] === id)) return
        await pause(pollMs, signal)
      }
    } catch {}
    if (typeof stopOnCancel !== 'function') mediaFail('CANCEL_UNCONFIRMED')
    try { await stopOnCancel() } catch { mediaFail('CANCEL_UNCONFIRMED') }
  }
  return {
    async run(prepared, job) {
      const clientId = randomUUID(), requestedId = randomUUID(), deadline = Date.now() + timeoutMs
      let id, socket, dropped = true, attempts = 0, eventFailure = false
      const connect = async () => {
        attempts++
        try {
          socket = await client.connect(clientId, { signal: job.signal, onDrop: () => { dropped = true }, onEvent: event => {
            if (event.data.prompt_id && event.data.prompt_id !== id && event.data.prompt_id !== requestedId) return
            if (['execution_error', 'execution_interrupted'].includes(event.type)) eventFailure = true
            if (event.type === 'progress' && Number.isFinite(event.data.value) && Number.isFinite(event.data.max) && event.data.value >= 0 && event.data.max >= event.data.value) {
              job.update({ phase: 'generate', progress: { done: event.data.value, total: event.data.max, unit: 'step' } })
            } else if (event.type === 'executing') {
              const type = prepared.graph[event.data.node]?.class_type
              job.update({ phase: type === 'VAEDecode' || type === 'SaveWEBM' ? 'postprocess' : 'generate', progress: null })
            } else if (event.type === 'executed') job.log('MEDIA_NODE_EXECUTED')
          } })
          dropped = false
        } catch { aborted(job.signal); dropped = true }
      }
      try {
        await connect() // connection established before submit where possible
        aborted(job.signal)
        id = await client.submit(prepared.graph, clientId, requestedId, job.signal)
        job.log('MEDIA_SUBMITTED')
        while (Date.now() < deadline) {
          aborted(job.signal)
          if (eventFailure) mediaFail('UPSTREAM_ERROR')
          const record = (await client.history(id, job.signal))[id]
          if (record?.status?.status_str === 'error') mediaFail('UPSTREAM_ERROR')
          if (record?.status?.completed) {
            const locations = mapComfyOutputs(record, prepared.graph), artifacts = []
            let total = 0
            for (const location of locations) {
              aborted(job.signal)
              const artifact = await client.view(location, job.signal)
              if ((total += artifact.bytes.length) > maxArtifactBytes) mediaFail('OUTPUT_TOO_LARGE')
              if (location.kind === 'image' && !artifact.mime.startsWith('image/') || location.kind === 'video' && !artifact.mime.startsWith('video/')) mediaFail('OUTPUT_INVALID')
              artifacts.push({ ...artifact, ...Object.fromEntries(['seed', 'width', 'height', 'frames', 'fps'].filter(key => prepared.parameters[key] !== undefined).map(key => [key, prepared.parameters[key]])) })
            }
            return { artifacts, parameters: prepared.parameters, workflowHash: prepared.workflowHash, templateHash: prepared.templateHash }
          }
          if (dropped && attempts < 3) { socket?.close(); await connect() }
          await pause(pollMs, job.signal)
        }
        mediaFail('TIMEOUT')
      } catch (error) {
        if (id) await cancel(id)
        else {
          // Submission may have reached upstream before the transport aborted.
          // Requested ID lets current core reconcile; terminate on uncertainty.
          if (typeof stopOnCancel !== 'function') mediaFail('CANCEL_UNCONFIRMED')
          await stopOnCancel()
        }
        if (job.signal?.aborted) mediaFail('CANCELLED')
        throw error
      } finally { socket?.close() }
    },
  }
}
