'use strict';
// Wave1: real two-process integration test (no mocks) on a disposable local PostgreSQL database.
// Starts two copies of src/server.js on two ports with:
//   SHARED_STATE_DRIVER=pg  -> shared rate-limit store, leader locks, shared presence
//   SOCKET_ADAPTER=postgres -> @socket.io/postgres-adapter (LISTEN/NOTIFY) across instances
//   SOCKET_TRANSPORTS=websocket -> websocket-first (no sticky session needed for these clients)
// Verifies: cross-instance socket event delivery, shared presence, shared rate limit, and leader
// failover after SIGKILL of the leader (lease expiry + takeover time measured).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { Pool } = require('pg');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const ROOT = path.resolve(__dirname, '..');
const JWT_SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'Wave1-' + crypto.randomBytes(8).toString('hex');
const PREFIX = 'socia_mi_' + crypto.randomBytes(3).toString('hex');
const ID_A = 'wave1-mi-a', ID_B = 'wave1-mi-b';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const children = {};
const logs = {};
const sockets = [];
const tmpDirs = [];
let pool;

async function startInstance(name, port) {
  const env = {
    ...process.env,
    NODE_ENV: 'test', PORT: String(port), DATABASE_URL: DB_URL, JWT_SECRET,
    INSTANCE_ID: name === 'a' ? ID_A : ID_B,
    DB_APP_NAME: 'socia-mi-' + name,
    DB_POOL_MAX: '8', DB_POOL_MIN: '0', DB_STATEMENT_TIMEOUT_MS: '5000',
    SHARED_STATE_DRIVER: 'pg', SHARED_STATE_PREFIX: PREFIX,
    SOCKET_ADAPTER: 'postgres', SOCKET_TRANSPORTS: 'websocket',
    REDIS_URL: '',
    PRESENCE_TTL_MS: '3000', PRESENCE_HEARTBEAT_MS: '500',
    SELFHEAL_INTERVAL_MS: '400', SELFHEAL_LEADER_TTL_MS: '1500',
    RETENTION_ENABLED: 'false',
    RATE_LIMIT_API: '20', RATE_LIMIT_API_WINDOW_MS: '60000',
    RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000',
    RATE_LIMIT_LOGIN: '100000', RATE_LIMIT_REGISTER: '100000',
    TRUST_PROXY: '0', APP_ORIGINS: `http://127.0.0.1:${port}`,
    STORAGE_DRIVER: 'db',
  };
  const udir = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-mi-' + name + '-')); tmpDirs.push(udir);
  env.UPLOAD_DIR = udir; env.BACKUP_DIR = udir;
  const child = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  logs[name] = '';
  child.stdout.on('data', d => { logs[name] += d.toString(); });
  child.stderr.on('data', d => { logs[name] += d.toString(); });
  children[name] = child;
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error(`instance ${name} exited early: ${logs[name].slice(-800)}`);
    try { const r = await fetch(base + '/health'); if (r.ok) return { name, port, base, child }; } catch (_) {}
    await sleep(150);
  }
  throw new Error(`instance ${name} not healthy: ${logs[name].slice(-800)}`);
}

async function api(base, method, p, { token, json, ip } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (ip) headers['X-Forwarded-For'] = ip;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  let data = null;
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('json')) data = await r.json(); else data = await r.text();
  return { status: r.status, data };
}

function connect(base, token) {
  return new Promise((resolve, reject) => {
    const s = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    const t = setTimeout(() => reject(new Error('socket connect timeout on ' + base)), 5000);
    s.on('connect', () => { clearTimeout(t); resolve(s); });
    s.on('connect_error', e => { clearTimeout(t); reject(new Error('socket connect_error: ' + e.message)); });
  });
}
function waitEvent(sock, event, pred = () => true, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { sock.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    function h(payload) { if (!pred(payload)) return; clearTimeout(t); sock.off(event, h); resolve(payload); }
    sock.on(event, h);
  });
}

async function lockRow(name) {
  const r = await pool.query('SELECT owner, expires_at, updated_at FROM leader_locks WHERE name=$1', [name]);
  return r.rows[0] || null;
}

after(async () => {
  for (const s of sockets) { try { s.disconnect(); } catch (_) {} }
  for (const c of Object.values(children)) { try { c.kill('SIGKILL'); } catch (_) {} }
  await sleep(300);
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
});

