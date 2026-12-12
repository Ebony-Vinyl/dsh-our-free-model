import assert from 'node:assert/strict'
import { formatNumber, formatCompact } from '../packages/standalone/frontend/format.mjs'

let checks = 0
function check(name, run) {
  run()
  checks += 1
  console.log(`  ok  ${name}`)
}

for (const locale of ['zh-CN', 'en-US']) {
  for (const [value, expected] of [
    [0, '0'], [999, '999'], [1000, '1,000'], [1500, '1,500'],
    [1e6, '1,000,000'], [1.05e6, '1,050,000'], [12.3456, '12.346'],
    [-1500, '-1,500'], [-1.05e6, '-1,050,000'],
  ]) {
    check(`${locale}: number ${value}`, () => {
      assert.equal(formatNumber(value, locale), expected)
    })
  }
  for (const [value, trimmed, fixed] of [
    [0, '0', '0'], [999, '999', '999'], [1000, '1K', '1.0K'],
    [1500, '1.5K', '1.5K'], [1e6, '1M', '1.0M'], [1.05e6, '1.1M', '1.1M'],
    [12.3456, '12.346', '12.346'], [1000.1, '1K', '1.0K'],
    [999_999, '1000K', '1000.0K'], [-1500, '-1,500', '-1,500'],
    [-1.05e6, '-1,050,000', '-1,050,000'],
  ]) {
    check(`${locale}: compact ${value}, default trims zero`, () => {
      assert.equal(formatCompact(value, locale), trimmed)
      assert.equal(formatCompact(value, locale, { trimTrailingZero: true }), trimmed)
    })
    check(`${locale}: compact ${value}, overview keeps zero`, () => {
      assert.equal(formatCompact(value, locale, { trimTrailingZero: false }), fixed)
    })
  }
  for (const [value, expected] of [
    [999, '999'], [1000, '1K'], [1500, '1.5K'], [128_000, '128K'],
    [1e6, '1000K'], [1.05e6, '1050K'], [2_097_152, '2097.2K'],
  ]) {
    check(`${locale}: models capacity ${value} keeps K`, () => {
      assert.equal(formatCompact(value, locale, { maxUnit: 'K' }), expected)
    })
  }
}

check('maximum K unit composes with fixed decimal option', () => {
  assert.equal(formatCompact(1e6, 'en-US', { maxUnit: 'K', trimTrailingZero: false }), '1000.0K')
})
check('locale is passed to number formatting', () => {
  assert.equal(formatNumber(1234.5, 'de-DE'), '1.234,5')
  assert.equal(formatNumber(1234.5, 'en-US'), '1,234.5')
})
check('compact values below K preserve locale formatting', () => {
  assert.equal(formatCompact(123.45, 'de-DE'), '123,45')
  assert.equal(formatCompact(123.45, 'en-US'), '123.45')
})

console.log(`\n${checks}/${checks} standalone format checks passed`)
