type Schema = Record<string, unknown>

/** One budget for the complete tool list, including copies expanded from pointers. */
export function schemaRepair(stage: number, limit: number, tools = 1) {
  let budget = limit
  return (root: Schema): Schema => {
    if (tools <= 0 || budget < tools) throw new Error('工具定义超过节点上限')
    const share = Math.floor(budget / tools--)
    if (share < 2 && root && typeof root === 'object' && Object.keys(root).length) {
      throw new Error('工具定义超过节点上限，无法保留参数结构')
    }
    let remaining = share
    const active = new Set<object>()
    function visit(value: unknown, depth: number, map = ''): unknown {
      if (--remaining < 0 || depth > 32) return {}
      if (!value || typeof value !== 'object') return value
      if (active.has(value)) return {}
      active.add(value)
      try {
        if (Array.isArray(value)) {
          const result = []
          for (const item of value) {
            if (remaining <= 0) break
            result.push(visit(item, depth + 1))
          }
          return result
        }
        const node = value as Schema
        const result: Schema = Object.create(null)
        if (!map && stage >= 2 && typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
          let target: unknown = root
          for (const part of node.$ref.slice(2).split('/')) {
            const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
            if (!target || typeof target !== 'object' || !Object.hasOwn(target, key)) { target = undefined; break }
            target = (target as Schema)[key]
          }
          if (target) Object.assign(result, visit(target, depth + 1))
        }
        const props = node.properties as Schema | undefined
        const remove = !map && stage !== 3 && props && Object.hasOwn(props, '$ref')
        for (const key in node) {
          if (remaining <= 0) break
          if (!Object.hasOwn(node, key)) continue
          if (key === '$ref' && (map ? map === 'properties' && stage !== 3 : stage >= 2)) continue
          result[key] = visit(node[key], depth + 1, !map && ['properties', '$defs', 'definitions'].includes(key) ? key : '')
        }
        if (remove && remaining >= 2) {
          remaining -= 2
          const hint = (props.$ref as Schema)?.description
          result.description = [node.description, '$ref', hint].filter(v => typeof v === 'string').join(' ')
          result.additionalProperties = true
          if (Array.isArray(result.required)) result.required = result.required.filter(key => key !== '$ref')
        }
        return result
      } finally { active.delete(value) }
    }
    const result = visit(root, 0) as Schema
    budget -= share - remaining
    return result
  }
}
