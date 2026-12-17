// OFM-owned inert lifecycle fixture. Never imports or executes a downloaded asset.
import http from 'node:http'
const nonce = process.argv[2]
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${nonce}` || req.url !== '/ready') { res.writeHead(403); res.end(); return }
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ nonce, pid: process.pid }))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
process.send({ port: server.address().port, pid: process.pid })
process.on('message', message => { if (message === 'stop') server.close(() => process.exit(0)) })
