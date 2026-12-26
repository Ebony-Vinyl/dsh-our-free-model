import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ofm-agent-run-'))
const home = path.join(root, 'home')
const cache = path.join(root, 'cache')
const suites = ['detect.test.mjs', 'formats.test.mjs', 'config-writer.test.mjs', 'installer.test.mjs', 'spoken.test.mjs', 'module.test.mjs',
  '../../mcp/mouth/mouth.test.mjs', '../../mcp/eyes/eyes.test.mjs', '../../mcp/tests/mount.test.mjs', '../../vision/images.test.mjs', '../../vision/proxy.test.mjs']
const files = suites.map(file => fileURLToPath(new URL(file, import.meta.url)))
const environment = { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', HOME: home, USERPROFILE: home,
  APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  CODEX_HOME: path.join(home, '.codex'), SQLITE_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), GEMINI_CLI_HOME: home,
  TEMP: cache, TMP: cache, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(cache, 'xdg'),
  npm_config_cache: path.join(cache, 'npm'), UV_CACHE_DIR: path.join(cache, 'uv'), PIP_CACHE_DIR: path.join(cache, 'pip'),
  HF_HOME: path.join(cache, 'hf'), TORCH_HOME: path.join(cache, 'torch'), CARGO_HOME: path.join(cache, 'cargo'), CARGO_TARGET_DIR: path.join(cache, 'cargo-target') }
try {
  await fs.mkdir(home)
  await fs.mkdir(cache)
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=120000', ...files], { cwd: home, env: environment, stdio: 'inherit', windowsHide: true, shell: false })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => {
      process.exitCode = code ?? 1
      resolve()
    })
  })
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
