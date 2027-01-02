import http from 'node:http';
import { loadConfig, SERVICE_NAME, SERVICE_VERSION } from './config.js';
import { Store } from './store.js';
import { createHandler } from './http.js';

const config = loadConfig();
const store = new Store(config);
await store.init();

const handler = createHandler(store);
let syncing = false;
const syncTimer = setInterval(async () => {
  if (syncing) return;
  syncing = true;
  try { await store.syncFromSub2Api(); } catch (error) {
    console.error(JSON.stringify({ level: 'ERROR', component: 'sync', msg: error?.message || String(error) }));
  } finally { syncing = false; }
}, config.syncIntervalMs);
syncTimer.unref?.();
const server = http.createServer((req, res) => {
  handler(req, res).catch((error) => {
    console.error(JSON.stringify({ level: 'ERROR', msg: error?.message || String(error) }));
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'internal error' } }));
    } else {
      res.end();
    }
  });
});

server.headersTimeout = 20000;
server.requestTimeout = 30000;

server.listen(config.port, config.host, () => {
  console.log(JSON.stringify({
    level: 'INFO', service: SERVICE_NAME, version: SERVICE_VERSION,
    schema: store.schema, address: `${config.host}:${config.port}`,
  }));
});

async function shutdown() {
  clearInterval(syncTimer);
  server.close();
  await store.close();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
