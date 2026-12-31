/**
 * DS Bot, ported from Magpie's internal/agent/dsbot.go (revision 3bf298e7,
 * MIT). DS Bot is a DSH plugin and an Electron app around a DSH of its own:
 * the app runs that DSH with DSH_HOME at a data folder of its own and boots
 * the profile ds-bot, so magpie wires that home exactly as it wires ~/.dsh —
 * its route in each profile's patch list, the model in agent-default-model,
 * the key in .env and dsh's key store (dsh.go, dshOn).
 *
 * The data folder comes from dsbotHome: DS_BOT_HOME, else locations.json's
 * dataDir under the app's Electron userData (DS_BOT_SHELL_DATA when set, else
 * <config>/DS Bot, or <config>/DeepSeek Bot while that one is there and DS
 * Bot's has no locations.json), else ~/.ds-bot when there is no
 * locations.json at all. A locations.json that cannot be read, or names no
 * folder, leaves the home unknown: connect refuses rather than writing into a
 * folder the app does not run on.
 *
 * Go detects the row by the app being installed (HasApp). This runtime has no
 * app inventory, so detection reads the same home the wiring writes: the
 * folder, its locations.json, or the app's own profile patch list. A home that
 * has never been opened is therefore not detected here; once it exists, the
 * wiring is identical.
 */
import fs from 'node:fs'
import path from 'node:path'
import { dshProfiles, wireDsh } from './dsh.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROFILE = 'ds-bot'

function absolute(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value.trim() !== '' ? path.resolve(value) : ''
}

function userConfigDir(ctx) {
  if (ctx.platform === 'win32') {
    const appData = absolute(ctx, 'APPDATA')
    return appData !== '' ? appData : path.join(ctx.home, 'AppData', 'Roaming')
  }
  if (ctx.platform === 'darwin') return path.join(ctx.home, 'Library', 'Application Support')
  const xdg = absolute(ctx, 'XDG_CONFIG_HOME')
  return xdg !== '' ? xdg : path.join(ctx.home, '.config')
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDir(file) {
  try { return fs.statSync(file).isDirectory() } catch { return false }
}

/** dsbotHome: the app's data folder, and whether it is known. */
export function dsbotHome(ctx) {
  const direct = absolute(ctx, 'DS_BOT_HOME')
  if (direct !== '') return { dir: direct, known: true }
  let userData = absolute(ctx, 'DS_BOT_SHELL_DATA')
  if (userData === '') {
    const config = userConfigDir(ctx)
    userData = path.join(config, 'DS Bot')
    const legacy = path.join(config, 'DeepSeek Bot')
    if (!isFile(path.join(userData, 'locations.json')) && isDir(legacy)) userData = legacy
  }
  const places = path.join(userData, 'locations.json')
  let text
  try { text = fs.readFileSync(places, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { dir: path.join(ctx.home, '.ds-bot'), known: true }
    return { dir: '', known: false }
  }
  let parsed
  try { parsed = JSON.parse(text) } catch { return { dir: '', known: false } }
  const dataDir = parsed?.dataDir
  if (typeof dataDir !== 'string' || dataDir.trim() === '') return { dir: '', known: false }
  return { dir: path.resolve(dataDir.trim()), known: true }
}

export function dsbotFile(dir) {
  return path.join(dir, 'profiles', PROFILE, 'cordis.patch.yml')
}

function dirOf(ctx) {
  const { dir, known } = dsbotHome(ctx)
  if (!known) fail('ADAPTER_PATH_UNAVAILABLE')
  return dir
}

export const dsbot = {
  id: 'ds-bot',
  name: 'DS Bot',
  format: 'yaml',
  path(ctx) {
    const dir = dirOf(ctx)
    const files = dshProfiles(dir)
    const lead = files.find(file => path.basename(path.dirname(file)) === PROFILE)
    return lead ?? files[0] ?? dsbotFile(dir)
  },
  detect(ctx) {
    const { dir, known } = dsbotHome(ctx)
    if (!known) return absolute(ctx, 'DS_BOT_HOME') !== ''
    try { if (fs.statSync(dir).isFile()) return false } catch {}
    if (isFile(dsbotFile(dir))) return true
    if (isFile(path.join(dir, 'locations.json'))) return true
    try { return fs.readdirSync(dir).some(name => name !== 'skills' && name !== '.DS_Store') } catch {}
    return false
  },
  apply(ctx) {
    const dir = dirOf(ctx)
    return wireDsh(ctx, { dir, lead: PROFILE, fresh: dsbotFile(dir) })
  },
}

export default dsbot
