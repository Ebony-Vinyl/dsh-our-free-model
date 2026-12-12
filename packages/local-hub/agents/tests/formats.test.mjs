import test from 'node:test'
import assert from 'node:assert/strict'
import { parseConfig, editConfig } from '../formats.mjs'

test('narrow TOML accepts quoted keys/inline values but refuses duplicates and unsupported multiline syntax', () => {
  const before = '# Keep\n[mcp_servers."other.server"]\ncommand = "/fixed/other"\nargs = ["a", "b=c"]\n[unknown]\nmap = { x = 1, y = true } # Keep too\n'
  const after = editConfig(before, 'toml', ['mcp_servers', 'ofm-mouth'], { command: '/fixed/ofm', args: ['--stdio'] })
  assert.equal(parseConfig(after, 'toml').mcp_servers['other.server'].args[1], 'b=c')
  assert.ok(after.includes('# Keep too'))
  for (const text of ['x = 1\nx = 2\n', '[a]\nx=1\n[a]\ny=2', 'x = "truncated', 'x = [\n1,\n2]\n', '[[unknown]]\nx=1']) assert.throws(() => parseConfig(text, 'toml'))
  assert.throws(() => parseConfig('x: &a [1]\ny: *a', 'yaml'), { code: 'CONFIG_UNSUPPORTED_FORMAT' })
})
