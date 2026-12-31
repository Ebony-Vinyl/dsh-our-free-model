import os from 'node:os'
import {
  applyFields, clearJournal, loadJournal, restoreFile, saveJournal, adapterPath,
} from './helpers.mjs'

const registry = await import('./registry.bundle.mjs').catch(() => import('./registry.mjs'))
const { ADAPTERS } = registry

export function createAdapterRuntime({ dataDir, gateway, env = process.env, home = os.homedir(), platform = process.platform, logger = console } = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('dataDir is required')
  if (typeof gateway !== 'function') throw new TypeError('gateway must be a function')
  const adapterById = new Map(ADAPTERS.map(adapter => [adapter.id, adapter]))
  const context = () => ({ home, env, platform, gateway: gateway() })
  let cached = null
  let cachedAt = 0
  const invalidate = () => { cached = null; cachedAt = 0 }
  const adapter = id => {
    const value = adapterById.get(id)
    if (!value) throw Object.assign(new Error('Unknown adapter'), { code: 'ADAPTER_UNKNOWN', statusCode: 404 })
    return value
  }
  const statusOne = id => {
    const value = adapter(id)
    let detected = false
    try { detected = value.detect(context()) === true } catch { detected = false }
    const journal = loadJournal(dataDir, id)
    let config = null
    try { config = adapterPath(value, context()) } catch { config = null }
    return { id, name: value.name, detected, connected: Boolean(journal), model: journal?.model ?? null, config }
  }
  const list = () => {
    if (cached && Date.now() - cachedAt < 10_000) return cached
    cached = ADAPTERS.map(value => statusOne(value.id))
    cachedAt = Date.now()
    return cached
  }
  const status = id => list().find(row => row.id === id) ?? statusOne(id)
  return {
    list,
    status,
    connect(id, { model } = {}) {
      const value = adapter(id)
      if (typeof model !== 'string' || model.trim() === '') {
        throw Object.assign(new Error('Select a model first'), { code: 'ADAPTER_MODEL_REQUIRED', statusCode: 400 })
      }
      if (/[\0\r\n]/.test(model) || ['__proto__', 'constructor', 'prototype'].includes(model)) {
        throw Object.assign(new Error('Invalid model id'), { code: 'ADAPTER_MODEL_INVALID', statusCode: 400 })
      }
      const ctx = context()
      const key = ctx.gateway?.key
      const baseUrl = ctx.gateway?.baseUrl
      if (typeof key !== 'string' || key === '' || typeof baseUrl !== 'string' || baseUrl === '') {
        throw Object.assign(new Error('Gateway is unavailable'), { code: 'ADAPTER_GATEWAY_UNAVAILABLE', statusCode: 503 })
      }
      const previous = loadJournal(dataDir, id)
      if (previous) {
        for (const file of [...previous.files].reverse()) restoreFile(file)
        clearJournal(dataDir, id)
      }
      ctx.model = model
      let files
      try {
        if (typeof value.apply === 'function') {
          files = value.apply(ctx)
        } else {
          const file = adapterPath(value, ctx)
          files = [applyFields(file, value.format ?? 'json', value.fields(ctx), ctx)]
        }
      } catch (error) {
        if (error && typeof error === 'object' && error.statusCode === undefined) {
          error.statusCode = error.code === 'ADAPTER_UNSUPPORTED' ? 501
            : error.code === 'ADAPTER_CONFIG_MALFORMED' ? 422 : 500
        }
        throw error
      }
      files = files.map(entry => entry?.before ?? entry)
      try {
        saveJournal(dataDir, id, {
          format: 'ofm-agent-adapter/1', id, model, baseUrl, at: new Date().toISOString(), files,
        })
      } catch (error) {
        for (const file of [...files].reverse()) {
          try { restoreFile(file) } catch { /* best effort: the journal failed */ }
        }
        throw error
      }
      invalidate()
      try { logger?.info?.(`agent adapter connected: ${id}`) } catch {}
      return status(id)
    },
    disconnect(id) {
      adapter(id)
      const journal = loadJournal(dataDir, id)
      if (!journal) return status(id)
      for (const file of [...journal.files].reverse()) restoreFile(file)
      clearJournal(dataDir, id)
      invalidate()
      try { logger?.info?.(`agent adapter disconnected: ${id}`) } catch {}
      return status(id)
    },
  }
}
