import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Termux 的 Node 与共享库按 Android API 24 构建，可直接在应用内作为 libnode.so 启动。
// 固定版本和 SHA256，避免构建时悄无声息地换掉运行时。
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const cacheDirectory = path.join(repositoryRoot, 'packages/desktop/src-tauri/.android-node-cache')
const packageDirectory = path.join(cacheDirectory, 'packages')
const rootDirectory = path.join(cacheDirectory, 'root')
const jniLibsDirectory = path.join(repositoryRoot, 'packages/desktop/src-tauri/gen/android/app/src/main/jniLibs/arm64-v8a')
const termuxPrefix = 'data/data/com.termux/files/usr'

const baseUrl = 'https://packages.termux.dev/apt/termux-main/'
const packages = [
  {
    name: 'nodejs-lts',
    version: '24.22.3',
    file: 'pool/main/n/nodejs-lts/nodejs-lts_24.22.3_aarch64.deb',
    sha256: '80edcc73db025db0baa09be27e3d65a16e6f2a72ab925f1873a1b808ab857c28',
    license: 'share/doc/nodejs-lts/copyright',
  },
  {
    name: 'libc++',
    version: '30',
    file: 'pool/main/libc/libc%2B%2B/libc%2B%2B_30_aarch64.deb',
    sha256: '53d0b84a7ba7459024257cb94d5b136fe13ef858567f65a8064b35950799f2ca',
    license: 'share/doc/libc++/copyright',
  },
  {
    name: 'openssl',
    version: '1:3.6.5',
    file: 'pool/main/o/openssl/openssl_1%3A3.6.5_aarch64.deb',
    sha256: 'a2fb7856875e63ef6b90442752e05974813372c3ca86d2513a78ea43c67a0f8b',
    license: 'share/doc/openssl/copyright',
  },
  {
    name: 'ca-certificates',
    version: '1:2026.11.05-1',
    file: 'pool/main/c/ca-certificates/ca-certificates_1%3A2026.11.05-1_all.deb',
    sha256: '12fc350fc5ad638338b06b04835bce897615f8c93f96d30ac396cdb39b850c6b',
    license: 'share/doc/ca-certificates/copyright',
  },
  {
    name: 'zlib',
    version: '1.4',
    file: 'pool/main/z/zlib/zlib_1.4_aarch64.deb',
    sha256: 'e3027565ae50bcd8ba5113c988b589754ae192c9cc3e6afbe3e4ed7c06b2598e',
    license: 'share/doc/zlib/copyright',
  },
  {
    name: 'c-ares',
    version: '1.34.9',
    file: 'pool/main/c/c-ares/c-ares_1.34.9_aarch64.deb',
    sha256: '623d84855e176f3f2a415d24c0e1d2f529356f4b5439bb3313e6d7ff0da4585c',
    license: 'share/doc/c-ares/copyright',
  },
  {
    name: 'resolv-conf',
    version: '1.3-1',
    file: 'pool/main/r/resolv-conf/resolv-conf_1.3-1_all.deb',
    sha256: '0305ab0dfde3fdc5adafb673f4b920d20f4532a19cbfa9981429e2428601e974',
    license: 'share/doc/resolv-conf/copyright',
  },
  {
    name: 'libicu',
    version: '79.1',
    file: 'pool/main/libi/libicu/libicu_79.1_aarch64.deb',
    sha256: '83c980a010e957738e3567127801d66a1b9bd7e404a4fda98788048ee57d606c',
    license: 'share/doc/libicu/LICENSE',
  },
  {
    name: 'libsqlite',
    version: '3.54.1-2',
    file: 'pool/main/libs/libsqlite/libsqlite_3.54.1-2_aarch64.deb',
    sha256: '3f6368dbaa1faf4d6edf2844f6312d5eea25ebf1aea5912bd5cf622f7cb0083c',
    license: 'share/doc/libsqlite/copyright',
  },
]

const libraries = [
  ['lib/libc++_shared.so', 'libc++_shared.so'],
  ['lib/libcares.so', 'libcares.so'],
  ['lib/libcrypto.so.3', 'libcrypto.so'],
  ['lib/libssl.so.3', 'libssl.so'],
  ['lib/libicudata.so.79', 'libicudata.so'],
  ['lib/libicui18n.so.79', 'libicui18n.so'],
  ['lib/libicuuc.so.79', 'libicuuc.so'],
  ['lib/libsqlite3.so.0', 'libsqlite3.so'],
  ['lib/libz.so.1', 'libz.so'],
]

const sonames = [
  ['libcrypto.so.3', 'libcrypto.so'],
  ['libssl.so.3', 'libssl.so'],
  ['libicudata.so.79', 'libicudata.so'],
  ['libicui18n.so.79', 'libicui18n.so'],
  ['libicuuc.so.79', 'libicuuc.so'],
  ['libsqlite3.so.0', 'libsqlite3.so'],
  ['libz.so.1', 'libz.so'],
]

const hashFile = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

