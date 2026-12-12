import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { normalizeModel, normalizeDetail, normalizeFiles, downloadPlan, facets } from '../normalize.mjs'
import { publicJson } from '../../contracts.mjs'

const fixture = async name => JSON.parse(await fs.readFile(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
test('real hf-mirror fixtures normalize to bounded public DTOs and the verified Qwen LFS plan', async () => {
  const search = (await fixture('search-qwen')).map(normalizeModel), raw = await fixture('qwen-detail'), readme = await fixture('qwen-readme')
  const model = normalizeDetail(raw, { readme: readme.markdown }), files = normalizeFiles(await fixture('qwen-tree')), provenance = await fixture('PROVENANCE')
  publicJson({ models: search }); publicJson({ model }); publicJson({ files }); publicJson(facets(search))
  assert.equal(search.length, 30); assert.equal(model.revision, provenance.revision); assert.equal(model.commercialOk, true)
  assert.equal(files.find(file => /fp16\.gguf$/.test(file.path)).quant, 'F16')
  const plan = downloadPlan(model, files, { quant: 'Q2_K' })
  assert.equal(plan.totalBytes, 415182688); assert.equal(plan.files[0].sha256, '9ee36184e616dfc76df4f5dd66f908dbde6979524ae36e6cefb67f532f798cb8')
  assert.ok(plan.warnings.includes('LICENSE_NOT_VERIFIED')); assert.equal(provenance.host, 'hf-mirror.com')
})
