import { isRecord } from '../contracts.mjs'

export const DTYPES = Object.freeze(['bool', 'float32', 'float64', 'int32', 'int64', 'string', 'stringlist', 'timestamp[us]'])
export const MODEL_IDS = Object.freeze(['kumo-relational', 'kumo-tabular'])
export const TASKS = Object.freeze(['binary_classification', 'regression'])
export const MAX_STRUCTURED_BYTES = 192 * 1024
export const MAX_STRUCTURED_ROWS = 4_000
export const MAX_STRUCTURED_NODES = 10_000
const own = (value, key) => Object.hasOwn(value, key)
const name = value => typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f]/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value)

function nodeCount(value) {
  let nodes = 0
  const stack = [value]
  while (stack.length) {
    const item = stack.pop()
    if (++nodes > MAX_STRUCTURED_NODES) return nodes
    if (Array.isArray(item)) for (const child of item) stack.push(child)
    else if (item && typeof item === 'object') for (const child of Object.values(item)) stack.push(child)
  }
  return nodes
}

export function isRfc3339Timestamp(value) {
  if (typeof value !== 'string') return false
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-](\d{2}):(\d{2}))$/.exec(value)
  if (!parts) return false
  const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
    && Number(parts[4]) <= 23 && Number(parts[5]) <= 59 && Number(parts[6]) <= 59
    && (parts[7] === 'Z' || Number(parts[8]) <= 23 && Number(parts[9]) <= 59)
    && Number.isFinite(Date.parse(value))
}

function matchesType(value, dtype) {
  if (value === null) return true
  if (dtype === 'bool') return typeof value === 'boolean'
  if (dtype === 'string') return typeof value === 'string'
  if (dtype === 'stringlist') return Array.isArray(value) && value.every(item => typeof item === 'string')
  if (dtype === 'timestamp[us]') return isRfc3339Timestamp(value)
  if (dtype === 'int32') return Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31
  if (dtype === 'int64') return Number.isSafeInteger(value)
  return typeof value === 'number' && Number.isFinite(value) && (dtype !== 'float32' || Number.isFinite(Math.fround(value)))
}

