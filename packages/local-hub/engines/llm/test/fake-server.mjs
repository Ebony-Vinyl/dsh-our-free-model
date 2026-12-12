import { createServer } from 'node:http'
const at = flag => process.argv[process.argv.indexOf(flag) + 1]
const key = at('--api-key'), port = Number(at('--port'))
const server = createServer(async (req, res) => {
  if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end('{"status":"ok"}'); return }
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401); res.end('{}'); return }
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end('{"data":[{"id":"fake"}]}'); return }
  if (req.url === '/metrics') { res.end('# HELP ignored\nllamacpp:tokens_predicted_total 5\nllamacpp:requests_processing 0\n'); return }
  if (req.url === '/slots') { res.end('[{"id":0,"is_processing":false,"n_ctx":512,"prompt":"private"}]'); return }
  if (req.url === '/__crash') { res.end('{}'); setImmediate(() => process.exit(9)); return }
  if (req.url === '/v1/chat/completions' || req.url === '/v1/completions') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    if (body.stream === false) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Hello' } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const frames = [{ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { content: 'Hello' } }] }, { choices: [{ delta: { content: ' world' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }]
    let i = 0
    const timer = setInterval(() => {
      if (i < frames.length) res.write(`data: ${JSON.stringify(frames[i++])}\n\n`)
      else { clearInterval(timer); res.end('data: [DONE]\n\n') }
    }, 15)
    res.on('close', () => clearInterval(timer)); return
  }
  res.writeHead(404); res.end('{}')
})
server.listen(port, '127.0.0.1')
