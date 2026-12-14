import { isRecord } from '../contracts.mjs'

export const DTYPES = Object.freeze(['bool', 'float32', 'float64', 'int32', 'int64', 'string', 'stringlist', 'timestamp[us]'])
export const MODEL_IDS = Object.freeze(['kumo-relational', 'kumo-tabular'])
export const TASKS = Object.freeze(['binary_classification', 'regression'])
const own = (value, key) => Object.hasOwn(value, key)
const name = value => typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f]/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value)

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
  if (!MODEL_IDS.includes(envelope.model)) issue('model', 'Unsupported structured prediction model')
  if (!TASKS.includes(envelope.task)) issue('task', 'Unsupported structured prediction task')
  for (const key of ['schema', 'context', 'predict', 'output']) {
    if (!isRecord(envelope[key])) issue(key, 'Required object is missing or invalid')
  }
  const schema = isRecord(envelope.schema) ? envelope.schema : null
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
  function tableData(value, tableName, path) {
    if (!isRecord(value) || value.format !== 'arrays' || !Array.isArray(value.columns) || !value.columns.length || !Array.isArray(value.rows)) {
      issue(path, 'A table requires format arrays, columns and rows')
      return
    }
    if (value.columns.some(column => !name(column)) || new Set(value.columns).size !== value.columns.length) {
      issue(`${path}.columns`, 'Column names must be valid and unique')
      return
    }
    const definition = schema && own(schema, tableName) && isRecord(schema[tableName]?.columns) ? schema[tableName].columns : null
    if (schema && !definition) issue(path, 'Table data must have a matching schema')
    if (definition) {
      for (const column of Object.keys(definition)) {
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
    const tables = envelope[key]
    if (!isRecord(tables)) continue
    if (!own(tables, 'instance_table')) issue(`${key}.instance_table`, 'The instance table is required')
    for (const [tableName, value] of Object.entries(tables)) tableData(value, tableName, `${key}.${tableName}`)
  }
  if (envelope.model === 'kumo-relational' && schema && isRecord(envelope.context)) {
    const associated = Object.keys(schema).filter(tableName => tableName !== 'instance_table' && isRecord(envelope.context[tableName]))
    if (!associated.length) issue('context', 'The relational model requires at least one associated table declared in schema')
    for (const tableName of Object.keys(schema)) {
      if (tableName !== 'instance_table' && !own(envelope.context, tableName)) issue(`context.${tableName}`, 'An associated schema table requires context data')
    }
  }
  if (isRecord(envelope.output)) {
    const fields = envelope.output.fields, allowed = envelope.task === 'binary_classification' ? ['prediction', 'probabilities'] : ['prediction']
    if (!Array.isArray(fields) || !fields.length || fields.some(field => !allowed.includes(field)) || new Set(fields).size !== fields.length) issue('output.fields', 'Output fields must be unique names supported by the model task')
  }
  return errors
}
