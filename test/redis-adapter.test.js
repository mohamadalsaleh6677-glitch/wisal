'use strict';
// A7: optional Redis adapter (off by default, no new dependency required) + MEDIA_PUBLIC_BASE_URL for public media only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const CDN = 'https://cdn.example.test';
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-a7-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PW = 'Str0ng-Passw0rd-2026';
const { createApp } = require('../src/server');
const { createRealtime, loadRedisDeps, setupRedisAdapter } = require('../src/realtime');

let ctx, srv, base;
async function R(method, p, { token, json, form } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}

before(async () => {
  ctx = await createApp({ ...ENV, MEDIA_PUBLIC_BASE_URL: CDN + '/' });
  srv = http.createServer(ctx.app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions RESTART IDENTITY CASCADE`);
});
after(async () => { if (srv) srv.close(); if (ctx) { try { ctx.realtime.close(); } catch (e) {} await ctx.pool.end(); } });

test('Redis adapter: off by default (no REDIS_URL -> no Redis code path, server attaches normally)', async () => {
  let redisPkgs = true;
  try { require.resolve('@socket.io/redis-adapter'); } catch (e) { redisPkgs = false; }
  const rt = createRealtime({ pool: ctx.pool, env: {}, jwtSecret: SECRET, log: { warn() {}, log() {}, error() {} } });
  const s = http.createServer();
  const io = rt.attach(s); // must not touch Redis or throw
  assert.ok(io, 'Socket.IO server created without REDIS_URL');
  try { rt.close(); } catch (e) {}
  s.close();
  if (!redisPkgs) {
    assert.throws(() => loadRedisDeps(), e => e.code === 'redis_adapter_missing' && /REDIS_URL/.test(e.message));
    const rt2 = createRealtime({ pool: ctx.pool, env: { REDIS_URL: 'redis://127.0.0.1:6399' }, jwtSecret: SECRET, log: { warn() {}, log() {}, error() {} } });
    const s2 = http.createServer();
    assert.throws(() => rt2.attach(s2), e => e.code === 'redis_adapter_missing', 'REDIS_URL without packages must fail fast');
    s2.close();
  }
});

test('Redis adapter: setup wires adapter, connects pub+sub, closes cleanly, and rejects on connect failure', async () => {
  const made = [];
  const mkClient = (name) => {
    const c = { name, connected: 0, quits: 0, handlers: {}, on(ev, fn) { this.handlers[ev] = fn; }, duplicate() { const d = mkClient(name + '-sub'); made.push(d); return d; } };
    c.connect = async () => { c.connected++; if (c.fail) throw new Error('ECONNREFUSED'); };
    c.quit = async () => { c.quits++; };
    return c;
  };
  const deps = {
    createClient: () => { const c = mkClient('pub'); made.push(c); return c; },
    createAdapter: (pub, sub) => ({ pub, sub }),
  };
  const logs = [];
  const log = { warn: (...a) => logs.push(['warn', ...a]), error: (...a) => logs.push(['error', ...a]), log: (...a) => logs.push(['log', ...a]) };
  const io = { installed: null, adapter(a) { this.installed = a; } };
  const handle = await setupRedisAdapter(io, { REDIS_URL: ' redis://redis.internal:6379 ' }, log, deps);
  const pub = io.installed && io.installed.pub, sub = io.installed && io.installed.sub;
  assert.ok(pub && sub, 'io.adapter() called with redis adapter');
  assert.equal(pub.connected, 1);
  assert.equal(sub.connected, 1);
  assert.equal(sub.name, 'pub-sub', 'subscriber is a duplicate of the publisher');
  assert.equal(typeof pub.handlers.error, 'function');
  // pub/sub errors are logged but do not crash.
  pub.handlers.error(new Error('boom'));
  assert.ok(logs.some(l => l[0] === 'warn' && /redis/.test(l[1])));
  await handle.close();
  assert.equal(pub.quits, 1);
  assert.equal(sub.quits, 1);

  // Connection failure: both clients quit, error propagates.
  const badDeps = {
    createClient: () => { const c = mkClient('pub'); c.fail = true; made.push(c); return c; },
    createAdapter: () => { throw new Error('must not be called'); },
  };
  const io2 = { adapter() { throw new Error('must not be called'); } };
  await assert.rejects(() => setupRedisAdapter(io2, { REDIS_URL: 'redis://x:1' }, log, badDeps), /ECONNREFUSED/);
  const failedPub = made[made.length - 1];
  assert.equal(failedPub.quits, 1, 'publisher closed after failed connect');
});

test('MEDIA_PUBLIC_BASE_URL rewrites public media to the CDN but private media stays signed on the API origin', async () => {
  const reg = await R('POST', '/api/auth/register', { json: { username: 'a7_user', password: PW, display_name: 'A7' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const token = reg.data.token;
  const fd = new FormData();
  fd.append('kind', 'photo'); fd.append('caption', 'cdn pic');
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'pic.png');
  const created = await R('POST', '/api/posts', { token, form: fd });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const pubPath = created.data.media_path;
  assert.match(pubPath, /^\/media\//);

  // Public post: CDN URL, no signature needed.
  assert.equal(created.data.media_url, CDN + pubPath);
  const feed = await R('GET', '/api/posts?limit=10');
  assert.equal(feed.status, 200);
  const row = feed.data.find(p => p.id === created.data.id);
  assert.equal(row.media_url, CDN + pubPath, 'feed returns the CDN URL for public media');
  const pubRes = await fetch(base + pubPath);
  assert.equal(pubRes.status, 200, 'public media still served from the API origin');

  // Private account: same kind of media is now private -> signed API-origin URL, never the CDN.
  const settings = await R('PATCH', '/api/me/settings', { token, json: { is_private: true } });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  const fd2 = new FormData();
  fd2.append('kind', 'photo'); fd2.append('caption', 'private pic');
  fd2.append('media', new Blob([PNG], { type: 'image/png' }), 'priv.png');
  const priv = await R('POST', '/api/posts', { token, form: fd2 });
  assert.equal(priv.status, 201, JSON.stringify(priv.data));
  assert.equal(priv.data.media_path, '/media/' + priv.data.media_path.split('/media/')[1]);
  assert.ok(priv.data.media_url.startsWith(priv.data.media_path + '?'), 'private media_url is the API path with signature: ' + priv.data.media_url);
  assert.ok(!priv.data.media_url.startsWith(CDN), 'private media must not use the public CDN base');
  assert.match(priv.data.media_url, /[?&]e=\d+&s=[0-9a-f]+/);
  const signed = await fetch(base + priv.data.media_url);
  assert.equal(signed.status, 200, 'signed URL works on the API origin');
  const unsigned = await fetch(base + priv.data.media_path);
  assert.equal(unsigned.status, 404, 'private media without signature is hidden');
  // Owner's authenticated feed still returns the signed API-origin URL for the private post.
  const ownerFeed = await R('GET', '/api/posts?limit=10', { token });
  const prow = ownerFeed.data.find(p => p.id === priv.data.id);
  assert.ok(prow && !prow.media_url.startsWith(CDN) && prow.media_url.includes('?e='));
});
