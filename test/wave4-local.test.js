'use strict';
// Wave4 local hardening/observability changes on a disposable local database (no mocks, no external calls):
//  - /health reports db_pool and rss_mb (cheap local diagnostics);
//  - DB_STATEMENT_TIMEOUT_MS defaults to 15s when unset;
//  - group and 1:1 message reads accept an optional bounded `limit` (default = previous behaviour).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { createApp } = require('../src/server');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'Wave4-' + crypto.randomBytes(8).toString('hex');
const sfx = crypto.randomBytes(4).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-w4-'));
const ids = [];
let ctx, pool, base;

function env(extra = {}) {
  return {
    DATABASE_URL: DB_URL, JWT_SECRET: SECRET, NODE_ENV: 'test', STORAGE_DRIVER: 'db', TRUST_PROXY: '0',
    APP_ORIGINS: 'http://127.0.0.1', REDIS_URL: '',
    SHARED_STATE_DRIVER: 'memory', PRESENCE_TTL_MS: '3000', PRESENCE_HEARTBEAT_MS: '500',
    SELFHEAL_INTERVAL_MS: '600000', SELFHEAL_LEADER_TTL_MS: '600000', RETENTION_ENABLED: 'false',
    RATE_LIMIT_API: '100000', RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_LOGIN: '100000', RATE_LIMIT_REGISTER: '100000',
    DB_POOL_MAX: '6', DB_POOL_MIN: '1', DB_APP_NAME: 'socia-w4', INSTANCE_ID: 'wave4-test',
    UPLOAD_DIR: path.join(tmp, 'uploads'), BACKUP_DIR: path.join(tmp, 'backups'), ...extra,
  };
}
async function api(b, method, p, { token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(b + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
}
async function register(username) {
  const r = await api(base, 'POST', '/api/auth/register', { json: { username, password: PASSWORD, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

before(async () => {
  pool = new Pool({ connectionString: DB_URL, max: 2 });
  // No DB_STATEMENT_TIMEOUT_MS in env → the new safe default applies.
  ctx = await createApp(env());
  const server = http.createServer(ctx.app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  ctx.server = server; base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  try {
    try { ctx.server.close(); } catch (_) {}
    if (ids.length) {
      await pool.query('DELETE FROM notifications WHERE actor_id = ANY($1::int[]) OR user_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM messages WHERE from_id = ANY($1::int[]) OR to_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM chat_groups WHERE owner_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM user_sessions WHERE user_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
    }
    try { await ctx.pool.end(); } catch (_) {}
    await pool.end();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  } catch (_) { /* best-effort cleanup on the disposable test DB */ }
});

test('wave4: /health keeps its contract and adds local pool + memory diagnostics', async () => {
  const r = await api(base, 'GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.service, 'socia-backend');
  assert.equal(typeof r.data.version, 'string');
  assert.equal(typeof r.data.uptime_s, 'number');
  assert.equal(typeof r.data.rss_mb, 'number');
  assert.ok(r.data.rss_mb > 0);
  assert.equal(typeof r.data.db_pool.total, 'number');
  assert.equal(typeof r.data.db_pool.idle, 'number');
  assert.equal(typeof r.data.db_pool.waiting, 'number');
  assert.ok(r.data.db_pool.total >= r.data.db_pool.idle);
});

test('wave4: statement timeout defaults to 15s and can still be overridden to 0 (disabled)', async () => {
  const c = await ctx.pool.connect();
  try { assert.equal((await c.query('SHOW statement_timeout')).rows[0].statement_timeout, '15s'); } finally { c.release(); }
  const ctxOff = await createApp(env({ DB_STATEMENT_TIMEOUT_MS: '0', DB_POOL_MAX: '2', DB_POOL_MIN: '0', DB_APP_NAME: 'socia-w4-off', INSTANCE_ID: 'wave4-off', UPLOAD_DIR: path.join(tmp, 'u2'), BACKUP_DIR: path.join(tmp, 'b2') }));
  const c2 = await ctxOff.pool.connect();
  try { assert.equal((await c2.query('SHOW statement_timeout')).rows[0].statement_timeout, '0'); } finally { c2.release(); await ctxOff.pool.end(); }
});

test('wave4: group message page size is bounded by an optional limit; default and authz are unchanged', async () => {
  const A = await register('w4a_' + sfx);
  const B = await register('w4b_' + sfx);
  const C = await register('w4c_' + sfx); // never a member
  ids.push(A.user.id, B.user.id, C.user.id);
  const g = await api(base, 'POST', '/api/groups', { token: A.token, json: { name: 'w4 group ' + sfx, member_ids: [B.user.id] } });
  assert.equal(g.status, 201);
  const gid = g.data.id;
  for (let i = 1; i <= 3; i++) {
    const m = await api(base, 'POST', '/api/groups/' + gid + '/messages', { token: A.token, json: { body: 'w4 g' + i + ' ' + sfx } });
    assert.equal(m.status, 201);
  }
  const all = await api(base, 'GET', '/api/groups/' + gid + '/messages', { token: A.token });
  assert.equal(all.status, 200);
  assert.equal(all.data.length, 3, 'default page size still returns all 3 messages here');
  assert.match(all.data[0].body, /w4 g1/);
  const one = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=1', { token: A.token });
  assert.equal(one.status, 200);
  assert.equal(one.data.length, 1, 'limit=1 returns one message');
  assert.match(one.data[0].body, /w4 g3/, 'newest message is kept');
  const two = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=2', { token: A.token });
  assert.deepEqual(two.data.map(x => x.body.split(' ').slice(0, 2).join(' ')), ['w4 g2', 'w4 g3']);
  // Member (not owner) can read; a non-member still gets 404 even with a limit.
  assert.equal((await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=1', { token: B.token })).status, 200);
  assert.equal((await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=1', { token: C.token })).status, 404);
  // Garbage / out-of-range limits degrade safely (default 100 / clamp to 1).
  const junk = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=abc', { token: A.token });
  assert.equal(junk.status, 200);
  assert.equal(junk.data.length, 3);
  const zero = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=0', { token: A.token });
  assert.equal(zero.status, 200);
  assert.equal(zero.data.length, 1);
});

test('wave4: 1:1 message read accepts an optional bounded limit and still hides blocked threads', async () => {
  const A = await register('w4d_' + sfx);
  const B = await register('w4e_' + sfx);
  ids.push(A.user.id, B.user.id);
  for (let i = 1; i <= 3; i++) {
    const m = await api(base, 'POST', '/api/messages', { token: A.token, json: { to_id: B.user.id, body: 'w4 dm' + i + ' ' + sfx } });
    assert.equal(m.status, 201, JSON.stringify(m.data));
  }
  const all = await api(base, 'GET', '/api/messages?with=' + A.user.id, { token: B.token });
  assert.equal(all.status, 200);
  assert.equal(all.data.length, 3);
  const one = await api(base, 'GET', '/api/messages?with=' + A.user.id + '&limit=1', { token: B.token });
  assert.equal(one.status, 200);
  assert.equal(one.data.length, 1);
  assert.match(one.data[0].body, /w4 dm3/);
  const junk = await api(base, 'GET', '/api/messages?with=' + A.user.id + '&limit=nope', { token: B.token });
  assert.equal(junk.status, 200);
  assert.equal(junk.data.length, 3, 'invalid limit falls back to the default 200');
  // Blocking still wins over any limit.
  assert.equal((await api(base, 'POST', '/api/users/' + A.user.username + '/block', { token: B.token })).status, 200);
  assert.equal((await api(base, 'GET', '/api/messages?with=' + A.user.id + '&limit=5', { token: B.token })).status, 403);
});
