import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { stableStringify } from '../src/canonical-json.js'
import { stableStringify as updaterStringify } from '../src/updater.js'
import { stableStringify as sourceStringify, objectHash } from '../src/plugin-platform/sources/security.mjs'

const goldenVectors = [
  ['sorted keys', { zebra: 1, alpha: 2 }, '{"alpha":2,"zebra":1}'],
  ['integer-like keys sort lexically', { 2: 'two', 10: 'ten', 1: 'one' }, '{"1":"one","10":"ten","2":"two"}'],
  ['nested objects', { zebra: { beta: 2, alpha: 1 }, alpha: 0 }, '{"alpha":0,"zebra":{"alpha":1,"beta":2}}'],
  ['nested arrays', [{ beta: 2, alpha: 1 }, [3, { zebra: 4, alpha: 5 }]], '[{"alpha":1,"beta":2},[3,{"alpha":5,"zebra":4}]]'],
  ['object undefined omitted', { zebra: undefined, alpha: 1 }, '{"alpha":1}'],
  ['all object values undefined', { beta: undefined, alpha: undefined }, '{}'],
  ['array undefined becomes null', [undefined, 1, undefined], '[null,1,null]'],
  ['nested undefined', { beta: [undefined, { hidden: undefined, alpha: null }], alpha: undefined }, '{"beta":[null,{"alpha":null}]}'],
  ['root undefined becomes null', undefined, 'null'],
  ['root null', null, 'null'],
  ['object null retained', { beta: null, alpha: 1 }, '{"alpha":1,"beta":null}'],
  ['array null retained', [null, [null]], '[null,[null]]'],
  ['zero', 0, '0'],
  ['negative zero', -0, '0'],
  ['finite numbers', [42, -17, 1.25, 1e21, 1e-7], '[42,-17,1.25,1e+21,1e-7]'],
  ['NaN', NaN, 'null'],
  ['positive infinity', Infinity, 'null'],
  ['negative infinity', -Infinity, 'null'],
  ['nonfinite numbers in objects and arrays', { beta: [NaN, Infinity, -Infinity], alpha: NaN }, '{"alpha":null,"beta":[null,null,null]}'],
  ['booleans', [true, false], '[true,false]'],
  ['Unicode text', '中文 café 😀', '"中文 café 😀"'],
  ['Unicode keys', { '😀': 'emoji', '中': '文', a: 'ASCII', 'é': 'accent' }, '{"a":"ASCII","é":"accent","中":"文","😀":"emoji"}'],
  ['combining characters preserved', ['é', 'e\u0301'], '["é","é"]'],
  ['lone surrogate escaped', '\ud800', '"\\ud800"'],
  ['escaped strings and keys', { '"': 'line\n\t\\' }, '{"\\\"":"line\\n\\t\\\\"}'],
  ['empty string', '', '""'],
  ['empty object', {}, '{}'],
  ['empty array', [], '[]'],
  ['nested empty values', { beta: [{}, []], alpha: {} }, '{"alpha":{},"beta":[{},[]]}'],
  ['sparse array slots preserved', new Array(3), '[,,]'],
  ['sparse array and explicit undefined differ', [, undefined, null], '[,null,null]'],
  ['inherited properties omitted', Object.assign(Object.create({ inherited: 1 }), { own: 2 }), '{"own":2}'],
]

test('updater and source exports retain the shared implementation', () => {
  assert.equal(updaterStringify, stableStringify)
  assert.equal(sourceStringify, stableStringify)
})

for (const [name, value, expected] of goldenVectors) {
  test(`canonical JSON: ${name}`, () => {
    assert.deepEqual(Buffer.from(stableStringify(value)), Buffer.from(expected))
    assert.deepEqual(Buffer.from(sourceStringify(value)), Buffer.from(expected))
    assert.equal(objectHash(value), createHash('sha256').update(expected).digest('hex'))
  })
}
