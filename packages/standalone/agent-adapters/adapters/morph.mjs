/**
 * Mister Morph, read from Magpie's internal/agent/morph.go (revision
 * 3bf298e7, MIT): ~/.morph/config.yaml, or $MISTER_MORPH_CONFIG. Magpie
 * writes llm.inference_provider "openai_response_compatible", llm.endpoint at
 * the gateway's /v1, llm.api_key, llm.model (the catalog id), a
 * llm.headers.User-Agent of "mistermorph" and llm.context_window_tokens
 * through edit.SetYAML.
 *
 * This port refuses the write: morph's file is YAML, and the shared config
 * editors (packages/local-hub/agents/formats.mjs) are bounded JSON/JSONC/TOML
 * editors that never guess YAML. Rewriting the document with a serializer
 * would drop the user's comments, anchors and formatting, which the adapter
 * contract forbids, so no safe connect exists here. Detection and the path
 * stay usable.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { snapshotFile, writeConfigText } from '../helpers.mjs'

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function agentDir(dir) {
  let entries
  try { entries = fs.readdirSync(dir) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  }
  return entries.length === 0 || entries.some(name => name !== 'skills' && name !== '.DS_Store')
}

export function morphPath(ctx) {
  const override = (ctx.env ?? {}).MISTER_MORPH_CONFIG
  if (typeof override === 'string' && override !== '') return override
  return path.join(ctx.home, '.morph', 'config.yaml')
}

export const morph = {
  id: 'morph', name: 'Mister Morph',
  path(ctx) { return morphPath(ctx) },
  detect(ctx) {
    const file = morphPath(ctx)
    if (isFile(file)) return true
    // morph.go sets no Bin: morph is other tools' name too, and Dir stays
    // ~/.morph even when MISTER_MORPH_CONFIG names the file elsewhere.
    return agentDir(path.join(ctx.home, '.morph'))
  },
  apply(ctx) {
    const file = morphPath(ctx)
    const before = snapshotFile(file)
    const text = before.existed ? readFileSync(file, 'utf8') : ''
    const lines = text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n')
    const insert = (key, value, indent = 2) => setYamlLine(lines, key, value, indent)
    const llm = findBlock(lines, 'llm', 0)
    if (llm.start < 0) {
      if (lines.length && lines.at(-1) !== '') lines.push('')
      lines.push('llm:')
      insert('inference_provider', 'openai_response_compatible')
      insert('endpoint', v1(ctx))
      insert('api_key', ctx.gateway.key)
      insert('model', ctx.model)
      insert('context_window_tokens', '128000')
      insert('headers', '')
      insert('User-Agent', 'mistermorph', 4)
    } else {
      insert('inference_provider', 'openai_response_compatible')
      insert('endpoint', v1(ctx))
      insert('api_key', ctx.gateway.key)
      insert('model', ctx.model)
      insert('context_window_tokens', '128000')
      const headers = findBlock(lines, 'headers', 2, llm)
      if (headers.start < 0) {
        insert('headers', '')
        insert('User-Agent', 'mistermorph', 4)
      } else {
        insert('User-Agent', 'mistermorph', 4)
      }
    }
    writeConfigText(file, `${lines.join('\n').replace(/\n+$/, '')}\n`)
    return [{ file, format: 'yaml', before }]
  },
}

function v1(ctx) {
  return `${String(ctx.gateway.baseUrl).replace(/\/$/, '')}/v1`
}

function findBlock(lines, key, indent, owner) {
  const prefix = `${' '.repeat(indent)}${key}:`
  const start = lines.findIndex((line, index) => (!owner || index > owner.start) && line.startsWith(prefix))
  if (start < 0) return { start: -1, end: -1 }
  let end = lines.length
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^\s*/.exec(line)[0].length <= indent) { end = index; break }
  }
  return { start, end }
}

function yamlValue(value) {
  if (value === '') return ''
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function setYamlLine(lines, key, value, indent, owner) {
  const block = owner ?? findBlock(lines, 'llm', 0)
  const pattern = new RegExp(`^${' '.repeat(indent)}${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`)
  const at = lines.findIndex((line, index) => index > block.start && index < block.end && pattern.test(line))
  const rendered = `${' '.repeat(indent)}${key}:${value === '' ? '' : ` ${yamlValue(value)}`}`
  if (at >= 0) { lines[at] = rendered; return }
  lines.splice(block.end, 0, rendered)
  block.end++
}

export default morph
