import fs from 'node:fs'
import path from 'node:path'

export const bundleDirectory = 'src/plugin-platform/dist'
export const consumerDirectory = 'src/plugin-platform/artifacts/consumer'
export const platformAssets = [
  'src/magpie/LICENSE.magpie',
  'src/magpie/launcher-worker.mjs',
  'src/plugin-platform/helpers/posix-supervisor.mjs',
  'src/plugin-platform/helpers/windows-job.cs',
  'src/plugin-platform/helpers/windows-job.ps1',
]

export function platformBundleFiles(root) {
  const directory = path.join(root, bundleDirectory)
  const files = fs.readdirSync(directory, { withFileTypes: true })
  if (!files.some(file => file.name === 'host.mjs') || files.some(file => !file.isFile() || !/^[a-zA-Z0-9_-]+\.mjs$/.test(file.name))) {
    throw new Error(`Expected release platform output in ${bundleDirectory}. Run npm run build:release-platform.`)
  }
  return files.map(file => `${bundleDirectory}/${file.name}`).sort()
}