test('multi-instance: cross-instance Socket.IO, shared presence, shared rate limit, leader failover', async () => {
  pool = new Pool({ connectionString: DB_URL });
  const a = await startInstance('a', await freePort());
  const b = await startInstance('b', await freePort());
  const metricsBefore = Number((await pool.query('SELECT COALESCE(max(id),0) AS m FROM sys_metrics')).rows[0].m);
  const suffix = crypto.randomBytes(4).toString('hex');
  const userIds = [];

  try {
    // ---- accounts (real registration on two different instances) ----
    const ra = await api(a.base, 'POST', '/api/auth/register', { json: { username: 'mi_a_' + suffix, password: PASSWORD, display_name: 'A ' + suffix } });
    const rb = await api(b.base, 'POST', '/api/auth/register', { json: { username: 'mi_b_' + suffix, password: PASSWORD, display_name: 'B ' + suffix } });
    assert.equal(ra.status, 200, JSON.stringify(ra.data));
    assert.equal(rb.status, 200, JSON.stringify(rb.data));
    const A = ra.data, B = rb.data;
    userIds.push(A.user.id, B.user.id);

    // ---- 1+2+5: sockets on different instances; typing + DM delivery; shared presence ----
    const sa = await connect(a.base, A.token);   // user A socket on instance A
    const sb = await connect(b.base, B.token);   // user B socket on instance B
    await sleep(150);
    const pres = await pool.query('SELECT instance_id, user_id FROM shared_presence WHERE user_id = ANY($1::int[])', [userIds]);
    assert.ok(pres.rows.some(r => r.instance_id === ID_B && r.user_id === B.user.id), 'B presence row on instance B');
    assert.ok(pres.rows.some(r => r.instance_id === ID_A && r.user_id === A.user.id), 'A presence row on instance A');
    assert.ok(!pres.rows.some(r => r.instance_id === ID_B && r.user_id === A.user.id), 'no cross-contamination of presence rows');

    // socket event emitted from a socket on B reaches the socket on A through the Postgres adapter
    const typingP = waitEvent(sa, 'typing', p => p && p.from === B.user.id);
    sb.emit('typing', { to: A.user.id });
    const typing = await typingP;
    assert.equal(typing.from, B.user.id, 'typing delivered across instances');

    // HTTP DM stored on instance A must be pushed to B's socket connected to instance B (adapter broadcast),
    // and instance A must see B as online (shared presence) -> delivered_at set immediately.
    const msgNewP = waitEvent(sb, 'message:new', m => m && m.from_id === A.user.id && String(m.body).startsWith('mi-cross'));
    const mA = await api(a.base, 'POST', '/api/messages', { token: A.token, json: { to_id: B.user.id, body: 'mi-cross-1 ' + suffix } });
    assert.equal(mA.status, 201, JSON.stringify(mA.data));
    assert.ok(mA.data.delivered_at, 'shared presence on instance A saw B online on instance B -> delivered_at set');
    const got = await msgNewP;
    assert.equal(got.id, mA.data.id, 'message:new arrived on the other instance');

    // after B disconnects, shared presence removes the row and A no longer sees B online
    sb.disconnect();
    for (let i = 0; i < 40; i++) {
      const r = await pool.query('SELECT count(*)::int AS n FROM shared_presence WHERE user_id=$1 AND instance_id=$2', [B.user.id, ID_B]);
      if (r.rows[0].n === 0) break;
      await sleep(100);
    }
    const presGone = await pool.query('SELECT count(*)::int AS n FROM shared_presence WHERE user_id=$1 AND instance_id=$2', [B.user.id, ID_B]);
    assert.equal(presGone.rows[0].n, 0, 'disconnect removed shared presence row');
    const mB = await api(a.base, 'POST', '/api/messages', { token: A.token, json: { to_id: B.user.id, body: 'mi-dec ' + suffix } });
    assert.equal(mB.status, 201, JSON.stringify(mB.data));
    assert.equal(mB.data.delivered_at, null, 'B offline on all instances -> delivered_at stays null');

    // ---- 3: shared rate limit across both instances (RATE_LIMIT_API=20 per window) ----
    await pool.query("DELETE FROM shared_rate_limits WHERE bucket_key LIKE $1", [PREFIX + ':%']);
    let ok = 0, limited = 0; const limitedBy = { a: 0, b: 0 }; const allowedBy = { a: 0, b: 0 };
    for (let i = 0; i < 30; i++) {
      const which = i % 2 === 0 ? 'a' : 'b';
      const r = await api(which === 'a' ? a.base : b.base, 'GET', '/api/me', { token: A.token });
      if (r.status === 200) { ok++; allowedBy[which]++; }
      else if (r.status === 429) { limited++; limitedBy[which]++; }
      else assert.fail('unexpected status ' + r.status + ' ' + JSON.stringify(r.data));
    }
    assert.equal(ok, 20, 'exactly the shared limit of 20 requests allowed across both instances');
    assert.equal(limited, 10, 'remaining requests rejected with 429');
    assert.ok(limitedBy.a > 0 && limitedBy.b > 0, 'both instances returned 429 from the shared counter: ' + JSON.stringify(limitedBy));
    assert.deepEqual(allowedBy, { a: 10, b: 10 }, 'allowed requests were spread across instances');

    // ---- 3b (wave3): concurrent shared rate limit is exact at the boundary across both instances ----
    // Reset the shared bucket rows for this test prefix, then fire 40 simultaneous requests (20 per
    // instance): the shared atomic counter must allow exactly 20 and reject exactly 20 with 429.
    await pool.query("DELETE FROM shared_rate_limits WHERE bucket_key LIKE $1", [PREFIX + ':%']);
    const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => {
      const which = i % 2 === 0 ? 'a' : 'b';
      return api(which === 'a' ? a.base : b.base, 'GET', '/api/me', { token: A.token }).then(r => ({ which, status: r.status }));
    }));
    const allowed = burst.filter(x => x.status === 200).length;
    const rejected = burst.filter(x => x.status === 429).length;
    assert.equal(allowed, 20, 'exactly the shared limit of 20 allowed under concurrency');
    assert.equal(rejected, 20, 'exactly 20 rejected with 429 under concurrency');
    assert.ok(burst.filter(x => x.status === 429 && x.which === 'a').length > 0 && burst.filter(x => x.status === 429 && x.which === 'b').length > 0,
      'both instances rejected requests from the shared counter under concurrency');
    const hitRow = await pool.query("SELECT max(hits)::int AS h FROM shared_rate_limits WHERE bucket_key LIKE $1", [PREFIX + ':api:%']);
    assert.equal(hitRow.rows[0].h, 40, 'every request (allowed + rejected) was counted exactly once in shared_rate_limits');
    // Pool bound: each instance keeps at most DB_POOL_MAX=8 connections open to PostgreSQL.
    const poolRows = await pool.query("SELECT application_name, count(*)::int AS n FROM pg_stat_activity WHERE application_name IN ('socia-mi-a','socia-mi-b') GROUP BY 1");
    for (const r of poolRows.rows) assert.ok(r.n <= 8, `pool of ${r.application_name} bounded by DB_POOL_MAX: ${r.n}`);

    // ---- 4: leader lock + failover after killing the leader ----
    let lr = null;
    for (let i = 0; i < 60; i++) { lr = await lockRow('selfheal'); if (lr) break; await sleep(100); }
    assert.ok(lr, 'selfheal leader lock exists');
    assert.ok([ID_A, ID_B].includes(lr.owner), 'leader owner is one of the two instances: ' + lr.owner);
    const leaderName = lr.owner === ID_A ? 'a' : 'b';
    const followerName = leaderName === 'a' ? 'b' : 'a';
    const leaderId = lr.owner, followerId = leaderName === 'a' ? ID_B : ID_A;

    const c1 = Number((await pool.query('SELECT count(*)::int AS n FROM sys_metrics WHERE id > $1', [metricsBefore])).rows[0].n);
    await sleep(1100);
    const c2 = Number((await pool.query('SELECT count(*)::int AS n FROM sys_metrics WHERE id > $1', [metricsBefore])).rows[0].n);
    assert.ok(c2 > c1, `leader is ticking (sys_metrics ${c1} -> ${c2})`);

    const killedAt = Date.now();
    children[leaderName].kill('SIGKILL');
    let newOwner = leaderId, failoverMs = null;
    for (let i = 0; i < 100; i++) {
      const row = await lockRow('selfheal');
      if (row && row.owner === followerId) { newOwner = row.owner; failoverMs = Date.now() - killedAt; break; }
      await sleep(50);
    }
    assert.equal(newOwner, followerId, 'follower took over the selfheal leader lease after SIGKILL');
    assert.ok(failoverMs !== null && failoverMs <= 4000, 'failover within lease TTL + tick interval: ' + failoverMs + 'ms');
    const c3 = Number((await pool.query('SELECT count(*)::int AS n FROM sys_metrics WHERE id > $1', [metricsBefore])).rows[0].n);
    await sleep(1100);
    const c4 = Number((await pool.query('SELECT count(*)::int AS n FROM sys_metrics WHERE id > $1', [metricsBefore])).rows[0].n);
    assert.ok(c4 > c3, `new leader keeps ticking after failover (sys_metrics ${c3} -> ${c4})`);
    // eslint-disable-next-line no-console
    console.log(`MI_RESULT failover_ms=${failoverMs} ttl_ms=1500 tick_ms=400 old=${leaderId} new=${followerId} follower=${followerName}`);
  } finally {
    // targeted cleanup so later test files in the shared disposable DB start neutral
    try {
      if (userIds.length) {
        await pool.query('DELETE FROM messages WHERE from_id = ANY($1::int[]) OR to_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[]) OR actor_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM user_sessions WHERE user_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM follows WHERE follower_id = ANY($1::int[]) OR following_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM posts WHERE user_id = ANY($1::int[])', [userIds]);
        await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [userIds]);
      }
      await pool.query("DELETE FROM shared_rate_limits WHERE bucket_key LIKE $1", [PREFIX + ':%']);
      await pool.query("DELETE FROM leader_locks WHERE name IN ('selfheal','retention')");
      await pool.query('DELETE FROM shared_presence');
      await pool.query('DELETE FROM socket_io_attachments');
      await pool.query('DELETE FROM sys_metrics WHERE id > $1', [metricsBefore]);
    } catch (_) { /* best-effort cleanup */ }
    await pool.end().catch(() => {});
  }
});
