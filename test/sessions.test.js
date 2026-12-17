'use strict';
// A3: server-side sessions — logout revokes the session, refresh extends it, password change revokes all,
// and live Socket.IO connections are dropped. JWTs are shorter-lived (7d default) and bound to a session id.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const SECRET = crypto.randomBytes(24).toString('hex');
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-sess-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const { createApp } = require('../src/server');
let ctx, srv, base;

const listen = s => new Promise(resolve => { s.listen(0, '127.0.0.1', () => resolve(s)); });
async function R(method, p, { token, json, form } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, headers: r.headers, data };
}
async function reg(username) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: PW, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
async function login(username) {
  const r = await R('POST', '/api/auth/login', { json: { username, password: PW } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}
const payloadOf = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

before(async () => {
  ctx = await createApp(ENV);
  srv = http.createServer(ctx.app);
  ctx.realtime.attach(srv);
  await listen(srv);
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions RESTART IDENTITY CASCADE`);
});
after(async () => { if (srv) srv.close(); if (ctx) { try { ctx.realtime.close(); } catch (e) {} await ctx.pool.end(); } });

test('login/register issue a session-bound token with a 7-day lifetime', async () => {
  const u = await reg('ss_alice');
  const p = payloadOf(u.token);
  assert.ok(p.sid && p.sid.length >= 32, 'token carries a session id');
  assert.ok(Math.abs((p.exp - p.iat) - 7 * 24 * 3600) <= 5, 'default JWT lifetime is 7 days, got ' + (p.exp - p.iat));
  const row = (await ctx.pool.query('SELECT user_id, revoked_at, expires_at FROM user_sessions WHERE id=$1', [sha(p.sid)])).rows[0];
  assert.ok(row, 'session row stored (hashed id)');
  assert.equal(row.user_id, u.id);
  assert.equal(row.revoked_at, null);
});

test('logout revokes only the current session; all=true revokes every session', async () => {
  const u = await reg('ss_bob');
  const tok2 = await login('ss_bob');
  assert.equal((await R('GET', '/api/me', { token: u.token })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: tok2 })).status, 200);

  const out = await R('POST', '/api/auth/logout', { token: u.token, json: {} });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.equal(out.data.revoked, 1);
  assert.equal(out.data.all, false);
  const me1 = await R('GET', '/api/me', { token: u.token });
  assert.equal(me1.status, 401);
  assert.equal(me1.data.error, 'session_revoked');
  assert.equal((await R('GET', '/api/me', { token: tok2 })).status, 200, 'other device stays signed in');
  const again = await R('POST', '/api/auth/logout', { token: u.token, json: {} });
  assert.equal(again.status, 401, 'a revoked token cannot call logout again');

  const tok3 = await login('ss_bob');
  const all = await R('POST', '/api/auth/logout', { token: tok3, json: { all: true } });
  assert.equal(all.status, 200);
  assert.equal(all.data.all, true);
  assert.ok(all.data.revoked >= 1);
  assert.equal((await R('GET', '/api/me', { token: tok3 })).status, 401);
  const remaining = (await ctx.pool.query('SELECT count(*)::int n FROM user_sessions WHERE user_id=$1 AND revoked_at IS NULL', [u.id])).rows[0].n;
  assert.equal(remaining, 0);
  assert.equal((await R('POST', '/api/auth/logout', { json: {} })).status, 401, 'logout requires a valid session');
});

test('refresh extends the session and returns a working token for the same session', async () => {
  const u = await reg('ss_carol');
  const p1 = payloadOf(u.token);
  const before = (await ctx.pool.query('SELECT expires_at FROM user_sessions WHERE id=$1', [sha(p1.sid)])).rows[0].expires_at;
  const r = await R('POST', '/api/auth/refresh', { token: u.token, json: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.token && r.data.expires_at);
  const p2 = payloadOf(r.data.token);
  assert.equal(p2.sid, p1.sid, 'same session id');
  const after = (await ctx.pool.query('SELECT expires_at FROM user_sessions WHERE id=$1', [sha(p1.sid)])).rows[0].expires_at;
  assert.ok(new Date(after) > new Date(before), 'session expiry extended');
  assert.equal((await R('GET', '/api/me', { token: r.data.token })).status, 200);
  await R('POST', '/api/auth/logout', { token: r.data.token, json: {} });
  assert.equal((await R('GET', '/api/me', { token: r.data.token })).status, 401);
  assert.equal((await R('POST', '/api/auth/refresh', { token: r.data.token, json: {} })).status, 401);
});

test('password change revokes every other session and returns a fresh working token', async () => {
  const u = await reg('ss_dave');
  const other = await login('ss_dave');
  const NEW = 'N3w-Str0ng-Pass-2026';
  const ch = await R('PATCH', '/api/me/password', { token: u.token, json: { current_password: PW, new_password: NEW } });
  assert.equal(ch.status, 200, JSON.stringify(ch.data));
  assert.equal((await R('GET', '/api/me', { token: u.token })).status, 401, 'old token invalid');
  assert.equal((await R('GET', '/api/me', { token: other })).status, 401, 'other session revoked');
  assert.equal((await R('GET', '/api/me', { token: ch.data.token })).status, 200, 'fresh token works');
  // restore password so other tests are unaffected (not needed — unique user)
});

test('tokens without a session id are rejected and treated as anonymous on read routes', async () => {
  const u = await reg('ss_erin');
  const forged = jwt.sign({ id: u.id, username: u.username, tv: 0 }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  assert.equal((await R('GET', '/api/me', { token: forged })).status, 401);
  // optional-auth route: revoked token sees no private content
  await R('PATCH', '/api/me/settings', { token: u.token, json: { is_private: true } });
  const fd = new FormData(); fd.append('kind', 'photo'); fd.append('caption', 'secret'); fd.append('media', new Blob([PNG], { type: 'image/png' }), 'p.png');
  const up = await R('POST', '/api/posts', { token: u.token, form: fd });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  await R('POST', '/api/auth/logout', { token: u.token, json: {} });
  const feedOld = await R('GET', '/api/posts?limit=100', { token: u.token });
  assert.ok(!feedOld.data.some(p => p.id === up.data.id), 'revoked token must be treated as anonymous');
  const feedForged = await R('GET', '/api/posts?limit=100', { token: forged });
  assert.ok(!feedForged.data.some(p => p.id === up.data.id));
  // signed URL still works as a capability until it expires (images already rendered keep loading)
  assert.equal((await R('GET', up.data.media_url)).status, 200);
});

test('logout disconnects live sockets and blocks reconnecting with the same token', async () => {
  const u = await reg('ss_sock');
  const connect = token => new Promise((resolve, reject) => {
    const s = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    const t = setTimeout(() => { s.close(); reject(new Error('connect timeout')); }, 4000);
    s.on('connect', () => { clearTimeout(t); resolve(s); });
    s.on('connect_error', e => { clearTimeout(t); s.close(); reject(e); });
  });
  const s = await connect(u.token);
  const disconnected = new Promise(resolve => { const t = setTimeout(() => resolve(false), 3000); s.on('disconnect', () => { clearTimeout(t); resolve(true); }); });
  const out = await R('POST', '/api/auth/logout', { token: u.token, json: {} });
  assert.equal(out.status, 200);
  assert.equal(await disconnected, true, 'active socket was kicked on logout');
  await assert.rejects(connect(u.token), /session_revoked/);
});

test('revoked session can no longer fetch private chat media by Authorization header', async () => {
  const a = await reg('ss_ma'), b = await reg('ss_mb');
  const fd = new FormData(); fd.append('to_id', String(b.id)); fd.append('body', '');
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'x.png');
  const r = await R('POST', '/api/messages', { token: a.token, form: fd });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal((await R('GET', r.data.media_path, { token: a.token })).status, 200);
  assert.equal((await R('POST', '/api/auth/logout', { token: a.token, json: {} })).status, 200);
  assert.equal((await R('GET', r.data.media_path, { token: a.token })).status, 404, 'logged-out token cannot read private media');
  assert.equal((await R('GET', r.data.media_path, { token: b.token })).status, 200, 'recipient still allowed');
  assert.equal((await R('GET', r.data.media_url)).status, 200, 'signed URL still works');
});
