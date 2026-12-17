// Local stand-in only. Its relay and grandchild survive the parent unless the
// supervisor cleans them, just like a configured long-lived MCP command.
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { spawn } = require('node:child_process')

const [mode, command, flag, address, browserFlag] = process.argv.slice(2)
function detach(...args) {
  const child = spawn(process.execPath, [__filename, ...args], { cwd: process.env.HOME, detached: true, stdio: 'ignore' })
  child.unref()
  return child.pid
}

if (mode === 'grandchild') {
  setInterval(() => {}, 1000)
} else if (mode === 'relay') {
  const grandchild = detach('grandchild')
  fs.writeFileSync(command, JSON.stringify({ relay: process.pid, grandchild }))
  // Exercise the supervisor's escalation as well as reparenting.
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
} else {
  if (command !== 'web' || flag !== '--addr' || browserFlag !== '--no-open') process.exit(27)
  const gateway = new URL('http://' + process.env.MAGPIE_ADDR)
  const web = new URL('http://' + address)
  const dir = path.join(process.env.XDG_CONFIG_HOME, 'magpie')
  const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json')))
  const cwd = process.cwd()
  fs.writeFileSync('fixture-root.json', JSON.stringify({ pid: process.pid, cwd, home: process.env.HOME, dir }))
  if (mode === 'tree') detach('relay', path.join(cwd, 'fixture-relay.json'))
  http.createServer((_req, res) => res.end('{}')).listen(Number(gateway.port), mode === 'wildcard' ? '0.0.0.0' : gateway.hostname)
  http.createServer((req, res) => {
    if (req.headers.cookie !== 'magpie_web_' + web.port + '=' + process.env.MAGPIE_WEB_KEY) {
      res.writeHead(401).end()
      return
    }
    res.end(JSON.stringify({ ...settings, dir, version: '9.8.7' }))
  }).listen(Number(web.port), web.hostname)
  setInterval(() => { if (fs.existsSync('fixture-exit')) process.exit(33) }, 40).unref()
}
