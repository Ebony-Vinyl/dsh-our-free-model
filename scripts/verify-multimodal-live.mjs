// Keep this entry point for maintainers with an old verification command.
// Never inspect an API key, read user-supplied media, or run an online probe.
import { EAC_PAUSED } from '../src/eac-compat.js'

if (process.argv.length === 3 && process.argv[2] === '--dry-run') {
  await import('./eac-maintenance-test.mjs')
} else {
  console.error(EAC_PAUSED.code + ' ' + EAC_PAUSED.message)
  process.exitCode = 1
}
