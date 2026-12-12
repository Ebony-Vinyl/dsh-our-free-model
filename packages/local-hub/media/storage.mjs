import * as fs from 'node:fs/promises'
import path from 'node:path'
import { boundary, plain, protectDirectory, contained } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { mediaFail } from './errors.mjs'

// Preserve the existing filesystem authority, adding media-specific admission.
export { boundary, plain, contained }
export async function privateRoot(directory, protect = protectDirectory) {
  try { return await protect(directory) } catch { mediaFail('STORAGE_UNSAFE') }
}
export async function ownedDirectory(root, relative) {
  if (typeof relative !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(relative) || relative.split('/').some(value => !value || value === '..' || value === '.')) mediaFail('STORAGE_UNSAFE')
  let current = root
  await plain(root, { directory: true })
  for (const segment of relative.split('/')) {
    current = contained(root, path.join(current, segment))
    await fs.mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    await plain(current, { directory: true })
  }
  return current
}
export async function diskPreflight(directory, required, { reserveBytes = 512 * 1024 ** 2, statfs = fs.statfs } = {}) {
  if (!Number.isSafeInteger(required) || required < 0 || !Number.isSafeInteger(reserveBytes) || reserveBytes < 0) mediaFail('INVALID_INPUT')
  let value
  try { value = await statfs(directory, { bigint: true }) } catch { mediaFail('INSUFFICIENT_DISK') }
  const available = BigInt(value.bavail) * BigInt(value.bsize)
  if (available < BigInt(required) + BigInt(reserveBytes)) mediaFail('INSUFFICIENT_DISK')
  return { requiredBytes: required, reserveBytes }
}
