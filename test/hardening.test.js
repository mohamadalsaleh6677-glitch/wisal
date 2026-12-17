'use strict';
// A9: public-route rate limits (429 + Retry-After + RateLimit headers), structured & redacted error
// logging, and connection-pool configuration/clamping.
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
const PW = 'Str0ng-Passw0rd-2026';
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-a9-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const { createApp } = require('../src/server');
const { redact, safeError, logEvent } = require('../src/logging');

let ctx, srv, base;
async function makeApp(extra = {}) {
  const c = await createApp({ ...ENV, UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-a9-')), ...extra });
  const s = http.createServer(c.app);
  await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  return { ctx: c, srv: s, base: `http://127.0.0.1:${s.address().port}` };
}
async function call(b, method, p, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const r = await fetch(b + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, headers: r.headers, data };
}

before(async () => {
  ({ ctx, srv, base } = await makeApp());
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions RESTART IDENTITY CASCADE`);
});
after(async () => { if (srv) srv.close(); if (ctx) await ctx.pool.end(); });

test('public read routes are rate limited per IP with 429 + Retry-After + standard RateLimit headers', async () => {
  const app = await makeApp({ RATE_LIMIT_PUBLIC: '3', RATE_LIMIT_PUBLIC_WINDOW_MS: '60000', RATE_LIMIT_API: '100000' });
  try {
    const first = await call(app.base, 'GET', '/api/posts');
    assert.equal(first.status, 200);
    assert.match(first.headers.get('ratelimit') || '', /^limit=3, remaining=2, reset=\d+$/, 'draft-7 RateLimit header present');
    assert.equal(first.headers.get('ratelimit-policy'), '3;w=60');
    for (let i = 0; i < 2; i++) assert.equal((await call(app.base, 'GET', '/api/posts')).status, 200);
    const blocked = await call(app.base, 'GET', '/api/posts');
    assert.equal(blocked.status, 429);
    assert.deepEqual(blocked.data, { error: 'too_many_requests' });
    const retry = Number(blocked.headers.get('retry-after'));
    assert.ok(retry > 0 && retry <= 60, 'Retry-After is set in seconds: ' + blocked.headers.get('retry-after'));
    assert.equal(blocked.headers.get('cache-control'), 'no-store', '429 on /api is not cacheable');
    // Other public read routes share the same per-IP bucket.
    for (const p of ['/api/stories', '/api/search?q=a', '/api/features', '/api/public-settings', '/api/community-standards', '/api/users/nobody']) {
      const r = await call(app.base, 'GET', p);
      assert.equal(r.status, 429, p + ' must be limited by the public limiter');
    }
    // /health and authenticated routes are not behind the public limiter (login still answers).
    assert.equal((await call(app.base, 'GET', '/health')).status, 200);
    const login = await call(app.base, 'POST', '/api/auth/login', { json: { username: 'nobody_here', password: 'x' } });
    assert.equal(login.status, 401, 'public limiter must not block login');
  } finally { app.srv.close(); await app.ctx.pool.end(); }
});

test('default public limit allows normal browsing (240/min) and is separate from the 600/5min API limit', async () => {
  const reg = await call(base, 'POST', '/api/auth/register', { json: { username: 'a9_user', password: PW, display_name: 'A9' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  for (let i = 0; i < 12; i++) {
    const r = await call(base, 'GET', '/api/posts', { token: reg.data.token });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('ratelimit') || '', /^limit=240, remaining=\d+, reset=\d+$/);
  }
});

test('logging: secrets are redacted, log lines are single-line JSON and never include request bodies or query strings', async () => {
  // Unit: redaction patterns.
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.c2lnbmF0dXJlX2hlcmU';
  const cases = [
    ['Authorization: Bearer abcdef123456', 'abcdef123456'],
    ['password=hunter2&x=1', 'hunter2'],
    ['current_password: "OldPass-2026"', 'OldPass-2026'],
    ['{"password":"TopSecret-99"}', 'TopSecret-99'],
    ['postgres://socia:dbpass@db.internal:5432/socia', 'dbpass'],
    ['redis://default:rpass@redis.internal:6379', 'rpass'],
    ['/media/abc.png?e=1700000000&s=deadbeefcafe', 'deadbeefcafe'],
    ['token ' + jwt, jwt],
    ['S3_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG', 'wJalrXUtnFEMI'],
  ];
  for (const [input, secretValue] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(secretValue), `secret leaked for "${input}" -> "${out}"`);
    assert.match(out, /\[redacted/, 'redaction marker present for ' + input);
  }
  // safeError keeps the shape but cleans message and stack.
  const e = Object.assign(new Error('connect failed for postgres://u:p4ss@h/db with Bearer zzzzzz999'), { code: 'ECONNREFUSED' });
  const se = safeError(e);
  assert.equal(se.code, 'ECONNREFUSED');
  assert.ok(!JSON.stringify(se).includes('p4ss') && !JSON.stringify(se).includes('zzzzzz999'));
  // logEvent emits one parseable JSON line and survives unserializable field values (BigInt).
  const lines = [];
  const sink = { error: s => lines.push(s), warn: s => lines.push(s), log: s => lines.push(s) };
  logEvent('error', 'unit_event', { a: 1, pw: 'password=abc12345', big: 10n }, sink);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('\n'));
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.level, 'error');
  assert.equal(parsed.event, 'unit_event');
  assert.ok(!lines[0].includes('abc12345'));
});

test('a failing request logs one JSON error line with no password, token or query signature', async () => {
  const reg = await call(base, 'POST', '/api/auth/register', { json: { username: 'a9_err', password: PW, display_name: 'A9' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const captured = [];
  const origErr = console.error;
  console.error = (...args) => { captured.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  let resp;
  try {
    // Break the sessions table so login passes the password check and then fails inside the DB insert -> 500.
    await ctx.pool.query('ALTER TABLE user_sessions RENAME TO user_sessions_a9_bak');
    try {
      resp = await call(base, 'POST', '/api/auth/login?token=leak_me_query&s=signed_leak', { json: { username: 'a9_err', password: PW } });
    } finally {
      await ctx.pool.query('ALTER TABLE user_sessions_a9_bak RENAME TO user_sessions');
    }
  } finally { console.error = origErr; }
  assert.equal(resp.status, 500);
  assert.deepEqual(resp.data, { error: 'internal_error' }, 'client gets a generic error, no internals');
  const line = captured.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).find(o => o && o.event === 'request_failed');
  assert.ok(line, 'structured request_failed log line emitted: ' + JSON.stringify(captured).slice(0, 300));
  assert.equal(line.method, 'POST');
  assert.equal(line.path, '/api/auth/login');
  assert.ok(line.err && line.err.name, 'error info included');
  const blob = JSON.stringify(line) + captured.join('\n');
  for (const secret of [PW, 'leak_me_query', 'signed_leak', 'user_sessions_a9_bak', SECRET]) {
    assert.ok(!blob.includes(secret), 'log output must not contain ' + secret);
  }
  // Session table restored and usable.
  const again = await call(base, 'POST', '/api/auth/login', { json: { username: 'a9_err', password: PW } });
  assert.equal(again.status, 200, JSON.stringify(again.data));
});

test('DB_POOL_MAX / DB_POOL_MIN / timeouts are read from env and clamped to safe values', async () => {
  const a = await makeApp({ DB_POOL_MAX: '7', DB_POOL_MIN: '2', DB_IDLE_TIMEOUT_MS: '5000', DB_CONNECT_TIMEOUT_MS: '3000' });
  try {
    assert.equal(a.ctx.pool.options.max, 7);
    assert.equal(a.ctx.pool.options.min, 2);
    assert.equal(a.ctx.pool.options.idleTimeoutMillis, 5000);
    assert.equal(a.ctx.pool.options.connectionTimeoutMillis, 3000);
    const rows = await a.ctx.pool.query('SELECT 1 AS ok');
    assert.equal(rows.rows[0].ok, 1);
  } finally { a.srv.close(); await a.ctx.pool.end(); }
  const b = await makeApp({ DB_POOL_MAX: '0', DB_POOL_MIN: '-5', DB_IDLE_TIMEOUT_MS: 'abc', DB_CONNECT_TIMEOUT_MS: '1' });
  try {
    assert.equal(b.ctx.pool.options.max, 1, '0 is clamped up to 1');
    assert.equal(b.ctx.pool.options.min, 0);
    assert.equal(b.ctx.pool.options.idleTimeoutMillis, 30000, 'non-numeric falls back to default');
    assert.equal(b.ctx.pool.options.connectionTimeoutMillis, 500, 'too-small connect timeout clamped up');
  } finally { b.srv.close(); await b.ctx.pool.end(); }
});
