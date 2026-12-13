import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { standaloneSourceFiles } from './pack-standalone.mjs'

export const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
export const resourceDirectory = path.join(repositoryRoot, 'packages/desktop/src-tauri/resources')

/** Desktop consumes the standalone source authority, including its locked
 * native bundle and verifier. Extra files here belong only to the desktop shell.
 * Legacy requireWorkspace options are intentionally no longer required. */
export function stageDesktopService(destination) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination)) throw new Error('桌面服务资源需要绝对目录')
  const directory = path.resolve(destination)
  let ancestor = directory
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) throw new Error('桌面服务资源目录不可用')
    ancestor = parent
  }
  if (!fs.lstatSync(ancestor).isDirectory() || path.relative(ancestor, fs.realpathSync(ancestor)) !== '') throw new Error('桌面服务资源不能写入重定向目录')
  fs.mkdirSync(directory, { recursive: true })
  const copy = (relative, target = relative) => {
    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => ['', '.', '..'].includes(part))) throw new Error('桌面服务资源路径无效')
    const source = path.resolve(repositoryRoot, relative)
    if (path.relative(repositoryRoot, source).startsWith('..') || path.isAbsolute(path.relative(repositoryRoot, source))) throw new Error('桌面服务资源超出源码目录')
    if (!fs.lstatSync(source).isFile()) throw new Error(`不是普通资源文件：${relative}`)
    const output = path.resolve(directory, target)
    if (!path.relative(directory, output) || path.relative(directory, output).startsWith('..') || path.isAbsolute(path.relative(directory, output))) throw new Error('桌面服务资源超出目标目录')
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.copyFileSync(source, output)
  }
  for (const relative of standaloneSourceFiles()) copy(relative, relative === 'scripts/standalone-third-party.txt' ? 'THIRD_PARTY_NOTICES.txt' : relative)
  copy('packages/standalone/web/splash.html')
  copy('packages/desktop/service-host.mjs')
  const icon = path.join(repositoryRoot, 'icon.svg')
  if (!fs.lstatSync(icon).isFile()) throw new Error('不是普通资源文件：icon.svg')
  const iconOutput = path.join(path.dirname(directory), 'icon.svg')
  const existingIcon = fs.lstatSync(iconOutput, { throwIfNoEntry: false })
  if (existingIcon && (!existingIcon.isFile() || existingIcon.isSymbolicLink())) throw new Error('桌面图标资源不能覆盖链接或目录')
  fs.copyFileSync(icon, iconOutput)
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }) + '\n')
}

/** Resolve only the fixed generated resource directory, rejecting redirected
 * parents/junctions before the caller recursively removes any existing files. */
export function checkedDesktopResourceDirectory(directory = resourceDirectory) {
  const parent = path.resolve(repositoryRoot, 'packages/desktop/src-tauri')
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('桌面资源清理目录无效')
  const resolved = path.resolve(directory)
  if (resolved !== path.join(parent, 'resources') || path.relative(parent, fs.realpathSync(parent)) !== '') throw new Error('桌面资源清理超出固定生成目录')
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('桌面资源清理不能跟随链接或普通文件')
  return resolved
}

export async function prepareDesktop({ nodeExecutable = process.execPath, nodeLicense = process.env.OFM_DESKTOP_NODE_LICENSE } = {}) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') throw new Error('当前桌面安装包只支持 Windows 与 macOS')
  const cleanEnv = { ...process.env }
  delete cleanEnv.NODE_OPTIONS
  delete cleanEnv.NODE_PATH
  const runtime = JSON.parse(execFileSync(nodeExecutable, ['-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'], { env: cleanEnv, encoding: 'utf8' }))
  const [major, minor] = runtime.version.slice(1).split('.').map(Number)
  if ((runtime.platform !== 'win32' && runtime.platform !== 'darwin') || runtime.arch !== process.arch || !(major === 22 && minor >= 19 || major >= 24)) {
    throw new Error('Node 运行时必须匹配本机架构，且为 22.19+ 或 24+')
  }
  const generatedDirectory = checkedDesktopResourceDirectory()
  const cache = path.join(repositoryRoot, 'packages/desktop/src-tauri/.node-license-cache', `${runtime.version}.txt`)
  let license
  if (nodeLicense) license = fs.readFileSync(nodeLicense)
  else if (fs.existsSync(cache)) license = fs.readFileSync(cache)
  else {
    const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/${runtime.version}/LICENSE`, { signal: AbortSignal.timeout(30000) })
    if (!response.ok) throw new Error('无法取得 Node 完整许可证，请设置 OFM_DESKTOP_NODE_LICENSE')
    license = Buffer.from(await response.arrayBuffer())
  }
  if (!license.toString().startsWith('Node.js is licensed for use as follows:') || license.length < 20000) {
    throw new Error('必须提供此 Node 版本包含第三方声明的完整 LICENSE')
  }
  fs.mkdirSync(path.dirname(cache), { recursive: true })
  fs.writeFileSync(cache, license)
  // Validate the absolute fixed boundary before recursive removal. Optional
  // Magpie is downloaded by the owner later, never required by the installer.
  fs.rmSync(checkedDesktopResourceDirectory(generatedDirectory), { recursive: true, force: true })
  stageDesktopService(path.join(generatedDirectory, 'service'))
  const runtimeDirectory = path.join(resourceDirectory, 'runtime')
  const nodeTarget = path.join(runtimeDirectory, process.platform === 'win32' ? 'node.exe' : 'node')
  fs.mkdirSync(runtimeDirectory, { recursive: true })
  fs.copyFileSync(nodeExecutable, nodeTarget)
  fs.writeFileSync(path.join(runtimeDirectory, 'LICENSE'), license)
  // 记录内嵌 node 的摘要，让桌面壳在启动子进程前能拒绝被替换的运行时。
  const nodeSha256 = createHash('sha256').update(fs.readFileSync(nodeTarget)).digest('hex')
  fs.writeFileSync(path.join(runtimeDirectory, 'version.json'), JSON.stringify({ ...runtime, sha256: nodeSha256 }) + '\n')
  console.log(`桌面资源已生成：完整独立服务及 Node ${runtime.version} ${runtime.arch}（sha256 ${nodeSha256.slice(0, 12)}…）`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await prepareDesktop() }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
