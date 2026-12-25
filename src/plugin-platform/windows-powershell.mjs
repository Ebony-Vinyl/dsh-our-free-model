// A Node host launched by PowerShell 7 can inherit Core-only modules. Let
// Windows PowerShell 5.1 rebuild its own module path at startup (#1247).
// Filter only the selected environment. Never merge process.env into a sandbox.
export function cleanPowerShellEnv(base = process.env) {
  return Object.fromEntries(Object.entries(base).filter(([key, value]) =>
    key.toLowerCase() !== 'psmodulepath' && value !== undefined))
}
