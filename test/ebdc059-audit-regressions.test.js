'use strict';
// Audit regressions for staging commit ebdc059 (2026-12-18):
//  R1: offline group-message notifications were stored (type='group_message', post_id=<group id>)
//      but hidden by GET /api/notifications, whose visibility filter only accepted post ids that
//      exist in `posts`. Offline members never saw group notifications.
//  R2: PATCH /api/me { avatar_url: null } is the documented way to remove a profile photo, but the
//      UPDATE used COALESCE($4, avatar_url), so NULL kept the old avatar and the API returned 200
//      with the unchanged value.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createApp } = require('../src/server');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'Audit-' + crypto.randomBytes(8).toString('hex');
const sfx = crypto.randomBytes(4).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-audit059-'));
let ctx, server, base;

async function api(method, p, { token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
}
async function register(name) {
  const r = await api('POST', '/api/auth/register', { json: { username: name + sfx, password: PASSWORD, display_name: name } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

before(async () => {
  ctx = await createApp({
    DATABASE_URL: DB_URL, JWT_SECRET: SECRET, NODE_ENV: 'test', STORAGE_DRIVER: 'db', TRUST_PROXY: '0',
    APP_ORIGINS: 'http://127.0.0.1', REDIS_URL: '', SELFHEAL_INTERVAL_MS: '600000', RETENTION_ENABLED: 'false',
    RATE_LIMIT_API: '100000', RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_LOGIN: '100000', RATE_LIMIT_REGISTER: '100000',
    DB_POOL_MAX: '4', UPLOAD_DIR: path.join(tmp, 'u'), BACKUP_DIR: path.join(tmp, 'b'),
  });
  server = http.createServer(ctx.app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  await new Promise(r => server.close(r));
  await ctx.pool.end();
});

test('R1: offline group members see group_message notifications in GET /api/notifications', async () => {
  const A = await register('ga'), B = await register('gb');
  const g = await api('POST', '/api/groups', { token: A.token, json: { name: 'audit group ' + sfx, member_ids: [B.user.id] } });
  assert.equal(g.status, 201, JSON.stringify(g.data));
  const gid = g.data.id;
  const sent = await api('POST', `/api/groups/${gid}/messages`, { token: A.token, json: { body: 'hello offline member' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));

  // Stored by the batched fan-out (wave3): one row per offline member, post_id = group id.
  const db = await ctx.pool.query("SELECT type, post_id, is_read FROM notifications WHERE user_id=$1 AND type='group_message' AND post_id=$2", [B.user.id, gid]);
  assert.equal(db.rowCount, 1, 'group_message notification row exists in DB');

  const list = await api('GET', '/api/notifications', { token: B.token });
  assert.equal(list.status, 200);
  const row = list.data.find(n => n.type === 'group_message' && n.post_id === gid);
  assert.ok(row, 'group_message notification must be returned by GET /api/notifications, got: ' + JSON.stringify(list.data));
  assert.equal(row.actor_id, A.user.id);
  assert.equal(row.actor_username, A.user.username);

  // Mark-as-read must work for it too.
  const rd = await api('POST', '/api/notifications/read', { token: B.token, json: { id: row.id } });
  assert.equal(rd.status, 200);
  assert.equal(rd.data.marked, 1);

  // A notification pointing at a non-existent / non-approved post must STAY hidden.
  const ghost = await ctx.pool.query("INSERT INTO notifications(user_id,actor_id,type,post_id) VALUES($1,$2,'like','no-such-post') RETURNING id", [B.user.id, A.user.id]);
  const list2 = await api('GET', '/api/notifications', { token: B.token });
  assert.ok(!list2.data.some(n => n.id === ghost.rows[0].id), 'orphan post notifications must remain hidden');
});

test('R2: PATCH /api/me { avatar_url: null } removes the avatar instead of keeping the old one', async () => {
  const U = await register('av');
  const av = '/media/auditAvatar' + sfx + '.jpg';
  const set = await api('PATCH', '/api/me', { token: U.token, json: { avatar_url: av } });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.avatar_url, av);

  const clr = await api('PATCH', '/api/me', { token: U.token, json: { avatar_url: null } });
  assert.equal(clr.status, 200, JSON.stringify(clr.data));
  assert.equal(clr.data.avatar_url, null, 'avatar_url must be cleared by an explicit null');
  const me = await api('GET', '/api/me', { token: U.token });
  assert.equal(me.data.avatar_url, null);
  const row = (await ctx.pool.query('SELECT avatar_url FROM users WHERE id=$1', [U.user.id])).rows[0];
  assert.equal(row.avatar_url, null, 'DB avatar_url must be cleared');

  // Omitting avatar_url must leave the current value untouched.
  await api('PATCH', '/api/me', { token: U.token, json: { avatar_url: av } });
  const keep = await api('PATCH', '/api/me', { token: U.token, json: { bio: 'keep my avatar' } });
  assert.equal(keep.status, 200);
  assert.equal(keep.data.avatar_url, av, 'omitting avatar_url must not clear it');
});

// R3: public/admin/admin-i18n.js had the English "System Health" block pasted inside the `ar`
//     object (the `}, en: {` separator was missing). Result: the Arabic admin panel showed English
//     labels for the whole System Health section (and "System Health" in the nav), while the English
//     admin panel showed raw keys (sysServices, sysResources, ...) instead of text.
test('R3: admin i18n keeps ar/en system-health strings in the right locale', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin-i18n.js'), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const D = ctx.window.SOCIA_ADMIN_I18N;
  assert.ok(D && D.ar && D.en, 'SOCIA_ADMIN_I18N must define ar and en');
  const keys = o => Object.keys(o).filter(k => k !== '_end');
  const arKeys = keys(D.ar), enKeys = keys(D.en);
  const arOnly = arKeys.filter(k => !(k in D.en));
  const enOnly = enKeys.filter(k => !(k in D.ar));
  assert.deepEqual(arOnly, [], 'Arabic admin keys missing from en: ' + arOnly.join(','));
  assert.deepEqual(enOnly, [], 'English admin keys missing from ar: ' + enOnly.join(','));

  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'index.html'), 'utf8');
  const used = [...new Set([...html.matchAll(/data-i18n(?:-ph|-aria|-title)?="([A-Za-z0-9_]+)"/g)].map(m => m[1]))];
  assert.ok(used.length > 50, 'expected admin markup to contain data-i18n keys');
  for (const k of used) {
    assert.ok(D.ar[k], 'admin ar missing key used in HTML: ' + k);
    assert.ok(D.en[k], 'admin en missing key used in HTML: ' + k);
  }

  const arabic = /[\u0600-\u06FF]/;
  assert.match(D.ar.navSystem, arabic, 'ar navSystem must be Arabic');
  assert.equal(D.en.navSystem, 'System Health');
  for (const k of ['sysServices', 'sysResources', 'sysReleases', 'sysAlerts', 'sysIncidents', 'sysRepairs', 'sysActions', 'sysErrors']) {
    assert.match(String(D.ar[k]), arabic, 'ar ' + k + ' must be Arabic');
    assert.ok(!arabic.test(String(D.en[k])), 'en ' + k + ' must not be Arabic');
  }
});
