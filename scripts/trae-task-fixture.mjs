import { createDecipheriv } from 'node:crypto'
import assert from 'node:assert/strict'

export function readTask(init) {
  const headers = new Headers(init.headers)
  const pin = headers.get('x-request-pin')
  if (!pin) return JSON.parse(init.body)
  assert.match(pin, /^[a-f0-9]{16}$/)
  assert.equal(headers.get('x-requested-at-ms').slice(0, -3), headers.get('x-requested-at'))
  const key = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex')
  Buffer.from(pin, 'hex').forEach((v, i) => { key[i] ^= v })
  const bytes = Buffer.from(init.body, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(headers.get('x-requested-at')))
  decipher.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString())
}
