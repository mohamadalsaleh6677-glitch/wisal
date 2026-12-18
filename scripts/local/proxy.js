'use strict';
// Minimal local round-robin reverse proxy (HTTP + WebSocket upgrade) for the wave1 local cluster.
// Usage: node scripts/local/proxy.js --port 3100 --backends http://127.0.0.1:3101,http://127.0.0.1:3102
// HTTP requests are spread one by one. A WebSocket upgrade is pinned to the chosen backend for the
// life of the connection; Socket.IO clients must therefore use transports:['websocket'] (or the
// deployment needs sticky sessions for HTTP long-polling).
const http = require('node:http');
const net = require('node:net');

const args = process.argv.slice(2);
const getArg = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const PORT = Number(getArg('port', process.env.PROXY_PORT || 3100));
const BACKENDS = String(getArg('backends', process.env.PROXY_BACKENDS || 'http://127.0.0.1:3101,http://127.0.0.1:3102'))
  .split(',').map(s => s.trim()).filter(Boolean).map(u => new URL(u));
if (!BACKENDS.length) { console.error('no backends'); process.exit(1); }
let rr = 0;
const counters = BACKENDS.map(() => ({ http: 0, upgrade: 0, errors: 0 }));
function pick() { const i = rr % BACKENDS.length; rr++; return i; }

const server = http.createServer((req, res) => {
  if (req.url === '/__proxy/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, backends: counters }));
  }
  const i = pick();
  counters[i].http++;
  const target = BACKENDS[i];
  const headers = { ...req.headers, host: target.host };
  const preq = http.request({ hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers, agent: false }, pres => {
    res.writeHead(pres.statusCode || 502, pres.headers);
    pres.pipe(res);
  });
  preq.on('error', e => {
    counters[i].errors++;
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad_gateway', backend: i }));
  });
  req.pipe(preq);
});

server.on('upgrade', (req, socket, head) => {
  const i = pick();
  counters[i].upgrade++;
  const target = BACKENDS[i];
  const upstream = net.connect(Number(target.port), target.hostname, () => {
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let k = 0; k < req.rawHeaders.length; k += 2) {
      const name = req.rawHeaders[k];
      const val = name.toLowerCase() === 'host' ? target.host : req.rawHeaders[k + 1];
      raw += `${name}: ${val}\r\n`;
    }
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => { counters[i].errors++; try { socket.destroy(); } catch (e) {} });
  socket.on('error', () => { try { upstream.destroy(); } catch (e) {} });
});

server.listen(PORT, '127.0.0.1', () => console.log(JSON.stringify({ event: 'proxy_listening', port: PORT, backends: BACKENDS.map(b => b.origin) })));
