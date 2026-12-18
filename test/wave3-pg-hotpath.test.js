'use strict';
// Wave3: PostgreSQL hot-path fixes — group fan-out batching, group notification batch, privacy and
// no-duplication guarantees. Real app instances (in-process) + real Socket.IO clients on a
// disposable local database; no mocks.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { Pool } = require('pg');
const { createApp } = require('../src/server');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'Wave3-' + crypto.randomBytes(8).toString('hex');
const PREFIX = 'socia_w3_' + crypto.randomBytes(3).toString('hex');
const sfx = crypto.randomBytes(4).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-w3-'));
const ctxs = [];
const sockets = [];
let pool, baseA, baseB;

function envFor(name) {
  return {
    DATABASE_URL: DB_URL, JWT_SECRET: SECRET, NODE_ENV: 'test', STORAGE_DRIVER: 'db', TRUST_PROXY: '0',
    APP_ORIGINS: 'http://127.0.0.1', REDIS_URL: '',
    SHARED_STATE_DRIVER: 'pg', SHARED_STATE_PREFIX: PREFIX,
    SOCKET_ADAPTER: 'postgres', SOCKET_TRANSPORTS: 'websocket',
    PRESENCE_TTL_MS: '3000', PRESENCE_HEARTBEAT_MS: '500',
    SELFHEAL_INTERVAL_MS: '600000', SELFHEAL_LEADER_TTL_MS: '600000', RETENTION_ENABLED: 'false',
    RATE_LIMIT_API: '100000', RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_LOGIN: '100000', RATE_LIMIT_REGISTER: '100000',
    DB_POOL_MAX: '8', DB_POOL_MIN: '0', DB_APP_NAME: 'socia-w3-' + name, INSTANCE_ID: 'wave3-' + name,
    UPLOAD_DIR: path.join(tmp, name), BACKUP_DIR: path.join(tmp, name),
  };
}

