import readline from 'node:readline'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const nonce = process.env.OFM_HELPER_NONCE, sessionId = process.env.OFM_HELPER_SESSION
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const replies = new Map()
let listener
if (process.argv.includes('--port')) {
  listener = net.createServer(socket => {
    let input = ''
    socket.on('data', bytes => { input += bytes.toString(); if (input.includes('\n')) {
      try { const message = JSON.parse(input.trim()); socket.end(JSON.stringify({ nonce: message.nonce, sessionId: message.sessionId }) + '\n') } catch { socket.destroy() }
    } })
  })
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
}
let claimedPid = process.pid
if (process.argv.includes('--foreign-root')) { claimedPid = Number(process.argv.at(-1)); writeFileSync('.process-owner', String(claimedPid)) }
if (process.argv.includes('--no-ready')) setInterval(() => {}, 1000)
else send({ type: 'ready', protocol: 'ofm-helper-rpc/1', nonce: process.argv.includes('--wrong-nonce') ? 'fixture-wrong' : nonce, sessionId, pid: claimedPid, ...(listener ? { port: listener.address().port } : {}), ...(process.argv.includes('--foreign-port') ? { port: Number(process.argv.at(-1)) } : {}) })

const lines = readline.createInterface({ input: process.stdin })
lines.on('line', async line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.type === 'host-result') { const pending = replies.get(message.id); if (pending) { replies.delete(message.id); pending(message) }; return }
  if (message.type !== 'call') return
  const { id, method, input } = message
  try {
    if (method === 'hang') return
    if (method === 'crash') return process.exit(23)
    if (method === 'huge') return process.stdout.write('x'.repeat(2 * 1024 * 1024))
    if (method === 'invalid') return process.stdout.write('not-json\n')
    if (method === 'wrongId') return send({ type: 'result', id: randomUUID(), ok: true, result: null })
    if (method === 'fail') return send({ type: 'result', id, ok: false, error: { arbitraryPrivateText: input } })
    if (method === 'spawnTree') {
      const grandchildCode = 'setInterval(()=>{},1000)'
      const childCode = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(grandchildCode)}],{stdio:'ignore',detached:true});process.stdout.write(JSON.stringify({child:process.pid,grandchild:child.pid})+'\\n');setInterval(()=>{},1000);`
      const child = spawn(process.execPath, ['-e', childCode], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
      let text = ''
      const pids = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.stdout.on('data', bytes => { text += bytes; if (text.includes('\n')) resolve(JSON.parse(text.trim())) })
      })
      send({ type: 'result', id, ok: true, result: { root: process.pid, ...pids } })
      if (input?.exitParent) setTimeout(() => process.exit(0), 30)
      return
    }
    if (method === 'hostAuth') {
      const requestId = randomUUID()
      const answer = await new Promise(resolve => { replies.set(requestId, resolve); send({ type: 'host-call', id: requestId, operation: input.operation, expectedRevision: input.expectedRevision, input: input.input }) })
      return send({ type: 'result', id, ok: true, result: answer })
    }
    if (method === 'environment') return send({ type: 'result', id, ok: true, result: { pathEmpty: process.env.PATH === '', forbiddenEnvAbsent: !process.env.OFM_FIXTURE_USER_SECRET, cwd: process.cwd(), home: process.env.HOME, pid: process.pid } })
    if (input?.delayMs) await new Promise(resolve => setTimeout(resolve, input.delayMs))
    send({ type: 'result', id, ok: true, result: { sessionId, value: input } })
  } catch { send({ type: 'result', id, ok: false, error: { code: 'fixture-failed' } }) }
})
// The Windows job is responsible for tree ownership even if native code ignores EOF.
lines.on('close', () => { if (!process.argv.includes('--ignore-eof')) process.exit(0) })
