import { assertId, fail, isRecord } from '../contracts.mjs'

export const RUBRICS = Object.freeze([
  { id: 'correctness', name: '通用正确性', description: '检查答案的正确性、完整性与表达清晰度。', criteria: [
    { id: 'correctness', label: '正确性', weight: 0.5, guidance: '核对事实、推理和结论，指出具体错误。' },
    { id: 'completeness', label: '完整性', weight: 0.3, guidance: '覆盖任务的全部要求，指出遗漏和未满足的约束。' },
    { id: 'clarity', label: '清晰度', weight: 0.2, guidance: '表达明确、逻辑连贯，提供必要的解释。' },
  ] },
  { id: 'code', name: '代码审查', description: '检查代码能否运行、边界处理和可读性。', criteria: [
    { id: 'runnable', label: '可运行', weight: 0.45, guidance: '检查语法、接口和执行逻辑；未执行时不得声称已实际运行。' },
    { id: 'boundaries', label: '边界', weight: 0.35, guidance: '检查异常输入、边界条件、错误处理和资源释放。' },
    { id: 'readability', label: '可读性', weight: 0.2, guidance: '检查命名、结构和实现复杂度。' },
  ] },
  { id: 'writing', name: '写作审查', description: '检查文章的结构、准确性和简洁程度。', criteria: [
    { id: 'structure', label: '结构', weight: 0.4, guidance: '检查层次、段落衔接和内容组织。' },
    { id: 'accuracy', label: '准确', weight: 0.35, guidance: '核对事实与论据，指出未经支持或误导的表述。' },
    { id: 'conciseness', label: '简洁', weight: 0.25, guidance: '删除重复和空泛表达，保留完成任务所需的信息。' },
  ] },
].map(rubric => Object.freeze({ ...rubric, criteria: Object.freeze(rubric.criteria.map(criterion => Object.freeze(criterion))) })))

export function normalizeRubric(rubric) {
  if (!isRecord(rubric) || !Array.isArray(rubric.criteria) || !rubric.criteria.length || rubric.criteria.length > 32
    || !['name', 'description'].every(key => typeof rubric[key] === 'string' && rubric[key].trim() && rubric[key].length <= 2000)) fail('LH_INVALID_INPUT', 400)
  assertId(rubric.id)
  const ids = new Set()
  let totalWeight = 0
  for (const criterion of rubric.criteria) {
    if (!isRecord(criterion) || !['label', 'guidance'].every(key => typeof criterion[key] === 'string' && criterion[key].trim() && criterion[key].length <= 2000)
      || typeof criterion.weight !== 'number' || !Number.isFinite(criterion.weight) || criterion.weight < 0) fail('LH_INVALID_INPUT', 400)
    assertId(criterion.id)
    if (ids.has(criterion.id)) fail('LH_INVALID_INPUT', 400)
    ids.add(criterion.id)
    totalWeight += criterion.weight
  }
  if (!Number.isFinite(totalWeight) || totalWeight <= 0) fail('LH_INVALID_INPUT', 400)
  return { id: rubric.id, name: rubric.name, description: rubric.description,
    criteria: rubric.criteria.map(({ id, label, weight, guidance }) => ({ id, label, weight: weight / totalWeight, guidance })) }
}

export function getRubric(id) {
  assertId(id)
  const rubric = RUBRICS.find(candidate => candidate.id === id)
  if (!rubric) fail('LH_NOT_FOUND', 404)
  return normalizeRubric(rubric)
}
