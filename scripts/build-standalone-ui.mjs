/** 从独立端源码生成全部本地资源；检查模式不写文件。 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { checkClientBuild } from './build-client.mjs'
import { buildSponsor } from './build-sponsor.mjs'

checkClientBuild()
buildSponsor({ check: true })

const require = createRequire(import.meta.url)
const project = fileURLToPath(new URL('../packages/standalone/', import.meta.url))
/* The offline CI job installs the root dependencies only — "the suites are
   plain Node scripts" — while this generator needs the standalone frontend's
   bundler. `--check` can still verify the committed manifest without building:
   every listed asset exists, and nothing unreferenced was left behind. The
   standalone-frontend job installs vite and runs the full comparison. */
let build
try {
  ({ build } = await import(pathToFileURL(require.resolve('vite', { paths: [project] })).href))
} catch (error) {
  if (!process.argv.includes('--check')) throw error
  const directory = new URL('../packages/standalone/web/', import.meta.url)
  const listed = JSON.parse(fs.readFileSync(new URL('assets.json', directory), 'utf8'))
  for (const page of ['index.html', 'studio.html']) {
    if (!fs.existsSync(new URL(page, directory))) throw new Error(`独立端页面缺失：${page}`)
  }
  if (!listed.includes('studio-app.js')) throw new Error('独立端资源清单缺少 Studio 入口')
  for (const name of listed) if (!fs.existsSync(new URL(name, directory))) throw new Error(`独立端资源缺失：${name}`)
  const stale = fs.readdirSync(directory).filter(name => /^[\w-]+\.(js|css)$/.test(name) && !listed.includes(name))
  if (stale.length > 0) throw new Error(`独立端存在未引用的旧资源：${stale.join(', ')}`)
  console.log(`独立端无 bundler（${String(error?.code ?? error)}）：${listed.length} 个已登记资源存在且无未引用文件`)
  process.exit(0)
}
const result = await build({ configFile: `${project}/vite.config.mjs`, configLoader: 'native', logLevel: 'warn' })
const output = Array.isArray(result) ? result.flatMap(value => value.output) : result.output
const files = new Map(output.map(file => [file.fileName, file.type === 'chunk' ? file.code : Buffer.from(file.source)]))
const indexPage = files.get('index.html')?.toString('utf8')
const studioPage = files.get('studio.html')?.toString('utf8')
if (!indexPage || !studioPage) throw new Error('构建没有产生独立端主页或 Studio 页面')
const assetReferences = /((?:src|href)=")\.\/([\w-]+\.(?:js|css))"/g
const rewriteAssetReferences = (html, base) => html.replace(assetReferences, (_match, attribute, name) => `${attribute}${base}${name}"`)
files.set('index.html', rewriteAssetReferences(indexPage, '/assets/'))
files.set('studio.html', rewriteAssetReferences(studioPage, './assets/'))
const assets = [...files.keys()].filter(name => name !== 'index.html' && name !== 'studio.html').sort()
if (assets.some(name => !/^[\w-]+\.(js|css)$/.test(name))) throw new Error('构建产生了未支持的资源路径')
for (const [page, base] of [['index.html', '/assets/'], ['studio.html', './assets/']]) {
  for (const [, url] of files.get(page).matchAll(/(?:src|href)="([^"]+)"/g)) {
    if (url.startsWith('data:')) continue
    if (!url.startsWith(base) || !assets.includes(url.slice(base.length))) throw new Error(`${page} 引用了未登记的静态资源：${url}`)
  }
}
files.set('assets.json', JSON.stringify(assets, null, 2) + '\n')
const directory = new URL('../packages/standalone/web/', import.meta.url)
const manifest = new URL('assets.json', directory)
const previous = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : ['channels.js', 'channels.css']
const existing = fs.readdirSync(directory).filter(name => /^[\w-]+\.(js|css)$/.test(name))
const obsolete = existing.filter(name => !files.has(name))
if (process.argv.includes('--check') && obsolete.length > 0) {
  throw new Error(`独立端存在未引用的旧资源：${obsolete.join(', ')}`)
}
for (const [name, content] of files) {
  const file = new URL(name, directory)
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(file) || !fs.readFileSync(file).equals(Buffer.from(content))) {
      throw new Error(`独立端资源需要重新生成：${name}`)
    }
  } else fs.writeFileSync(file, content)
}
if (!process.argv.includes('--check')) {
  for (const name of new Set([...previous, ...obsolete])) {
    if (/^[\w-]+\.(js|css)$/.test(name) && !files.has(name)) fs.rmSync(new URL(name, directory), { force: true })
  }
}
console.log(`独立端页面生成一致：${assets.length} 个本地资源，含插件 Studio 入口`)
