// Offline suites are synthetic. They receive only what Node and the operating
// system need, explicit test infrastructure paths and the fixed transport mode;
// no proxy, credential or private configuration is inherited.
const TEST_ENVIRONMENT_KEYS = new Set([
  'PATH', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'WINDIR',
  'TMP', 'TEMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'OFM_PLAYWRIGHT_MODULE', 'OFM_BROWSER_EXECUTABLE', 'OFM_ESBUILD_DIR', 'CODEX_MCP_NODE_PATH',
])
const SENSITIVE_ENVIRONMENT = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE|PRIVATE|PROXY)/i

export function testEnvironment(environment = process.env) {
  const result = {}
  for (const key of TEST_ENVIRONMENT_KEYS) {
    if (SENSITIVE_ENVIRONMENT.test(key) || environment[key] === undefined) continue
    result[key] = environment[key]
  }
  result.OUR_FREE_MODEL_FREE_TRANSPORT = 'node'
  return result
}
