'use strict';
// Login regression tests: username matching must be case-insensitive and tolerant of mobile keyboard
// variants, while passwords stay byte-exact and existing accounts are never modified or deleted.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const BASE_ENV = {
  DATABASE_URL: DB_URL,
  JWT_SECRET: crypto.randomBytes(24).toString('hex'),
  STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0',
  NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-login-uploads-')),
  RATE_LIMIT_LOGIN: '1000',
  RATE_LIMIT_REGISTER: '1000',
  RATE_LIMIT_API: '100000',
  RATE_LIMIT_WRITE: '100000',
};

const { createApp } = require('../src/server');
const PW = 'Str0ng-Passw0rd-2026';
let ctx, srv, base;

const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
async function R(method, p, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, data };
}
const login = (username, password) => R('POST', '/api/auth/login', { json: { username, password } });
const register = (username, password = PW) => R('POST', '/api/auth/register', { json: { username, password, display_name: username } });

before(async () => {
  ctx = await createApp(BASE_ENV);
  srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query('TRUNCATE users RESTART IDENTITY CASCADE');
});
after(async () => {
  if (srv) await new Promise(r => srv.close(r));
  if (ctx) await ctx.pool.end();
});

test('login matches usernames case-insensitively and tolerates keyboard variants without touching passwords', async () => {
  const reg = await register('Mohamad.1');
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const userId = reg.data.user.id;

  const before = await ctx.pool.query('SELECT password_hash FROM users WHERE id=$1', [userId]);
  const hashBefore = before.rows[0].password_hash;
  assert.match(hashBefore, /^\$2[aby]\$/);

  // All realistic ways the same account may be typed must open the same account.
  const variants = [
    'Mohamad.1', 'mohamad.1', 'MOHAMAD.1', 'mOhAmAd.1',
    ' Mohamad.1', 'Mohamad.1 ', '  Mohamad.1  ',
    'Mohamad.1\u200f', 'Mohamad.1\u200b', 'Mohamad.1\ufeff',
    'Mohamad.١', 'Mohamad.۱',
  ];
  for (const u of variants) {
    const r = await login(u, PW);
    assert.equal(r.status, 200, `variant ${JSON.stringify(u)} -> ${r.status} ${JSON.stringify(r.data)}`);
    assert.equal(r.data.user.id, userId);
    assert.ok(r.data.token);
    const me = await R('GET', '/api/me', { token: r.data.token });
    assert.equal(me.status, 200);
    assert.equal(me.data.id, userId);
  }

  // Wrong password still fails, including for a valid case variant.
  for (const u of ['Mohamad.1', 'mohamad.1']) {
    const bad = await login(u, 'Wrong-Pass-2026');
    assert.equal(bad.status, 401);
    assert.equal(bad.data.error, 'invalid login');
  }
  // Unknown account fails with the same generic error.
  const unknown = await login('nobody.here', PW);
  assert.equal(unknown.status, 401);
  assert.equal(unknown.data.error, 'invalid login');

  // Password hash and username are untouched by any login attempt.
  const after = await ctx.pool.query('SELECT username, password_hash FROM users WHERE id=$1', [userId]);
  assert.equal(after.rows[0].username, 'Mohamad.1');
  assert.equal(after.rows[0].password_hash, hashBefore);

  // Sign in again (as after logout): a fresh token works for the same account.
  const again = await login('mohamad.1', PW);
  assert.equal(again.status, 200);
  assert.equal(again.data.user.id, userId);
  assert.equal((await R('GET', '/api/me', { token: again.data.token })).status, 200);
});

test('registration rejects case-insensitive or digit-normalized duplicates of existing usernames', async () => {
  const countBefore = (await ctx.pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
  for (const dup of ['mohamad.1', 'MOHAMAD.1', 'Mohamad.١', 'Ｍｏｈａｍａｄ.1']) {
    const r = await register(dup);
    assert.equal(r.status, 409, `duplicate ${JSON.stringify(dup)} -> ${r.status} ${JSON.stringify(r.data)}`);
    assert.equal(r.data.error, 'username taken');
  }
  const ok = await register('Mohamad.2');
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const countAfter = (await ctx.pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
  assert.equal(countAfter, countBefore + 1);
  // New account also signs in case-insensitively.
  const li = await login('mohamad.2', PW);
  assert.equal(li.status, 200);
  assert.equal(li.data.user.username, 'Mohamad.2');
});

test('legacy accounts (including case duplicates and stored Arabic-Indic digits) keep working', async () => {
  // Simulate data created before this fix: two usernames differing only by case, plus a legacy digit name.
  const hashA = await bcrypt.hash('Legacy-Pass-A-2026', 10);
  const hashB = await bcrypt.hash('Legacy-Pass-B-2026', 10);
  const hashC = await bcrypt.hash('Legacy-Pass-C-2026', 10);
  const a = await ctx.pool.query("INSERT INTO users(username,display_name,password_hash) VALUES('Legacy.Two','Legacy.Two',$1) RETURNING id", [hashA]);
  const b = await ctx.pool.query("INSERT INTO users(username,display_name,password_hash) VALUES('legacy.two','legacy.two',$1) RETURNING id", [hashB]);
  const c = await ctx.pool.query("INSERT INTO users(username,display_name,password_hash) VALUES('Legacy.٣','Legacy.٣',$1) RETURNING id", [hashC]);
  const snapshot = async () => (await ctx.pool.query("SELECT id, username, password_hash FROM users WHERE id = ANY($1::int[]) ORDER BY id", [[a.rows[0].id, b.rows[0].id, c.rows[0].id]])).rows;
  const before = await snapshot();

  const ra = await login('Legacy.Two', 'Legacy-Pass-A-2026');
  assert.equal(ra.status, 200);
  assert.equal(ra.data.user.id, a.rows[0].id);
  const rb = await login('legacy.two', 'Legacy-Pass-B-2026');
  assert.equal(rb.status, 200);
  assert.equal(rb.data.user.id, b.rows[0].id);
  // Exact username match wins; the other account's password must not sign into it.
  const cross = await login('Legacy.Two', 'Legacy-Pass-B-2026');
  assert.equal(cross.status, 401);
  const rc = await login('Legacy.3', 'Legacy-Pass-C-2026');
  assert.equal(rc.status, 200);
  assert.equal(rc.data.user.id, c.rows[0].id);
  const rcExact = await login('legacy.٣', 'Legacy-Pass-C-2026');
  assert.equal(rcExact.status, 200);
  assert.equal(rcExact.data.user.id, c.rows[0].id);

  assert.deepEqual(await snapshot(), before, 'legacy rows must not be modified');
});
