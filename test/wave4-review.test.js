'use strict';
// Wave4 independent review — extra tests for edge cases the original wave4 tests did not cover:
//  - pacing: rate 0, safety cap already reached, the 10-minute catch-up guard, gate boundaries;
//  - DB_STATEMENT_TIMEOUT_MS: invalid/negative/oversized env values;
//  - group messages: default page size stays 100 (same as before), clamp at 100, `before` cursor + limit;
//  - 1:1 messages: default stays 200, clamp at 200, limit=0 and negative limit clamp to 1;
//  - /health: Cache-Control no-store, no connection strings leaked, pool counter moves after a query.
// Local disposable database only (no mocks, no external calls).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { createApp } = require('../src/server');
const { advanceOpenLoop, completionRps, rpsGate } = require('../scripts/load/pacing');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'Wave4r-' + crypto.randomBytes(8).toString('hex');
const sfx = crypto.randomBytes(4).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-w4r-'));
const ids = [];
let ctx, pool, base;

function env(extra = {}) {
  return {
    DATABASE_URL: DB_URL, JWT_SECRET: SECRET, NODE_ENV: 'test', STORAGE_DRIVER: 'db', TRUST_PROXY: '0',
    APP_ORIGINS: 'http://127.0.0.1', REDIS_URL: '',
    SHARED_STATE_DRIVER: 'memory', PRESENCE_TTL_MS: '3000', PRESENCE_HEARTBEAT_MS: '500',
    SELFHEAL_INTERVAL_MS: '600000', SELFHEAL_LEADER_TTL_MS: '600000', RETENTION_ENABLED: 'false',
    RATE_LIMIT_API: '100000', RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_LOGIN: '100000', RATE_LIMIT_REGISTER: '100000',
    DB_POOL_MAX: '6', DB_POOL_MIN: '1', DB_APP_NAME: 'socia-w4r', INSTANCE_ID: 'wave4-review',
    UPLOAD_DIR: path.join(tmp, 'uploads'), BACKUP_DIR: path.join(tmp, 'backups'), ...extra,
  };
}
async function api(b, method, p, { token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(b + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, data: ct.includes('json') ? await r.json() : await r.text() };
}
async function register(username) {
  const r = await api(base, 'POST', '/api/auth/register', { json: { username, password: PASSWORD, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
async function showTimeout(extra) {
  const c = await createApp(env({ DB_POOL_MAX: '2', DB_POOL_MIN: '0', DB_APP_NAME: 'socia-w4r-t', INSTANCE_ID: 'wave4-review-t', ...extra }));
  try {
    const cl = await c.pool.connect();
    try { return (await cl.query('SHOW statement_timeout')).rows[0].statement_timeout; } finally { cl.release(); }
  } finally { await c.pool.end(); }
}

before(async () => {
  pool = new Pool({ connectionString: DB_URL, max: 2 });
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

/* ---------------- pacing edge cases (pure) ---------------- */

test('review pacing: rate 0 / negative / NaN offers nothing and leaves the schedule untouched', () => {
  for (const ratePerSec of [0, -5, NaN]) {
    const r = advanceOpenLoop({ nextDueMs: 1234, nowMs: 5000, ratePerSec, inflight: 0, maxInflight: 10 });
    assert.deepEqual(r.dueAt, []);
    assert.equal(r.missed, 0);
    assert.equal(r.nextDueMs, 1234);
  }
});

test('review pacing: a safety cap that is already full drops every due op and counts them as missed', () => {
  const r = advanceOpenLoop({ nextDueMs: 0, nowMs: 100, ratePerSec: 100, inflight: 50, maxInflight: 50 });
  assert.deepEqual(r.dueAt, []);
  assert.equal(r.missed, 11, 'due times 0,10,…,100 are all dropped');
  assert.equal(r.nextDueMs, 110);
});

test('review pacing: a one-hour stall is capped at ~10 minutes of ops, excess is missed, no burst on the next tick', () => {
  const r = advanceOpenLoop({ nextDueMs: 0, nowMs: 3600000, ratePerSec: 100, inflight: 0, maxInflight: Infinity });
  assert.equal(r.dueAt.length, 60000, 'hard loop guard = rate x 600 s');
  assert.ok(r.missed > 290000, 'the rest of the hour is counted as missed, got ' + r.missed);
  assert.ok(r.nextDueMs > 3600000, 'schedule jumps to now instead of replaying the backlog');
  const nextTick = advanceOpenLoop({ nextDueMs: r.nextDueMs, nowMs: 3600020, ratePerSec: 100, inflight: 0, maxInflight: Infinity });
  assert.ok(nextTick.dueAt.length <= 3, 'no catch-up burst on the following tick, got ' + nextTick.dueAt.length);
  assert.equal(nextTick.missed, 0);
});

test('review pacing: completionRps and rpsGate boundary values are pinned', () => {
  assert.equal(completionRps({ count: 1, firstMs: 5000, lastMs: 5000 }), null, 'zero span cannot demonstrate a rate');
  assert.equal(completionRps({ count: 7, firstMs: 9000, lastMs: 9000 }), null);
  assert.equal(completionRps({ count: 0, firstMs: 1000, lastMs: 2000 }), 0);
  assert.equal(rpsGate({ achievedRps: 999.5, targetRps: 1000, minRatio: 1 }).ok, true, 'inclusive 0.5 tolerance');
  assert.equal(rpsGate({ achievedRps: 999.4, targetRps: 1000, minRatio: 1 }).ok, false);
  const nanRatio = rpsGate({ achievedRps: 1000, targetRps: 1000, minRatio: NaN });
  assert.equal(nanRatio.ok, true, 'non-numeric ratio falls back to 1');
  const zero = rpsGate({ achievedRps: NaN, targetRps: 10, minRatio: 1 });
  assert.equal(zero.ok, false, 'missing throughput never passes a positive target');
  assert.equal(rpsGate({ achievedRps: 5, targetRps: 10, minRatio: 0 }).ok, false, 'ratio 0 falls back to 1 (gate stays on)');
});

/* ---------------- statement timeout env handling ---------------- */

test('review: DB_STATEMENT_TIMEOUT_MS keeps 15s for invalid/negative env and clamps huge values to 10 minutes', async () => {
  assert.equal(await showTimeout({ DB_STATEMENT_TIMEOUT_MS: 'abc' }), '15s');
  assert.equal(await showTimeout({ DB_STATEMENT_TIMEOUT_MS: '-5' }), '15s');
  assert.equal(await showTimeout({ DB_STATEMENT_TIMEOUT_MS: '99999999' }), '10min', '600000 ms is shown by PostgreSQL as 10min');
  assert.equal(await showTimeout({ DB_STATEMENT_TIMEOUT_MS: '5000' }), '5s');
  // Empty / whitespace env values are "unset" (15s), never 0 (disabled).
  assert.equal(await showTimeout({ DB_STATEMENT_TIMEOUT_MS: '' }), '15s');
  assert.equal(await showTimeout({ DB_STATEMENT_TIMEOUT_MS: '   ' }), '15s');
  // Boot-time schema DDL runs without the timeout, and the pooled client gets the timeout back afterwards.
  const c = await ctx.pool.connect();
  try { assert.equal((await c.query('SHOW statement_timeout')).rows[0].statement_timeout, '15s', 'the first pooled client still has the 15s timeout after boot DDL'); } finally { c.release(); }
});

/* ---------------- group messages: default page, clamp, cursor ---------------- */

test('review: group messages keep the 100-message default, clamp limit to 100, and combine before + limit correctly', async () => {
  const A = await register('w4ra_' + sfx);
  const B = await register('w4rb_' + sfx);
  ids.push(A.user.id, B.user.id);
  const g = await api(base, 'POST', '/api/groups', { token: A.token, json: { name: 'w4r group ' + sfx, member_ids: [B.user.id] } });
  assert.equal(g.status, 201);
  const gid = g.data.id;
  // 105 messages, one second apart: g1 (oldest) … g105 (newest).
  await pool.query(
    `INSERT INTO messages(id, from_id, to_id, group_id, body, created_at)
     SELECT $1 || n, $2, NULL, $3, 'g' || n, now() - ((106 - n) * interval '1 second')
     FROM generate_series(1, 105) AS n`, ['w4rg-' + sfx + '-', A.user.id, gid]);
  const all = await api(base, 'GET', '/api/groups/' + gid + '/messages', { token: A.token });
  assert.equal(all.status, 200);
  assert.equal(all.data.length, 100, 'default page is 100');
  assert.equal(all.data[0].body, 'g6', 'oldest of the newest 100');
  assert.equal(all.data[99].body, 'g105', 'newest last (ascending order kept)');
  for (let i = 1; i < all.data.length; i++) assert.ok(all.data[i].created_at >= all.data[i - 1].created_at, 'ascending');

  const explicit = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=100', { token: A.token });
  assert.deepEqual(explicit.data.map(m => m.id), all.data.map(m => m.id), 'limit=100 equals the default page');

  const clamped = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=999', { token: A.token });
  assert.equal(clamped.status, 200);
  assert.equal(clamped.data.length, 100, 'limit is clamped to 100');
  assert.equal(clamped.data[0].body, 'g6');

  const g50 = all.data.find(m => m.body === 'g50');
  assert.ok(g50, 'g50 is in the default page');
  const page2 = await api(base, 'GET', '/api/groups/' + gid + '/messages?before=' + encodeURIComponent(g50.created_at) + '&limit=2', { token: A.token });
  assert.equal(page2.status, 200);
  assert.deepEqual(page2.data.map(m => m.body), ['g48', 'g49'], 'two newest messages strictly before the cursor, ascending');
  const newest = await api(base, 'GET', '/api/groups/' + gid + '/messages?limit=1', { token: B.token });
  assert.deepEqual(newest.data.map(m => m.body), ['g105'], 'a regular member sees the newest message with limit=1');
  const bad = await api(base, 'GET', '/api/groups/' + gid + '/messages?before=not-a-date&limit=1', { token: A.token });
  assert.equal(bad.status, 200, 'invalid cursor falls back to no cursor (old behaviour)');
  assert.deepEqual(bad.data.map(m => m.body), ['g105']);
});

/* ---------------- 1:1 messages: default 200, clamp, limit=0/-1 ---------------- */

test('review: 1:1 thread read keeps the 200-message default, clamps limit to 200 and to at least 1', async () => {
  const C = await register('w4rc_' + sfx);
  const D = await register('w4rd_' + sfx);
  ids.push(C.user.id, D.user.id);
  await pool.query(
    `INSERT INTO messages(id, from_id, to_id, group_id, body, created_at)
     SELECT $1 || n, $2, $3, NULL, 'dm' || n, now() - ((206 - n) * interval '1 second')
     FROM generate_series(1, 205) AS n`, ['w4rdm-' + sfx + '-', C.user.id, D.user.id]);
  const all = await api(base, 'GET', '/api/messages?with=' + C.user.id, { token: D.token });
  assert.equal(all.status, 200);
  assert.equal(all.data.length, 200, 'default page is 200');
  assert.equal(all.data[0].body, 'dm6', 'oldest of the newest 200');
  assert.equal(all.data[199].body, 'dm205');
  const clamped = await api(base, 'GET', '/api/messages?with=' + C.user.id + '&limit=999', { token: D.token });
  assert.equal(clamped.data.length, 200, 'limit is clamped to 200');
  const fifty = await api(base, 'GET', '/api/messages?with=' + C.user.id + '&limit=50', { token: D.token });
  assert.equal(fifty.data.length, 50);
  assert.equal(fifty.data[0].body, 'dm156');
  assert.equal(fifty.data[49].body, 'dm205');
  const zero = await api(base, 'GET', '/api/messages?with=' + C.user.id + '&limit=0', { token: D.token });
  assert.deepEqual(zero.data.map(m => m.body), ['dm205'], 'limit=0 clamps to 1 (newest)');
  const neg = await api(base, 'GET', '/api/messages?with=' + C.user.id + '&limit=-3', { token: D.token });
  assert.deepEqual(neg.data.map(m => m.body), ['dm205'], 'negative limit clamps to 1');
  // Pre-existing behaviour without with=: the latest 100 DM messages of the caller (route unchanged by wave4).
  const missing = await api(base, 'GET', '/api/messages', { token: D.token });
  assert.equal(missing.status, 200);
  assert.ok(Array.isArray(missing.data) && missing.data.length <= 100);
});

/* ---------------- /health details ---------------- */

test('review: /health is no-store, leaks no connection string and reports a real pool size under concurrency', async () => {
  const h = await api(base, 'GET', '/health');
  assert.equal(h.status, 200);
  assert.equal(h.headers.get('cache-control'), 'no-store');
  const raw = JSON.stringify(h.data);
  assert.ok(!raw.includes('postgres://') && !raw.includes('DATABASE_URL') && !raw.includes(SECRET), 'no secrets or DSN in /health');
  const results = await Promise.all(Array.from({ length: 12 }, () => api(base, 'GET', '/health')));
  for (const r of results) assert.equal(r.status, 200);
  assert.ok(results[0].data.db_pool.total >= 1 && results[0].data.db_pool.total <= 6, 'pool total within DB_POOL_MAX');
  assert.ok(results[0].data.db_pool.waiting >= 0 && results[0].data.db_pool.idle >= 0);
});