async function startCtx(name, useRealtime) {
  const ctx = await createApp(envFor(name));
  const server = http.createServer(ctx.app);
  if (useRealtime) ctx.realtime.attach(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  ctx.server = server; ctx.base = 'http://127.0.0.1:' + server.address().port;
  ctxs.push(ctx);
  return ctx;
}

async function api(base, method, p, { token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  let data = null; const ct = r.headers.get('content-type') || '';
  data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, data };
}
async function register(base, username) {
  const r = await api(base, 'POST', '/api/auth/register', { json: { username, password: PASSWORD, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
function connect(base, token) {
  return new Promise((resolve, reject) => {
    const s = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    const t = setTimeout(() => reject(new Error('socket connect timeout')), 5000);
    s.on('connect', () => { clearTimeout(t); resolve(s); });
    s.on('connect_error', e => { clearTimeout(t); reject(new Error('connect_error: ' + e.message)); });
  });
}
function collect(sock, event) {
  const box = { count: 0, payloads: [] };
  const h = p => { box.count++; box.payloads.push(p); };
  sock.on(event, h);
  box.stop = () => sock.off(event, h);
  return box;
}
const notifRows = async postId => (await pool.query("SELECT user_id, actor_id, type, is_read FROM notifications WHERE post_id=$1 AND type='group_message' ORDER BY user_id", [postId])).rows;
const ids = [];

before(async () => {
  pool = new Pool({ connectionString: DB_URL, max: 2 });
  const a = await startCtx('a', true); baseA = a.base;
  const b = await startCtx('b', true); baseB = b.base;
});

after(async () => {
  try {
    for (const s of sockets) { try { s.disconnect(); } catch (_) {} }
    for (const c of ctxs) { try { c.realtime.close(); } catch (_) {} try { c.server.close(); } catch (_) {} }
    await sleep(200);
    if (ids.length) {
      await pool.query("DELETE FROM notifications WHERE actor_id = ANY($1::int[]) OR user_id = ANY($1::int[])", [ids]);
      await pool.query('DELETE FROM messages WHERE from_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM chat_groups WHERE owner_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM user_sessions WHERE user_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
    }
    await pool.query("DELETE FROM shared_rate_limits WHERE bucket_key LIKE $1", [PREFIX + ':%']);
    await pool.query("DELETE FROM leader_locks WHERE owner LIKE 'wave3-%'");
    await pool.query('DELETE FROM shared_presence');
    for (const c of ctxs) { try { await c.pool.end(); } catch (_) {} }
    await pool.end();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  } catch (_) { /* best-effort cleanup on the disposable test DB */ }
});

test('wave3: group fan-out — one notification batch, one broadcast per event, no duplicates, privacy intact', async () => {
  const A = await register(baseA, 'w3a_' + sfx);
  const B = await register(baseA, 'w3b_' + sfx);
  const C = await register(baseA, 'w3c_' + sfx);
  const D = await register(baseA, 'w3d_' + sfx);
  const E = await register(baseA, 'w3e_' + sfx); // never a member
  ids.push(A.user.id, B.user.id, C.user.id, D.user.id, E.user.id);

  // members: A (owner), B, C, D. B is online with TWO sockets on two different instances; C and D are offline.
  const g = await api(baseA, 'POST', '/api/groups', { token: A.token, json: { name: 'w3 group ' + sfx, member_ids: [B.user.id, C.user.id, D.user.id] } });
  assert.equal(g.status, 201, JSON.stringify(g.data));
  const gid = g.data.id;

  const b1 = await connect(baseA, B.token);
  const b2 = await connect(baseB, B.token);
  const e1 = await connect(baseB, E.token); // online non-member on the other instance
  await sleep(250);
  const cB1 = collect(b1, 'group:message'), cB2 = collect(b2, 'group:message');
  const cE = collect(e1, 'group:message');
  const uB1 = collect(b1, 'group:updated');

  // Instrument the main instance's pool to count the app's own statements for ONE group send.
  const origQuery = ctxs[0].pool.query.bind(ctxs[0].pool);
  let notifInserts = 0, notifies = 0;
  ctxs[0].pool.query = (...args) => {
    const sql = String(typeof args[0] === 'string' ? args[0] : (args[0] && args[0].text) || '');
    if (/INSERT INTO notifications/i.test(sql)) notifInserts++;
    if (/pg_notify/i.test(sql)) notifies++;
    return origQuery(...args);
  };
  let r;
  try {
    r = await api(baseA, 'POST', '/api/groups/' + gid + '/messages', { token: A.token, json: { body: 'w3 first ' + sfx } });
  } finally { ctxs[0].pool.query = origQuery; }
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.group_id, gid);

  await sleep(500);
  assert.equal(notifInserts, 1, 'exactly ONE batched INSERT for all offline recipients');
  assert.equal(notifies, 2, 'exactly TWO adapter publishes for the whole fan-out (group:message + group:updated)');
  // B (online, two sockets on two instances) receives group:message exactly once per socket, group:updated once.
  assert.equal(cB1.count, 1, 'socket on instance A got group:message exactly once');
  assert.equal(cB2.count, 1, 'socket on instance B got group:message exactly once (cross-instance, no duplicate)');
  assert.equal(cB1.payloads[0].message.id, r.data.id);
  assert.equal(cB2.payloads[0].message.id, r.data.id);
  assert.equal(uB1.count, 1, 'group:updated delivered once');
  // Non-member online on the other instance receives nothing.
  assert.equal(cE.count, 0, 'non-member received no group event');
  // Notifications: exactly C and D (offline non-sender members), one row each, unread, actor = A.
  const rows = await notifRows(gid);
  assert.deepEqual(rows.map(x => Number(x.user_id)).sort((a, b) => a - b), [C.user.id, D.user.id].sort((a, b) => a - b), 'notification rows only for offline non-sender members');
  assert.ok(rows.every(x => Number(x.actor_id) === A.user.id && x.type === 'group_message' && x.is_read === false));

  // Offline member C sees the unread counter in the group list and exactly one unread inbox row in
  // the DB; online member B and sender A have none. (GET /api/notifications hides rows whose
  // post_id is not an approved post — pre-existing behaviour for group ids, unchanged here.)
  const list = await api(baseA, 'GET', '/api/groups', { token: C.token });
  const rowC = list.data.find(x => x.id === gid);
  assert.ok(rowC && rowC.unread >= 1, 'offline member unread counter incremented');
  const unreadC = await pool.query("SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND post_id=$2 AND type='group_message' AND is_read=FALSE", [C.user.id, gid]);
  assert.equal(unreadC.rows[0].n, 1, 'offline member has exactly one unread group_message notification row');
  const cntB = await pool.query('SELECT count(*)::int AS n FROM notifications WHERE post_id=$1', [gid]);
  assert.equal(cntB.rows[0].n, 2, 'only the two offline non-sender members have inbox rows');

  // A second POST is a new message: new notification row per offline member (product semantics unchanged).
  const r2 = await api(baseA, 'POST', '/api/groups/' + gid + '/messages', { token: A.token, json: { body: 'w3 second ' + sfx } });
  assert.equal(r2.status, 201);
  await sleep(300);
  assert.equal((await notifRows(gid)).length, 4, 'two messages -> two rows per offline member');
  assert.equal(cB1.count, 2, 'each message delivered once to B socket on instance A');
  assert.equal(cB2.count, 2, 'each message delivered once to B socket on instance B');

  // Remove D from the group; D must lose access immediately and receive nothing afterwards.
  const dSock = await connect(baseA, D.token);
  const cD = collect(dSock, 'group:message');
  await sleep(200);
  const rm = await api(baseA, 'DELETE', '/api/groups/' + gid + '/members/' + D.user.id, { token: A.token });
  assert.equal(rm.status, 200, JSON.stringify(rm.data));
  const beforeRows = await notifRows(gid);
  const beforeD = beforeRows.filter(x => Number(x.user_id) === D.user.id).length;
  const r3 = await api(baseA, 'POST', '/api/groups/' + gid + '/messages', { token: A.token, json: { body: 'w3 third ' + sfx } });
  assert.equal(r3.status, 201);
  await sleep(400);
  const afterRows = await notifRows(gid);
  assert.equal(afterRows.length, beforeRows.length + 1, 'removed member got no new notification; only remaining offline member (C) did');
  assert.equal(afterRows.filter(x => Number(x.user_id) === D.user.id).length, beforeD, 'no NEW notification row for removed member (older rows from membership time are kept)');
  assert.equal(afterRows.filter(x => Number(x.user_id) === C.user.id).length, beforeRows.filter(x => Number(x.user_id) === C.user.id).length + 1, 'remaining offline member got the new row');
  assert.equal(cD.count, 0, 'removed member socket received no group:message');
  // IDOR / authorization checks for removed member and never-member.
  for (const u of [D, E]) {
    assert.equal((await api(baseA, 'GET', '/api/groups/' + gid + '/messages', { token: u.token })).status, 404, 'non-member cannot read group messages');
    assert.equal((await api(baseA, 'GET', '/api/groups/' + gid, { token: u.token })).status, 404, 'non-member cannot read group');
    assert.equal((await api(baseA, 'POST', '/api/groups/' + gid + '/messages', { token: u.token, json: { body: 'intruder ' + sfx } })).status, 404, 'non-member cannot post');
    assert.equal((await api(baseA, 'POST', '/api/groups/' + gid + '/read', { token: u.token })).status, 404, 'non-member cannot mark read');
  }
  assert.equal(cE.payloads.length, 0, 'non-member received no group payload');
});

test('wave3: batch notification failure is atomic for that message and never fails the stored message', async () => {
  const A = await register(baseA, 'w3f_' + sfx);
  const C = await register(baseA, 'w3g_' + sfx);
  const D = await register(baseA, 'w3h_' + sfx);
  ids.push(A.user.id, C.user.id, D.user.id);
  const g = await api(baseA, 'POST', '/api/groups', { token: A.token, json: { name: 'w3 fail group ' + sfx, member_ids: [C.user.id, D.user.id] } });
  assert.equal(g.status, 201);
  const gid = g.data.id;
  // Simulate a DB-level failure for this group's notification batch only (disposable local test DB).
  await pool.query(`CREATE OR REPLACE FUNCTION w3_fail_notif() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.post_id = '${gid}' THEN RAISE EXCEPTION 'simulated batch failure'; END IF; RETURN NEW; END $$`);
  await pool.query('DROP TRIGGER IF EXISTS w3_fail_notif_trg ON notifications');
  await pool.query('CREATE TRIGGER w3_fail_notif_trg BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION w3_fail_notif()');
  try {
    const r = await api(baseA, 'POST', '/api/groups/' + gid + '/messages', { token: A.token, json: { body: 'w3 fail msg ' + sfx } });
    assert.equal(r.status, 201, 'message is stored even when the notification batch fails');
    const msg = await pool.query('SELECT id, body FROM messages WHERE id=$1', [r.data.id]);
    assert.equal(msg.rows.length, 1, 'message row exists');
    assert.equal((await notifRows(gid)).length, 0, 'failed batch left ZERO partial rows (all-or-nothing)');
  } finally {
    await pool.query('DROP TRIGGER IF EXISTS w3_fail_notif_trg ON notifications');
    await pool.query('DROP FUNCTION IF EXISTS w3_fail_notif()');
  }
  // After the fault is gone, the next message writes exactly one row per offline member.
  const r2 = await api(baseA, 'POST', '/api/groups/' + gid + '/messages', { token: A.token, json: { body: 'w3 ok msg ' + sfx } });
  assert.equal(r2.status, 201);
  assert.equal((await notifRows(gid)).length, 2, 'two offline members -> two notification rows after recovery');
});
