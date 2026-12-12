import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeModel, normalizeDetail, normalizeFiles, licenseInfo, quantOf, downloadPlan, facets } from '../normalize.mjs'

test('metadata preserves unknowns, conservative licensing and GGUF quant detection', () => {
  for (const value of ['apache-2.0', 'mit', 'bsd-3-clause', 'cc0-1.0', 'cc-by-4.0']) assert.equal(licenseInfo(value).commercialOk, true)
  for (const value of ['unknown', 'other', 'custom', 'cc-by-sa-4.0', ['mit', 'custom']]) assert.equal(licenseInfo(value).commercialOk, null)
  assert.equal(licenseInfo('cc-by-nc-4.0').commercialOk, false)
  for (const quant of ['Q2_K', 'Q3_K_M', 'Q4_K_S', 'Q5_K_M', 'Q6_K', 'Q8_0', 'IQ2_XXS', 'IQ4_XS', 'F16', 'BF16']) assert.equal(quantOf(`qwen-${quant.toLowerCase()}-00001-of-00002.gguf`), quant)
  const row = normalizeModel({ id: 'owner/model', tags: ['license:mit'] })
  assert.equal(row.downloads, null); assert.equal(row.commercialOk, true); assert.equal(row.gated, null)
  assert.equal(facets([row]).licenses[0].id, 'mit')
  const detail = normalizeDetail({ id: 'a/b', sha: 'a'.repeat(40), cardData: { base_model: 'base/model', language: ['en'], license: 'other' } })
  assert.deepEqual(detail.cardData.base_model, ['base/model']); assert.equal(detail.commercialOk, null)
})
test('plan includes all shards and a unique projector; no Git SHA-1 is treated as SHA-256', () => {
  const tree = normalizeFiles([
    { path: 'model-Q4_K_M-00001-of-00002.gguf', type: 'file', size: 10, lfs: { oid: 'a'.repeat(64), size: 10 } },
    { path: 'model-Q4_K_M-00002-of-00002.gguf', type: 'file', size: 11, lfs: { oid: 'b'.repeat(64), size: 11 } },
    { path: 'mmproj-F16.gguf', type: 'file', size: 5, lfs: { oid: 'c'.repeat(64) } },
    { path: 'config.json', type: 'file', size: 20, oid: 'd'.repeat(40) },
  ])
  assert.equal(tree[3].sha256, null)
  const model = { id: 'a/b', revision: 'a'.repeat(40), license: 'mit', commercialOk: true, gated: false }
  const plan = downloadPlan(model, tree, { quant: 'Q4_K_M' })
  assert.equal(plan.files.length, 3); assert.equal(plan.totalBytes, 26); assert.equal(plan.files[0].kind, 'mmproj')
  assert.ok(plan.files.every(row => row.urls[0].includes(`/resolve/${model.revision}/`)))
  for (const host of ['us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co', 'transfer.xethub.hf.co']) assert.ok(plan.files.every(row => row.redirectHosts.includes(host)))
  assert.ok(plan.files.every(row => row.redirectHosts.length === 12 && !row.redirectHosts.includes('xethub.hf.co') && !row.redirectHosts.some(host => host.includes('*'))))
  assert.equal(downloadPlan(model, tree, { fileNames: [tree[0].path] }).files.length, 3)
  assert.ok(downloadPlan(model, tree, { fileNames: ['config.json'] }).warnings.includes('UPSTREAM_SHA256_UNAVAILABLE'))
  assert.throws(() => downloadPlan(model, tree.slice(0, 1), { quant: 'Q4_K_M' }))
  assert.throws(() => normalizeFiles([{ path: '../escape', type: 'file' }]))
  assert.throws(() => downloadPlan(model, [{ ...tree[0], sha256: null }], { fileNames: [tree[0].path] }))
})