async function downloadPackage(pkg) {
  const destination = path.join(packageDirectory, `${pkg.name}.deb`)
  if (fs.existsSync(destination) && hashFile(destination) === pkg.sha256) return destination
  const url = baseUrl + pkg.file
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, {
      headers: { 'user-agent': 'our-free-model-android-node/1' },
      signal: AbortSignal.timeout(180000),
    })
    if (!response.ok) throw new Error(`下载 ${pkg.name} 失败：HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    const digest = crypto.createHash('sha256').update(buffer).digest('hex')
    if (digest !== pkg.sha256) {
      if (attempt === 0) {
        console.warn(`  ${pkg.name} 下载校验失败，重试一次`)
        continue
      }
      throw new Error(`下载 ${pkg.name} 的 SHA256 不匹配`)
    }
    fs.mkdirSync(packageDirectory, { recursive: true })
    fs.writeFileSync(destination, buffer)
    return destination
  }
  throw new Error(`无法下载 ${pkg.name}`)
}

function extractDeb(deb, destination) {
  fs.mkdirSync(destination, { recursive: true })
  try {
    execFileSync('dpkg-deb', ['-x', deb, destination], { stdio: 'ignore' })
    return
  } catch {
    // 没有 dpkg 的构建机：.deb 是 ar 归档，数据段是 data.tar.xz。
  }
  const work = fs.mkdtempSync(path.join(cacheDirectory, 'ar-'))
  try {
    execFileSync('ar', ['x', deb], { cwd: work, stdio: 'ignore' })
    execFileSync('tar', ['-xJf', path.join(work, 'data.tar.xz'), '-C', destination], { stdio: 'ignore' })
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

function prepareRoot() {
  const manifest = JSON.stringify(packages.map(pkg => `${pkg.name}@${pkg.version}`))
  const manifestFile = path.join(cacheDirectory, 'manifest.json')
  const node = path.join(rootDirectory, termuxPrefix, 'bin/node')
  const valid = fs.existsSync(manifestFile)
    && fs.readFileSync(manifestFile, 'utf8') === manifest
    && fs.existsSync(node)
  if (valid) return
  fs.rmSync(rootDirectory, { recursive: true, force: true })
  for (const pkg of packages) {
    extractDeb(path.join(packageDirectory, `${pkg.name}.deb`), rootDirectory)
  }
  fs.writeFileSync(manifestFile, manifest)
}

// Node 的 config.gypi 里也内嵌了 Termux 的 RUNPATH/库名文本，全局替换会把
// process.config 的 JSON 改坏。动态链接器只读取 .dynstr，因此只在该节内替换。
function dynstrRange(buffer) {
  if (buffer.length < 64 || buffer.readUInt32BE(0) !== 0x7f454c46) {
    throw new Error('不是 ELF 文件')
  }
  if (buffer[4] !== 2 || buffer[5] !== 1) throw new Error('仅支持 64 位小端 ELF')
  const shoff = Number(buffer.readBigUInt64LE(0x28))
  const shentsize = buffer.readUInt16LE(0x3a)
  const shnum = buffer.readUInt16LE(0x3c)
  const shstrndx = buffer.readUInt16LE(0x3e)
  if (!shoff || !shentsize || !shnum || shstrndx >= shnum) throw new Error('ELF 节表无效')
  const section = index => {
    const base = shoff + index * shentsize
    return {
      nameOffset: buffer.readUInt32LE(base),
      offset: Number(buffer.readBigUInt64LE(base + 0x18)),
      size: Number(buffer.readBigUInt64LE(base + 0x20)),
    }
  }
  const strings = section(shstrndx)
  const nameEnd = Math.min(buffer.length, strings.offset + strings.size)
  for (let index = 0; index < shnum; index++) {
    const { nameOffset, offset, size } = section(index)
    const start = strings.offset + nameOffset
    if (start >= nameEnd) continue
    const end = buffer.indexOf(0, start)
    if (end === -1 || end > nameEnd) continue
    if (buffer.toString('utf8', start, end) === '.dynstr') {
      if (offset + size > buffer.length) throw new Error('ELF .dynstr 越界')
      return [offset, offset + size]
    }
  }
  throw new Error('ELF 缺少 .dynstr')
}

function patchElf(buffer, replacements) {
  const [start, end] = dynstrRange(buffer)
  for (const [from, to] of replacements) {
    const source = Buffer.from(from)
    const target = Buffer.alloc(source.length)
    const value = Buffer.from(to)
    if (value.length > source.length) throw new Error(`ELF 字符串过长：${to}`)
    value.copy(target)
    let index = buffer.indexOf(source, start)
    while (index !== -1 && index < end) {
      if (index + source.length > end) throw new Error(`ELF 字符串跨越 .dynstr 边界：${from}`)
      target.copy(buffer, index)
      index = buffer.indexOf(source, index + source.length)
    }
  }
  return buffer
}

// Node 启动时会 JSON.parse 内嵌的 config.gypi；补丁后必须仍是合法 JSON。
function verifyEmbeddedConfig(buffer) {
  const marker = Buffer.from('{\n  "variables": {')
  const start = buffer.indexOf(marker)
  if (start === -1) return
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let index = start; index < buffer.length; index++) {
    const byte = buffer[index]
    if (inString) {
      if (escaped) escaped = false
      else if (byte === 0x5c) escaped = true
      else if (byte === 0x22) inString = false
      continue
    }
    if (byte === 0x22) inString = true
    else if (byte === 0x7b) depth++
    else if (byte === 0x7d && --depth === 0) {
      end = index + 1
      break
    }
  }
  if (end === -1) throw new Error('无法定位 Node 内嵌的 config.gypi')
  try {
    JSON.parse(buffer.toString('utf8', start, end))
  } catch (error) {
    throw new Error(`Node 内嵌 config.gypi 已损坏：${error.message}`)
  }
}

function writeLibrary(source, destination, replacements) {
  const buffer = patchElf(fs.readFileSync(source), replacements)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.writeFileSync(destination, buffer, { mode: 0o755 })
  fs.chmodSync(destination, 0o755)
  return buffer
}

function stageLibraries() {
  const replacements = sonames.map(([from, to]) => [from, to])
  replacements.push(['/data/data/com.termux/files/usr/lib', '$ORIGIN'])
  const root = path.join(rootDirectory, termuxPrefix)
  const node = path.join(root, 'bin/node')
  if (!fs.existsSync(node)) throw new Error('Termux 包中缺少 Node 二进制')
  const stagedNode = writeLibrary(node, path.join(jniLibsDirectory, 'libnode.so'), replacements)
  verifyEmbeddedConfig(stagedNode)
  for (const [source, target] of libraries) {
    const file = path.join(root, source)
    if (!fs.existsSync(file)) throw new Error(`Termux 包中缺少共享库：${source}`)
    writeLibrary(file, path.join(jniLibsDirectory, target), replacements)
  }
  return { node: path.join(jniLibsDirectory, 'libnode.so'), libraries: libraries.length }
}

function verifyNeeded() {
  const node = path.join(jniLibsDirectory, 'libnode.so')
  let output
  try {
    output = execFileSync('readelf', ['-d', node], { encoding: 'utf8' })
  } catch {
    return
  }
  const system = new Set(['libc.so', 'libm.so', 'libdl.so', 'liblog.so', 'libandroid.so'])
  const needed = [...output.matchAll(/Shared library: \[([^\]]+)\]/g)].map(match => match[1])
  const staged = new Set(libraries.map(([, target]) => target))
  const missing = needed.filter(name => !system.has(name) && !staged.has(name))
  if (missing.length) throw new Error(`Node 仍依赖未打包的库：${missing.join(', ')}`)
}

function stageServiceFiles(destination) {
  const root = path.join(rootDirectory, termuxPrefix)
  const certificate = path.join(root, 'etc/tls/cert.pem')
  if (!fs.existsSync(certificate)) throw new Error('Termux 包中缺少 CA 证书')
  const targetCertificate = path.join(destination, 'service/etc/tls/cert.pem')
  fs.mkdirSync(path.dirname(targetCertificate), { recursive: true })
  fs.copyFileSync(certificate, targetCertificate)
  fs.mkdirSync(path.join(destination, 'runtime'), { recursive: true })

  const notices = [
    'Our Free Model Android runtime',
    '',
    '本项目在 Android 安装包内附带以下 Termux 软件包，用于提供 Node.js 运行时。',
    '各软件包按其原始许可证分发；许可证全文如下。',
    '',
  ]
  for (const pkg of packages) {
    notices.push(`===== ${pkg.name} ${pkg.version} =====`, '')
    const license = path.join(root, pkg.license)
    if (fs.existsSync(license)) notices.push(fs.readFileSync(license, 'utf8').trim(), '')
    else notices.push('（此软件包未提供许可证文件，请参见上游项目。）', '')
  }
  notices.push(`Node.js ${packages[0].version}`, `Termux packages: ${packages.map(pkg => `${pkg.name}@${pkg.version}`).join(', ')}`, '')
  fs.writeFileSync(path.join(destination, 'service/ANDROID_RUNTIME_NOTICES.txt'), notices.join('\n'))
  fs.writeFileSync(path.join(destination, 'runtime/version.json'), JSON.stringify({
    source: 'termux',
    node: packages[0].version,
    arch: 'arm64',
    packages: packages.map(pkg => `${pkg.name}@${pkg.version}`),
  }, null, 2) + '\n')
}

export async function prepareAndroidNode({ destination }) {
  fs.mkdirSync(cacheDirectory, { recursive: true })
  for (const pkg of packages) {
    process.stdout.write(`准备 Android Node 运行时：${pkg.name} ${pkg.version}\n`)
    await downloadPackage(pkg)
  }
  prepareRoot()
  const staged = stageLibraries()
  verifyNeeded()
  stageServiceFiles(destination)
  console.log(`Android Node 运行时已就绪：libnode.so 及 ${staged.libraries} 个共享库（arm64-v8a）`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const destination = path.join(repositoryRoot, 'packages/desktop/src-tauri/resources')
  prepareAndroidNode({ destination }).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
