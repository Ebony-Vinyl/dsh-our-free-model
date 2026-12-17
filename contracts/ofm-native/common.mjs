import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(row => canonical(row ?? null)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
export const digest = value => sha256(canonical(value))
export const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
export const jsonBytes = value => `${JSON.stringify(value, null, 2)}\n`

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, jsonBytes(value), { flag: 'wx' })
    fs.renameSync(temporary, file)
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
  }
}

export function inside(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes('\0') || path.isAbsolute(relative)) throw new Error('expected a relative path')
  if (relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`unsafe path: ${relative}`)
  const target = path.resolve(root, relative)
  const resolvedRoot = fs.realpathSync(root)
  const relativeTarget = path.relative(path.resolve(root), target)
  if (relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) throw new Error('path escapes root')
  let ancestor = target
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor)
  const realRelative = path.relative(resolvedRoot, fs.realpathSync(ancestor))
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw new Error('symlink escapes root')
  return target
}

export function unique(values, label) {
  if (new Set(values).size !== values.length) throw new Error(`duplicate ${label}`)
}

export function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}
