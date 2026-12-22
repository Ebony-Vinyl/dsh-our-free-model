import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeSync } from '../../safe-remove.mjs'

test('removeSync deletes trees, ignores missing forced targets and leaves links unlinked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-safe-remove-'))
  try {
    const tree = path.join(root, 'tree')
    fs.mkdirSync(path.join(tree, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(tree, 'a.txt'), 'a')
    fs.writeFileSync(path.join(tree, 'nested', 'b.txt'), 'b')
    removeSync(tree, { recursive: true, force: true })
    assert.equal(fs.existsSync(tree), false)

    const file = path.join(root, 'file.txt')
    fs.writeFileSync(file, 'x')
    removeSync(file, { force: true })
    assert.equal(fs.existsSync(file), false)

    removeSync(path.join(root, 'missing'), { recursive: true, force: true })
    assert.equal(fs.existsSync(path.join(root, 'missing')), false)

    const target = path.join(root, 'target-dir')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'keep.txt'), 'keep')
    const link = path.join(root, 'link-dir')
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    removeSync(link, { force: true })
    assert.equal(fs.existsSync(link), false)
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep')

    const localized = path.join(root, '中文目录', '浏览器缓存')
    fs.mkdirSync(localized, { recursive: true })
    fs.writeFileSync(path.join(localized, '令牌.txt'), 'private')
    removeSync(localized, { recursive: true, force: true })
    assert.equal(fs.existsSync(localized), false)

    assert.throws(() => removeSync(path.join(root, 'missing'), { recursive: true }), { code: 'ENOENT' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
