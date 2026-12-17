'use strict';
// A4: strict CSP — scripts come from external same-origin files only (no 'unsafe-inline', no inline
// event handlers), while inline style attributes remain allowed (style-src).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: crypto.randomBytes(24).toString('hex'), STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-csp-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const { createApp } = require('../src/server');
const PUBLIC = path.join(__dirname, '..', 'public');
let ctx, srv, base;

const directive = (csp, name) => {
  const part = String(csp || '').split(';').map(x => x.trim()).find(x => x === name || x.startsWith(name + ' '));
  return part ? part.split(/\s+/).slice(1) : null;
};

before(async () => {
  ctx = await createApp(ENV);
  // Attach Socket.IO like main() does, so /socket.io/socket.io.js is served in this test too.
  srv = http.createServer(ctx.app);
  ctx.realtime.attach(srv);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => { if (srv) srv.close(); if (ctx) { try { ctx.realtime.close(); } catch (e) {} await ctx.pool.end(); } });

test('CSP on / and /admin/ forbids inline scripts and inline event handlers', async () => {
  for (const p of ['/', '/admin/']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    const csp = r.headers.get('content-security-policy');
    assert.ok(csp, 'CSP header present on ' + p);
    const script = directive(csp, 'script-src');
    assert.deepEqual(script, ["'self'"], `script-src must be 'self' only on ${p}: ${csp}`);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'no unsafe-inline in script-src');
    assert.ok(!/unsafe-eval/.test(csp), 'no unsafe-eval');
    const attr = directive(csp, 'script-src-attr');
    assert.deepEqual(attr, ["'none'"], 'inline event handlers disabled');
    assert.deepEqual(directive(csp, 'object-src'), ["'none'"]);
    assert.deepEqual(directive(csp, 'frame-ancestors'), ["'none'"]);
    assert.deepEqual(directive(csp, 'base-uri'), ["'self'"]);
    const style = directive(csp, 'style-src');
    assert.ok(style.includes("'self'") && style.includes('https://fonts.googleapis.com'));
  }
});

test('Permissions-Policy restricts powerful features to same-origin camera/microphone only', async () => {
  for (const p of ['/', '/admin/', '/api/public-settings']) {
    const r = await fetch(base + p);
    const pp = r.headers.get('permissions-policy') || '';
    assert.match(pp, /camera=\(self\)/, p + ': camera policy missing');
    assert.match(pp, /microphone=\(self\)/, p + ': microphone policy missing');
    assert.match(pp, /geolocation=\(\)/, p + ': geolocation must be disabled');
    assert.match(pp, /payment=\(\)/, p + ': payment must be disabled');
  }
});

test('HTML pages contain no inline <script> blocks, no on* handlers and no javascript: URLs', () => {
  const files = ['index.html', 'admin/index.html'];
  for (const f of files) {
    const html = fs.readFileSync(path.join(PUBLIC, f), 'utf8');
    const scripts = html.match(/<script\b[^>]*>/gi) || [];
    assert.ok(scripts.length > 0, f + ' should load external scripts');
    for (const tag of scripts) assert.match(tag, /\bsrc=/, `${f}: inline <script> found: ${tag}`);
    const handlers = html.match(/\son[a-z]+\s*=\s*["']/gi) || [];
    assert.deepEqual(handlers, [], `${f}: inline event handler attributes found`);
    assert.ok(!/javascript:/i.test(html), f + ': javascript: URL found');
    assert.ok(!/\sstyle\s*=\s*["'][^"']*expression\(/i.test(html));
  }
  // The Google Fonts stylesheet is activated from app.js (data-async-css) instead of an inline onload.
  const index = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  assert.match(index, /data-async-css/);
  assert.ok(!/onload=/i.test(index));
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  assert.match(app, /data-async-css/);
});

test('all scripts referenced by the shell are served same-origin as external files', async () => {
  const html = (await (await fetch(base + '/')).text());
  const srcs = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map(m => m[1].split('?')[0]);
  assert.ok(srcs.includes('/app.js') && srcs.includes('/chat-v2.js') && srcs.includes('/socket.io/socket.io.js'));
  for (const s of srcs) {
    const r = await fetch(base + s);
    assert.equal(r.status, 200, 'script must load: ' + s);
    assert.match(r.headers.get('content-type') || '', /javascript/i, s);
  }
});
