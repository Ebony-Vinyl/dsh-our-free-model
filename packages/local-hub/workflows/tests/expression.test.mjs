import test from 'node:test'
import assert from 'node:assert/strict'
import { compileExpression, evaluateCondition, evaluateValue, renderObject, renderTemplate } from '../expression.mjs'

test('template rendering interpolates paths, preserves raw types and escapes placeholders', () => {
  const context = { name: 'Ada', items: [{ label: 'first' }, { label: 'second' }], node: { llm: { text: 'hello' } }, payload: { ok: true } }
  assert.equal(renderTemplate('Hi {{ name }}!', context), 'Hi Ada!')
  assert.equal(renderTemplate('{{ items[1].label }}', context), 'second')
  assert.equal(renderTemplate('{{ node.llm.text | upper }}', context), 'HELLO')
  assert.deepEqual(renderTemplate('{{ payload }}', context), { ok: true })
  assert.equal(renderTemplate('literal \\{{ name }}', context), 'literal {{ name }}')
  assert.equal(renderTemplate('{{ missing | default("fallback") }}', context), 'fallback')
  assert.equal(renderTemplate('{{ payload | json }}', context), '{"ok":true}')
  assert.deepEqual(renderObject({ a: '{{ name }}', list: ['{{ name }}'] }, context), { a: 'Ada', list: ['Ada'] })
})

test('template rendering rejects unsafe paths and unknown filters', () => {
  assert.throws(() => renderTemplate('{{ __proto__.polluted }}', {}), { code: 'WORKFLOW_INVALID_EXPRESSION' })
  assert.throws(() => renderTemplate('{{ x | noSuchFilter }}', { x: 1 }), { code: 'WORKFLOW_INVALID_EXPRESSION' })
  assert.throws(() => renderTemplate('{{ unclosed', {}), { code: 'WORKFLOW_INVALID_EXPRESSION' })
})

test('condition expressions support comparisons, logic, functions and arithmetic', () => {
  const ctx = { score: 0.9, tags: ['urgent', 'backend'], note: '', count: 3 }
  assert.equal(evaluateCondition('score >= 0.8 && contains(tags, "urgent")', ctx), true)
  assert.equal(evaluateCondition('empty(note) || length(tags) > 5', ctx), true)
  assert.equal(evaluateCondition('not empty(tags) and count * 2 == 6', ctx), true)
  assert.equal(evaluateCondition('startsWith("hello", "he") && endsWith("world", "ld")', ctx), true)
  assert.equal(evaluateCondition('exists(missing)', ctx), false)
  assert.equal(evaluateCondition('count + 1 > 3 && tags[0] == "urgent"', ctx), true)
  assert.equal(evaluateCondition('(score > 0.5 && count < 2) || false', ctx), false)
  assert.equal(evaluateValue('number("4") * 2', {}), 8)
})

test('compiled expressions can be reused and invalid syntax fails safely', () => {
  const compiled = compileExpression('value >= threshold')
  assert.equal(compiled.condition({ value: 5, threshold: 4 }), true)
  assert.equal(compiled.condition({ value: 3, threshold: 4 }), false)
  assert.throws(() => compileExpression('1 +'), { code: 'WORKFLOW_INVALID_EXPRESSION' })
  assert.throws(() => compileExpression('eval("1")'), { code: 'WORKFLOW_INVALID_EXPRESSION' })
  assert.throws(() => evaluateCondition('__proto__ === null', {}), { code: 'WORKFLOW_INVALID_EXPRESSION' })
})