export function validateStructuredSchema(envelope) {
  const errors = []
  const issue = (path, message) => errors.push({ path, code: 'LH_INVALID_INPUT', message })
  if (!isRecord(envelope)) { issue('$', 'A structured prediction envelope is required'); return errors }
  let serialized
  try { serialized = JSON.stringify(envelope) } catch { issue('$', 'The envelope must contain JSON data'); return errors }
  if (typeof serialized !== 'string') { issue('$', 'The envelope must contain JSON data'); return errors }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_STRUCTURED_BYTES) {
    issue('$', `Structured envelope exceeds ${MAX_STRUCTURED_BYTES} bytes`)
    return errors
  }
  if (nodeCount(envelope) > MAX_STRUCTURED_NODES) {
    issue('$', `Structured envelope exceeds ${MAX_STRUCTURED_NODES} nodes`)
    return errors
  }
  if (!MODEL_IDS.includes(envelope.model)) issue('model', 'Unsupported structured prediction model')
  // The SDK sends a task object and omits the target from rows to score.
  // Keep accepting existing local validation documents with a string task.
  const sdk = isRecord(envelope.task)
  const kind = sdk ? envelope.task.kind : envelope.task
  const target = sdk ? envelope.task.target?.column_name : undefined
  if (!TASKS.includes(kind) && !(sdk && kind === 'classification')) issue('task', 'Unsupported structured prediction task')
  if (sdk) {
    const columns = envelope.schema?.instance_table?.columns
    if (!name(target) || !isRecord(columns) || !own(columns, target) || envelope.task.target.dtype !== columns[target]?.dtype) {
      issue('task.target', 'The target must name a schema column with its declared dtype')
    }
    for (const section of ['context', 'predict']) {
      if (!envelope[section]?.instance_table?.rows?.length) issue(section, 'At least one row is required')
    }
    if (envelope.model === 'kumo-relational' && (!isRecord(envelope.schema?.related_tables)
      || !Array.isArray(envelope.schema?.relationships) || !envelope.schema.relationships.length)) {
      issue('schema.relationships', 'Use a materialized Kumo Relational request')
    }
  }
  for (const key of ['schema', 'context', 'predict', 'output']) {
    if (!isRecord(envelope[key])) issue(key, 'Required object is missing or invalid')
  }
  // Inspect related tables with the same column checks without rewriting
  // the SDK's wire structure or losing its relation and time metadata.
  const tablesOf = (section, path) => {
    if (!isRecord(section)) return null
    if (!sdk) return section
    const related = section.related_tables
    if (related !== undefined && (!isRecord(related) || own(related, 'instance_table') || envelope.model !== 'kumo-relational')) {
      issue(path + '.related_tables', 'Unexpected related tables')
      return null
    }
    return { instance_table: section.instance_table, ...related }
  }
  const schema = tablesOf(envelope.schema, 'schema')
  if (schema) {
    if (!own(schema, 'instance_table')) issue('schema.instance_table', 'The instance table schema is required')
    for (const [tableName, table] of Object.entries(schema)) {
      const path = `schema.${tableName}`
      if (!name(tableName) || !isRecord(table) || !isRecord(table.columns) || !Object.keys(table.columns).length) {
        issue(path, 'A named table with a nonempty columns dictionary is required')
        continue
      }
      for (const [column, definition] of Object.entries(table.columns)) {
        if (!name(column) || !isRecord(definition) || !DTYPES.includes(definition.dtype)) issue(`${path}.columns.${column}.dtype`, 'Unsupported column name or dtype')
      }
    }
  }
  let totalRows = 0, rowLimitReported = false
  function tableData(value, tableName, path) {
    if (!isRecord(value) || value.format !== 'arrays' || !Array.isArray(value.columns) || !value.columns.length || !Array.isArray(value.rows)) {
      issue(path, 'A table requires format arrays, columns and rows')
      return
    }
    if (value.columns.some(column => !name(column)) || new Set(value.columns).size !== value.columns.length) {
      issue(`${path}.columns`, 'Column names must be valid and unique')
      return
    }
    if (totalRows + value.rows.length > MAX_STRUCTURED_ROWS) {
      if (!rowLimitReported) issue('$', `Structured envelope exceeds ${MAX_STRUCTURED_ROWS} rows`)
      rowLimitReported = true
      return
    }
    totalRows += value.rows.length
    const definition = schema && own(schema, tableName) && isRecord(schema[tableName]?.columns) ? schema[tableName].columns : null
    if (schema && !definition) issue(path, 'Table data must have a matching schema')
    if (definition) {
      const scoring = sdk && path === 'predict.instance_table'
      if (scoring && value.columns.includes(target)) issue(path + '.columns', 'Do not include the target in rows to score')
      for (const column of Object.keys(definition)) {
        if (scoring && column === target) continue
        if (!value.columns.includes(column)) issue(`${path}.columns`, 'Table columns must cover every schema column')
      }
      for (const column of value.columns) {
        if (!own(definition, column)) issue(`${path}.columns`, 'Table columns must be declared in schema')
      }
    }
    for (const [rowIndex, row] of value.rows.entries()) {
      if (!Array.isArray(row) || row.length !== value.columns.length) {
        issue(`${path}.rows[${rowIndex}]`, 'Row length must match the column count')
        continue
      }
      for (const [columnIndex, column] of value.columns.entries()) {
        const dtype = definition && own(definition, column) ? definition[column]?.dtype : null
        if (DTYPES.includes(dtype) && !matchesType(row[columnIndex], dtype)) issue(`${path}.rows[${rowIndex}][${columnIndex}]`, dtype === 'timestamp[us]' ? 'Timestamp must be a valid RFC3339 string with Z or a UTC offset' : 'Value does not match the declared dtype')
      }
    }
  }
  for (const key of ['context', 'predict']) {
    const tables = tablesOf(envelope[key], key)
    if (!isRecord(tables)) continue
    if (!own(tables, 'instance_table')) issue(`${key}.instance_table`, 'The instance table is required')
    for (const [tableName, value] of Object.entries(tables)) tableData(value, tableName, `${key}.${tableName}`)
  }
  if (envelope.model === 'kumo-relational' && schema && isRecord(envelope.context)) {
    const context = sdk ? envelope.context.related_tables : envelope.context
    const associated = Object.keys(schema).filter(tableName => tableName !== 'instance_table' && isRecord(context?.[tableName]))
    if (!associated.length) issue('context', 'The relational model requires at least one associated table declared in schema')
    for (const tableName of Object.keys(schema)) {
      if (tableName !== 'instance_table' && !own(context ?? {}, tableName)) issue(`context.${tableName}`, 'An associated schema table requires context data')
    }
  }
  if (isRecord(envelope.output)) {
    const fields = envelope.output.fields, allowed = ['binary_classification', 'classification'].includes(kind) ? ['prediction', 'probabilities'] : ['prediction']
    if (!Array.isArray(fields) || !fields.length || fields.some(field => !allowed.includes(field)) || new Set(fields).size !== fields.length) issue('output.fields', 'Output fields must be unique names supported by the model task')
  }
  return errors
}
