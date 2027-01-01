/**
 * OpenChamber, ported from Magpie's internal/agent/openchamber.go (revision
 * 3bf298e7, MIT).
 *
 * OpenChamber (desktop, web and VS Code front end for OpenCode) runs its
 * own OpenCode on the user's OpenCode config. Its own settings live in
 * `$OPENCHAMBER_DATA_DIR`, or ~/.config/openchamber by default (not moved
 * by XDG_CONFIG_HOME):
 *
 *   preferences.json  {"version":1,"fields":{"<key>":{"value":…,"updatedAt":<ms>}}}
 *   settings.json     the instance's facts, plus a copy of the profile's
 *                     values for older builds
 *
 * A connect writes the profile's defaultModel (`magpie/<model>`, with the
 * current time as its updatedAt and the old model's defaultVariant removed)
 * and keeps the copy in settings.json in step where that file exists — or,
 * with no preferences.json, writes settings.json alone, as ocStore.set does.
 * Magpie's provider also goes into the OpenCode config the bundled OpenCode
 * reads, since a `magpie/…` model needs it there; OpenCode's own model field
 * is left as it is (OpenChamber sends its own defaultModel).
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'
import {
  modelOf, openCodeConfigIn, openCodeDir, openCodeFormat, openCodeText,
} from './opencode.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const PROVIDER = 'magpie'

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  if (entries.length === 0) return true
  return entries.some(entry => {
    if (entry.name === 'skills' || entry.name === '.DS_Store') return false
    return !(entry.isDirectory() && ['logs', 'log', 'debug', 'diagnostics', 'cache'].includes(entry.name.toLowerCase()))
  })
}

function onPath(ctx, names) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const extension of extensions) {
        try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
      }
    }
  }
  return false
}

export function openChamberDir(ctx) {
  const custom = ctx.env?.OPENCHAMBER_DATA_DIR
  if (typeof custom === 'string' && custom !== '') return path.resolve(custom)
  return path.join(ctx.home, '.config', 'openchamber')
}

export function openChamberPaths(ctx) {
  const dir = openChamberDir(ctx)
  return {
    dir,
    prefs: path.join(dir, 'preferences.json'),
    settings: path.join(dir, 'settings.json'),
  }
}

/** hasPrefs: a version-1 document, as OpenChamber writes it. */
function hasPrefs(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (value.version !== 1) return false
  const fields = value.fields
  return Boolean(fields) && typeof fields === 'object' && !Array.isArray(fields)
}

/** s.get(key): preferences.json's field value, else settings.json's copy. */
function getKey(prefs, settings, key) {
  const entry = prefs?.fields?.[key]
  if (entry && typeof entry === 'object' && typeof entry.value === 'string') return entry.value
  const copy = settings?.[key]
  return typeof copy === 'string' ? copy : ''
}

export const openchamber = {
  id: 'openchamber', name: 'OpenChamber', format: 'json', aliases: ['chamber'],
  path(ctx) { return openChamberPaths(ctx).prefs },
  detect(ctx) {
    const { dir, prefs } = openChamberPaths(ctx)
    if (isFile(prefs)) return true
    if (agentDir(dir)) return true
    return onPath(ctx, ['openchamber'])
  },
  apply(ctx) {
    const { prefs: prefsFile, settings: settingsFile } = openChamberPaths(ctx)
    const ocFile = openCodeConfigIn(openCodeDir(ctx))
    const ocFormat = openCodeFormat(ocFile)
    // Read every touched file before writing any: a malformed one leaves
    // them all byte-identical.
    const prefs = readConfig(prefsFile, 'json')
    const settings = readConfig(settingsFile, 'json')
    const oc = readConfig(ocFile, ocFormat)
    if (prefs.exists && !hasPrefs(prefs.value)) fail('ADAPTER_CONFIG_MALFORMED')

    const model = modelOf(ctx)
    const ref = `${PROVIDER}/${model}`
    const was = getKey(prefs.exists ? prefs.value : null, settings.value, 'defaultModel')
    const touchPrefs = prefs.exists
    const touchSettings = !prefs.exists || settings.exists
    const ocBefore = snapshotFile(ocFile)
    const prefsBefore = touchPrefs ? snapshotFile(prefsFile) : null
    const settingsBefore = touchSettings ? snapshotFile(settingsFile) : null

    const ocText = openCodeText(ctx, oc.text || '{}\n', ocFormat, oc.value, model, { selectModel: false })
    const touched = [{ file: ocFile, format: ocFormat, before: ocBefore }]
    let prefsText = null
    let settingsText = null

    if (prefs.exists) {
      prefsText = prefs.text
      prefsText = editConfig(prefsText, 'json', ['fields', 'defaultModel', 'value'], ref)
      prefsText = editConfig(prefsText, 'json', ['fields', 'defaultModel', 'updatedAt'], Date.now())
      if (was !== ref) prefsText = editConfig(prefsText, 'json', ['fields', 'defaultVariant'], undefined, true)
      touched.unshift({ file: prefsFile, format: 'json', before: prefsBefore })
      if (settings.exists) {
        settingsText = settings.text || '{}\n'
        settingsText = editConfig(settingsText, 'json', ['defaultModel'], ref)
        if (was !== ref) settingsText = editConfig(settingsText, 'json', ['defaultVariant'], undefined, true)
        touched.unshift({ file: settingsFile, format: 'json', before: settingsBefore })
      }
    } else {
      settingsText = settings.text || '{}\n'
      settingsText = editConfig(settingsText, 'json', ['defaultModel'], ref)
      if (was !== ref) settingsText = editConfig(settingsText, 'json', ['defaultVariant'], undefined, true)
      touched.unshift({ file: settingsFile, format: 'json', before: settingsBefore })
    }
    writeConfigText(ocFile, ocText)
    if (prefsText !== null) writeConfigText(prefsFile, prefsText)
    if (settingsText !== null) writeConfigText(settingsFile, settingsText)
    return touched
  },
}

export default openchamber
