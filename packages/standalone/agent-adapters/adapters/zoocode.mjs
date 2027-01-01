/**
 * Zoo Code, ported from Magpie's internal/agent/zoocode.go (revision
 * 3bf298e7, MIT).
 *
 * Zoo Code keeps its provider profiles in VS Code's secret storage, encrypted
 * and out of reach. What it does read from a file is the one its
 * zoo-code.autoImportSettingsPath setting names: on every start of the
 * extension it imports that file as its own Settings -> Import does.
 *
 * Magpie writes that file in Zoo Code's own folder of VS Code's
 * (globalStorage/zoocodeorganization.zoo-code/settings/magpie-import.json) and
 * points the setting at it in VS Code's settings.json, the default profile's
 * and each other profile's:
 *
 *   {"providerProfiles": {"currentApiConfigName": "magpie",
 *     "apiConfigs": {"magpie": {"id", "apiProvider": "openai",
 *       "openAiBaseUrl", "openAiApiKey", "openAiModelId",
 *       "openAiStreamingEnabled", "openAiCustomModelInfo": {...}}}}}
 *
 * Its OpenAI Compatible provider asks the gateway's Chat Completions under
 * Bearer openAiApiKey. What this route cannot do, as in Go: Zoo Code reads the
 * file only when it starts, so the notice asks for a window reload; the
 * imported profile then lives in Zoo Code's secret storage, which magpie
 * cannot write, so a disconnect stops the import and leaves the profile
 * "magpie" there for the user to switch from or delete.
 *
 * The key is Magpie's per-agent one (agentKey("zoo-code")); the OFM runtime
 * hands one gateway key, so that key is written. Zoo Code for JetBrains is not
 * written: its extension host gets an empty configuration on every start.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, restoreFile, snapshotFile, writeConfigText } from '../helpers.mjs'
import { taken, vscodeDirs, vscodeProfiles } from './vscode.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const IMPORT_KEY = 'zoo-code.autoImportSettingsPath'
const EXTENSION = 'zoocodeorganization.zoo-code'
const WINDOW = 128000

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  if (['__proto__', 'prototype', 'constructor'].includes(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

export function zooCodeImportPath(userDir) {
  return path.join(userDir, 'globalStorage', EXTENSION, 'settings', 'magpie-import.json')
}

export function zooCodeInstalled(extensionsDir) {
  let entries
  try { entries = fs.readdirSync(extensionsDir, { withFileTypes: true }) } catch { return false }
  return entries.some(entry => entry.isDirectory() && entry.name.toLowerCase().startsWith(`${EXTENSION}-`))
}

// zooCodeProfiles is magpie as Zoo Code's provider profiles to import: one
// profile, "magpie", on the gateway's Chat Completions with the model, the one
// Zoo Code uses after the import. contextWindow and supportsPromptCache are
// the two its schema requires; the catalog's window is not carried, so Zoo
// Code's own default for a model it isn't told about is written.
function zooCodeProfiles(model, base, key) {
  return {
    providerProfiles: {
      currentApiConfigName: PROVIDER,
      apiConfigs: {
        [PROVIDER]: {
          id: PROVIDER,
          apiProvider: 'openai',
          openAiBaseUrl: `${base}/v1`,
          openAiApiKey: key,
          openAiModelId: model,
          openAiStreamingEnabled: true,
          openAiCustomModelInfo: {
            contextWindow: WINDOW,
            supportsPromptCache: false,
            supportsImages: false,
          },
        },
      },
    },
  }
}

export const zooCode = {
  id: 'zoo-code',
  name: 'Zoo Code',
  aliases: ['zoocode', 'zoo'],
  format: 'json',
  path(ctx) {
    return path.join(vscodeDirs('vscode', ctx).user, 'settings.json')
  },
  detect(ctx) {
    const dirs = vscodeDirs('vscode', ctx)
    return !taken(dirs.user) && zooCodeInstalled(dirs.extensions)
  },
  apply(ctx) {
    const dirs = vscodeDirs('vscode', ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const file = zooCodeImportPath(dirs.user)
    const profiles = vscodeProfiles(dirs.user)
    const settingsFiles = [path.join(dirs.user, 'settings.json'), ...profiles.settings]
    // Read every file before the first write.
    const settings = settingsFiles.map(target => ({ file: target, current: readConfig(target, 'jsonc') }))
    const importFile = readConfig(file, 'jsonc')
    const snapshots = [...settingsFiles, file].map(snapshotFile)
    try {
      // The file Zoo Code would import goes first, as Go writes it: no
      // settings.json ever names a file that isn't there.
      const importText = importFile.exists ? importFile.text : '{}\n'
      writeConfigText(file, editConfig(importText, 'jsonc', ['providerProfiles'], zooCodeProfiles(model, base, key).providerProfiles))
      for (const entry of settings) {
        const text = entry.current.exists ? entry.current.text : '{}\n'
        writeConfigText(entry.file, editConfig(text, 'jsonc', [IMPORT_KEY], file))
      }
    } catch (error) {
      for (const before of [...snapshots].reverse()) restoreFile(before)
      throw error
    }
    return [
      { file, format: 'json', before: snapshots.find(before => before.path === file) },
      ...settings.map(entry => ({ file: entry.file, format: 'jsonc', before: snapshots.find(before => before.path === entry.file) })),
    ]
  },
}

export default zooCode
