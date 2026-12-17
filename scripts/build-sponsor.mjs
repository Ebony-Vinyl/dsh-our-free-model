import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { readClientSource } from './build-client.mjs'

const root = new URL('../', import.meta.url)
const readText = file => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n')

export function buildSponsor({ check = false } = {}) {
  const marker = '    // BEGIN GENERATED SPONSOR'
  const parts = readClientSource().parts.filter(part => part.bytes.includes(marker))
  if (parts.length === 0) return '插件端已移除赞助组件，跳过广告内联'
  if (parts.length !== 1) throw new Error('广告内联位置必须位于一个 client/src 片段')
  const part = parts[0]
  const old = part.bytes.toString('utf8')
  const pattern = /    \/\/ BEGIN GENERATED SPONSOR[\s\S]*?    \/\/ END GENERATED SPONSOR/g
  if ([...old.matchAll(pattern)].length !== 1) throw new Error(`${part.name}: 广告内联位置不存在或重复`)
  const source = readText(new URL('src/sponsor.js', root)).replace(/^export /gm, '')
  const css = readText(new URL('src/sponsor.css', root))
  const image = fs.readFileSync(new URL('docs/images/sponsor-beichen-examples.jpg', root)).toString('base64')
  const block = `    // BEGIN GENERATED SPONSOR\n${source}\n    const SPONSOR_CSS = ${JSON.stringify(css)}\n    const SPONSOR_IMAGE = 'data:image/jpeg;base64,${image}'\n    const { SponsorPage, SponsorNotice } = createSponsorUI(React, SPONSOR_IMAGE, ReactDOM.createPortal)\n    // END GENERATED SPONSOR`
  const next = old.replace(pattern, () => block)
  if (check && next !== old) throw new Error(`${part.name}: 请运行 node scripts/build-sponsor.mjs，再运行 node scripts/build-client.mjs`)
  if (!check && next !== old) fs.writeFileSync(new URL(part.name, root), next)
  return '共享赞助广告组件与插件源码片段一致'
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.slice(2).some(argument => argument !== '--check')) throw new Error('Usage: node scripts/build-sponsor.mjs [--check]')
  console.log(buildSponsor({ check: process.argv.includes('--check') }))
}
