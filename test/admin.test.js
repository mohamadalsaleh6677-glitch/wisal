'use strict';
// Integration tests for SOCIA ADMIN (separate admin accounts, server-side permissions,
// TOTP 2FA, audit log, locked economy). Runs against the disposable test database only:
//   DATABASE_URL=postgres://ubuntu@127.0.0.1:55432/wisal_test npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { totpCode, generateSecret, verifyTotp } = require('../src/totp');

const TEST_PASSWORD = crypto.randomBytes(12).toString('base64url');
const OWNER_USERNAME = 'test.owner';
const OWNER_PASSWORD = crypto.randomBytes(15).toString('base64url');
const OWNER_TOTP = generateSecret();
const TEST_JWT_SECRET = crypto.randomBytes(24).toString('hex');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const BASE_ENV = {
  DATABASE_URL: DB_URL,
  JWT_SECRET: TEST_JWT_SECRET,
  STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0',
  NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-admin-uploads-')),
  RATE_LIMIT_LOGIN: '1000',
  RATE_LIMIT_REGISTER: '1000',
  RATE_LIMIT_API: '100000',
  RATE_LIMIT_WRITE: '100000',
  ADMIN_RATE_LIMIT_LOGIN: '1000',
  ADMIN_OWNER_USERNAME: OWNER_USERNAME,
  ADMIN_OWNER_PASSWORD: OWNER_PASSWORD,
  ADMIN_OWNER_NAME: 'Test Owner',
  ADMIN_OWNER_TOTP_SECRET: OWNER_TOTP,
};

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const { createApp } = require('../src/server');

let ctx, base, base2;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function listen(app) {
  return new Promise(resolve => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function req(urlBase, method, p, { token, json, form, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(urlBase + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('json')) data = await r.json();
  else if (!ct.startsWith('image/') && !ct.startsWith('video/')) data = await r.text();
  else data = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}
const R = (method, p, opts) => req(base, method, p, opts);
const R2 = (method, p, opts) => req(base2, method, p, opts);

async function registerUser(username) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: TEST_PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const me = await R('GET', '/api/me', { token: r.data.token });
  return { token: r.data.token, id: me.data.id, username };
}

async function loginAdmin(urlBase, username, password) {
  return req(urlBase, 'POST', '/api/admin/auth/login', { json: { username, password } });
}
async function ownerLogin(urlBase = base) {
  const r = await loginAdmin(urlBase, OWNER_USERNAME, OWNER_PASSWORD);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.twofa, true, 'owner must always pass 2FA');
  assert.ok(r.data.challenge && !r.data.token);
  const r2 = await req(urlBase, 'POST', '/api/admin/auth/2fa', { json: { challenge: r.data.challenge, code: totpCode(OWNER_TOTP) } });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  return r2.data.token;
}
async function makeAdmin(ownerToken, username, role = 'moderator', extra = {}) {
  const r = await R('POST', '/api/admin/admins', { token: ownerToken, json: { username, password: TEST_PASSWORD, role, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
async function loginPlain(username, password = TEST_PASSWORD) {
  const r = await loginAdmin(base, username, password);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.token, 'expected a session token');
  return r.data.token;
}
async function enable2fa(adminToken) {
  const s = await R('POST', '/api/admin/auth/2fa/setup', { token: adminToken, json: {} });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.ok(verifyTotp(s.data.secret, totpCode(s.data.secret)));
  assert.ok(s.data.otpauth.startsWith('otpauth://totp/'));
  const bad = await R('POST', '/api/admin/auth/2fa/enable', { token: adminToken, json: { code: '000000' } });
  assert.equal(bad.status, 400);
  const ok = await R('POST', '/api/admin/auth/2fa/enable', { token: adminToken, json: { code: totpCode(s.data.secret) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.backup_codes.length, 10);
  return { secret: s.data.secret, backup: ok.data.backup_codes, otpauth: s.data.otpauth };
}
async function loginWith2fa(username, password, secret) {
  const r = await loginAdmin(base, username, password);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.twofa, true);
  const r2 = await R('POST', '/api/admin/auth/2fa', { json: { challenge: r.data.challenge, code: totpCode(secret) } });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  return r2.data.token;
}

before(async () => {
  // First boot applies the schema/seeds; then wipe only the disposable test database.
  const seedCtx = await createApp(BASE_ENV);
  await seedCtx.pool.query(
    `TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views, messages, media_files,
              admin_sessions, admin_audit_log, admin_users, reports, communities, community_members, app_settings
     RESTART IDENTITY CASCADE`);
  await seedCtx.pool.query('UPDATE feature_flags SET enabled=FALSE, updated_by=NULL');
  await seedCtx.pool.end();

  ctx = await createApp(BASE_ENV);
  const srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  ctx.srv = srv;
});

after(async () => {
  if (ctx) { ctx.srv.close(); await ctx.pool.end(); }
  if (ctx2) { ctx2.srv.close(); await ctx2.pool.end(); }
});
let ctx2;

// ---------------------------------------------------------------------------
test('admin panel is served and admin API is isolated from normal users', async () => {
  const page = await R('GET', '/admin/');
  assert.equal(page.status, 200);
  assert.match(page.data, /SOCIA ADMIN/);
  assert.ok((await R('GET', '/admin/admin.js')).status === 200);
  assert.ok((await R('GET', '/admin/manifest.webmanifest')).status === 200);

  const unauth = await R('GET', '/api/admin/auth/me');
  assert.equal(unauth.status, 401);
  assert.deepEqual(unauth.data, { error: 'unauthorized' });
  assert.equal((await R('GET', '/api/admin/stats')).status, 401);
  assert.equal((await R('GET', '/api/admin/stats', { token: 'not-a-real-admin-session' })).status, 401);

  // A real normal-user JWT (signed with the same server JWT secret) must never open the admin API.
  const user = await registerUser('normal.user');
  assert.ok(user.token.split('.').length === 3);
  for (const [m, p] of [['GET', '/api/admin/auth/me'], ['GET', '/api/admin/stats'], ['GET', '/api/admin/users'], ['PUT', '/api/admin/settings']]) {
    const r = await R(m, p, { token: user.token, json: m === 'GET' ? undefined : {} });
    assert.equal(r.status, 401, m + ' ' + p + ' must reject a user JWT');
  }
  // And an admin token is not a user JWT: it must not open /api/me.
  const at = await ownerLogin();
  assert.equal(at.split('.').length, 1, 'admin sessions must be opaque tokens, not JWTs');
  assert.equal((await R('GET', '/api/me', { token: at })).status, 401);
});

test('owner bootstrap is idempotent and 2FA is pre-enabled', async () => {
  ctx.extra = await ctx.pool.query("SELECT count(*)::int n FROM admin_users WHERE role='owner'");
  assert.equal(ctx.extra.rows[0].n, 1);
  const again = await createApp(BASE_ENV); // simulates a server restart
  const owners = await again.pool.query("SELECT count(*)::int n FROM admin_users WHERE role='owner'");
  assert.equal(owners.rows[0].n, 1);
  await again.pool.end();
  const row = (await ctx.pool.query("SELECT * FROM admin_users WHERE role='owner'")).rows[0];
  assert.equal(row.totp_enabled, true);
  assert.ok(row.password_hash.startsWith('$2'), 'password must be bcrypt-hashed');
  assert.notEqual(row.password_hash, OWNER_PASSWORD);
});

test('owner login: wrong password, 2FA challenge, invalid and valid codes, hashed sessions', async () => {
  const wrong = await loginAdmin(base, OWNER_USERNAME, 'definitely-wrong-password');
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.data, { error: 'invalid login' });

  const first = await loginAdmin(base, OWNER_USERNAME, OWNER_PASSWORD);
  assert.equal(first.status, 200);
  assert.equal(first.data.twofa, true);
  assert.ok(first.data.challenge);
  assert.equal(first.data.token, undefined, 'no session token before 2FA');
  assert.equal(first.data.admin, undefined, 'no admin profile before 2FA');

  const badCode = await R('POST', '/api/admin/auth/2fa', { json: { challenge: first.data.challenge, code: '111111' } });
  assert.equal(badCode.status, 401);
  assert.deepEqual(badCode.data, { error: 'invalid_code' });

  const forged = await R('POST', '/api/admin/auth/2fa', { json: { challenge: first.data.challenge.slice(0, -2) + 'xx', code: '123456' } });
  assert.equal(forged.status, 401);
  assert.deepEqual(forged.data, { error: 'invalid_challenge' });

  const ok = await R('POST', '/api/admin/auth/2fa', { json: { challenge: first.data.challenge, code: totpCode(OWNER_TOTP) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const token = ok.data.token;
  assert.ok(token && token.length >= 40);
  assert.equal(ok.data.admin.role, 'owner');
  assert.equal(ok.data.admin.is_owner, true);
  assert.equal(ok.data.admin.permissions.length, 17);
  assert.equal(ok.data.admin.password_hash, undefined);
  assert.equal(ok.data.admin.totp_secret, undefined);

  const me = await R('GET', '/api/admin/auth/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.data.admin.username, OWNER_USERNAME);
  assert.equal(me.data.all_permissions.length, 17);
  assert.deepEqual([...me.data.roles].sort(), ['admin', 'analyst', 'moderator', 'owner', 'support']);

  // The raw session token must never be stored in the database.
  const sess = await ctx.pool.query('SELECT token_hash, ip, user_agent FROM admin_sessions ORDER BY id DESC LIMIT 1');
  assert.equal(sess.rows[0].token_hash, sha(token));
  assert.notEqual(sess.rows[0].token_hash, token);

  // Failed logins and successful 2FA logins are audited.
  const audit = await ctx.pool.query("SELECT action FROM admin_audit_log WHERE action IN ('auth.login_failed','auth.login','auth.2fa_failed')");
  const actions = new Set(audit.rows.map(r => r.action));
  assert.ok(actions.has('auth.login_failed') && actions.has('auth.2fa_failed') && actions.has('auth.login'));
});

test('admin lockout after 5 failed 2FA attempts', async () => {
  const owner = await ownerLogin();
  const locked = await makeAdmin(owner, 'lock.test', 'support');
  const t = await loginPlain('lock.test');
  const { secret } = await enable2fa(t);
  const ch = await loginAdmin(base, 'lock.test', TEST_PASSWORD);
  assert.equal(ch.data.twofa, true);
  for (let i = 0; i < 5; i++) {
    const r = await R('POST', '/api/admin/auth/2fa', { json: { challenge: ch.data.challenge, code: '000000' } });
    assert.equal(r.status, 401, 'attempt ' + (i + 1));
  }
  const blocked = await R('POST', '/api/admin/auth/2fa', { json: { challenge: ch.data.challenge, code: totpCode(secret) } });
  assert.equal(blocked.status, 423);
  assert.deepEqual(blocked.data, { error: 'account_locked' });
  const loginBlocked = await loginAdmin(base, 'lock.test', TEST_PASSWORD);
  assert.equal(loginBlocked.status, 423);
  // cleanup: unlock and delete the disposable admin
  const row = (await ctx.pool.query("SELECT id FROM admin_users WHERE username='lock.test'")).rows[0];
  await ctx.pool.query('UPDATE admin_users SET locked_until=NULL, failed_logins=0 WHERE id=$1', [row.id]);
  assert.equal((await R('DELETE', '/api/admin/admins/' + row.id, { token: owner })).status, 200);
  assert.ok(locked.id);
});

test('only the owner can manage admins; self-protection rules hold', async () => {
  const owner = await ownerLogin();
  const dup = await R('POST', '/api/admin/admins', { token: owner, json: { username: 'dup.admin', password: TEST_PASSWORD, role: 'moderator' } });
  assert.equal(dup.status, 201);
  assert.equal((await R('POST', '/api/admin/admins', { token: owner, json: { username: 'dup.admin', password: TEST_PASSWORD, role: 'moderator' } })).status, 409);
  assert.equal((await R('POST', '/api/admin/admins', { token: owner, json: { username: 'weak.admin', password: 'short', role: 'moderator' } })).status, 400);
  assert.equal((await R('POST', '/api/admin/admins', { token: owner, json: { username: 'Bad Name!', password: TEST_PASSWORD, role: 'moderator' } })).status, 400);
  // role defaults: moderator gets its limited set, never all perms
  const mod = (await ctx.pool.query("SELECT * FROM admin_users WHERE username='dup.admin'")).rows[0];
  for (const p of ['users.delete', 'users.manage', 'admins.manage', 'admins.view', 'settings.manage', 'settings.view', 'audit.view', 'economy.view', 'economy.manage']) {
    assert.ok(!mod.permissions.includes(p), 'moderator must not have ' + p);
  }
  // owner cannot demote/disable/delete itself
  const ownerRow = (await ctx.pool.query("SELECT id FROM admin_users WHERE role='owner'")).rows[0];
  assert.equal((await R('PATCH', '/api/admin/admins/' + ownerRow.id, { token: owner, json: { is_active: false } })).status, 400);
  assert.equal((await R('PATCH', '/api/admin/admins/' + ownerRow.id, { token: owner, json: { role: 'admin' } })).status, 400);
  assert.equal((await R('DELETE', '/api/admin/admins/' + ownerRow.id, { token: owner })).status, 400);

  // an 'admin' role exists with broad-but-not-owner permissions and still cannot manage admins/settings/economy/delete users
  const full = await makeAdmin(owner, 'second.admin', 'admin');
  assert.ok(full.permissions.includes('users.manage'));
  for (const p of ['users.delete', 'admins.manage', 'settings.manage', 'economy.manage']) assert.ok(!full.permissions.includes(p));
  const adminTok = await loginPlain('second.admin');
  assert.equal((await R('GET', '/api/admin/admins', { token: adminTok })).status, 200, 'admin role may view admins (admins.view) but not manage them');
  assert.equal((await R('POST', '/api/admin/admins', { token: adminTok, json: { username: 'sneaky', password: TEST_PASSWORD, role: 'owner' } })).status, 403);
  assert.equal((await R('PUT', '/api/admin/settings', { token: adminTok, json: { registration_open: false } })).status, 403);
  assert.equal((await R('GET', '/api/admin/audit', { token: adminTok })).status, 200, 'admin role has audit.view (read-only)');
  assert.equal((await R('GET', '/api/admin/admins', { token: owner })).status, 200);
  const list = await R('GET', '/api/admin/admins', { token: owner });
  assert.ok(!JSON.stringify(list.data).includes('password_hash'));
  assert.ok(!JSON.stringify(list.data).includes('totp_secret'));
  assert.ok(!JSON.stringify(list.data).includes('backup_codes'));
  // delete the admin-role account (allowed: target is not owner and actor is not target)
  assert.equal((await R('DELETE', '/api/admin/admins/' + full.id, { token: owner })).status, 200);
});

test('2FA enrolment for a new admin and single-use backup codes', async () => {
  const owner = await ownerLogin();
  const a = await makeAdmin(owner, 'twofa.mod', 'moderator');
  const t = await loginPlain('twofa.mod');
  const { secret, backup } = await enable2fa(t);
  const fresh = (await ctx.pool.query('SELECT totp_enabled, totp_secret, totp_pending_secret FROM admin_users WHERE id=$1', [a.id])).rows[0];
  assert.equal(fresh.totp_enabled, true);
  assert.ok(fresh.totp_secret);
  assert.equal(fresh.totp_pending_secret, null);

  // password alone now only yields a challenge
  const first = await loginAdmin(base, 'twofa.mod', TEST_PASSWORD);
  assert.equal(first.data.twofa, true);
  assert.equal(first.data.token, undefined);

  // a backup code works once, then is rejected
  const b1 = await R('POST', '/api/admin/auth/2fa', { json: { challenge: first.data.challenge, code: backup[0] } });
  assert.equal(b1.status, 200, JSON.stringify(b1.data));
  const again = await loginAdmin(base, 'twofa.mod', TEST_PASSWORD);
  const b1reuse = await R('POST', '/api/admin/auth/2fa', { json: { challenge: again.data.challenge, code: backup[0] } });
  assert.equal(b1reuse.status, 401);
  assert.deepEqual(b1reuse.data, { error: 'invalid_code' });
  // remaining TOTP still works
  const b2 = await R('POST', '/api/admin/auth/2fa', { json: { challenge: again.data.challenge, code: totpCode(secret) } });
  assert.equal(b2.status, 200);
  assert.equal((await ctx.pool.query('SELECT id FROM admin_users WHERE username=$1', ['twofa.mod'])).rows.length, 1);
});

test('moderator permission matrix is enforced on the server (403 + required permission)', async () => {
  const owner = await ownerLogin();
  const mod = await makeAdmin(owner, 'perm.mod', 'moderator');
  const t = await loginPlain('perm.mod');
  // allowed read/moderation endpoints
  for (const p of ['/api/admin/stats', '/api/admin/users', '/api/admin/posts', '/api/admin/comments', '/api/admin/stories', '/api/admin/reports', '/api/admin/communities']) {
    const r = await R('GET', p, { token: t });
    assert.equal(r.status, 200, p + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  }
  // forbidden endpoints return 403 with the missing permission name
  const forbidden = [
    ['POST', '/api/admin/users/1/status', { status: 'banned' }, 'users.manage'],
    ['DELETE', '/api/admin/users/1', {}, 'users.delete'],
    ['GET', '/api/admin/admins', null, 'admins.view'],
    ['POST', '/api/admin/admins', { username: 'x.y.z', password: TEST_PASSWORD }, 'admins.manage'],
    ['GET', '/api/admin/settings', null, 'settings.view'],
    ['PUT', '/api/admin/settings', { registration_open: false }, 'settings.manage'],
    ['GET', '/api/admin/audit', null, 'audit.view'],
    ['GET', '/api/admin/economy/overview', null, 'economy.view'],
    ['PUT', '/api/admin/economy/flags/vip_subscriptions', { enabled: true }, 'economy.manage'],
    ['POST', '/api/admin/communities', { slug: 'nope-comm', name: 'Nope' }, 'communities.manage'],
    ['PATCH', '/api/admin/communities/1', { name: 'Nope' }, 'communities.manage'],
    ['DELETE', '/api/admin/communities/1', {}, 'communities.manage'],
  ];
  for (const [m, p, json, perm] of forbidden) {
    const r = await R(m, p, { token: t, json: json === null ? undefined : json });
    assert.equal(r.status, 403, m + ' ' + p + ' should be 403 but was ' + r.status);
    assert.equal(r.data.required, perm, m + ' ' + p);
  }
  // granting a custom permission takes effect immediately on the server
  const patched = await R('PATCH', '/api/admin/admins/' + mod.id, { token: owner, json: { permissions: ['dashboard.view', 'settings.view', 'settings.manage'] } });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal((await R('GET', '/api/admin/settings', { token: t })).status, 200);
  assert.equal((await R('GET', '/api/admin/users', { token: t })).status, 403, 'removed permission must be refused live');
  assert.equal((await R('GET', '/api/admin/admins', { token: t })).status, 403);
});

test('moderator can moderate content and resolve reports; every action is audited', async () => {
  const owner = await ownerLogin();
  const mod = await makeAdmin(owner, 'content.mod', 'moderator');
  const modTok = await loginPlain('content.mod');
  const author = await registerUser('post.author');

  // author creates a text post, a comment on it, and reports the post
  const fd = new FormData();
  fd.append('caption', 'منشور للاختبار #test');
  fd.append('kind', 'text');
  const up = await R('POST', '/api/posts', { token: author.token, form: fd });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const postId = up.data.id;

  const cm = await R('POST', `/api/posts/${postId}/comments`, { token: author.token, json: { body: 'تعليق للاختبار' } });
  assert.equal(cm.status, 201, JSON.stringify(cm.data));
  const commentId = cm.data.id || (cm.data.comment && cm.data.comment.id);
  assert.ok(commentId, 'comment id expected');

  const rep = await R('POST', '/api/reports', { token: author.token, json: { target_type: 'post', target_id: postId, reason: 'inappropriate' } });
  assert.equal(rep.status, 201, JSON.stringify(rep.data));
  assert.equal((await R('POST', '/api/reports', { json: { target_type: 'post', target_id: postId, reason: 'x' } })).status, 401);
  assert.equal((await R('POST', '/api/reports', { token: author.token, json: { target_type: 'post', target_id: 'missing-post', reason: 'x' } })).status, 404);

  const reports = await R('GET', '/api/admin/reports?status=open', { token: modTok });
  assert.equal(reports.status, 200);
  assert.ok(reports.data.rows.some(r => r.id === rep.data.id && r.target_id === postId && r.reporter_username === 'post.author'));

  const resolve = await R('PATCH', '/api/admin/reports/' + rep.data.id, { token: modTok, json: { status: 'resolved', resolution_note: 'تمت المراجعة' } });
  assert.equal(resolve.status, 200, JSON.stringify(resolve.data));
  assert.equal((await R('PATCH', '/api/admin/reports/' + rep.data.id, { token: modTok, json: { status: 'bogus' } })).status, 400);

  const posts = await R('GET', '/api/admin/posts?q=post.author', { token: modTok });
  assert.ok(posts.data.rows.some(p => p.id === postId));
  assert.equal((await R('DELETE', '/api/admin/comments/' + commentId, { token: modTok, json: {} })).status, 200, 'comment deleted first (deleting the post cascades comments)');
  assert.equal((await R('DELETE', '/api/admin/comments/' + commentId, { token: modTok })).status, 404);
  assert.equal((await R('DELETE', '/api/admin/posts/' + postId, { token: modTok, json: { reason: 'spam' } })).status, 200);
  assert.equal((await R('DELETE', '/api/admin/posts/' + postId, { token: modTok })).status, 404);

  const audit = await R('GET', '/api/admin/audit?action=post.delete', { token: owner });
  assert.equal(audit.status, 200);
  assert.ok(audit.data.rows.some(r => r.action === 'post.delete' && r.actor_username === 'content.mod' && r.target_id === String(postId)));
  const reportAudit = await R('GET', '/api/admin/audit?action=report.', { token: owner });
  assert.ok(reportAudit.data.rows.some(r => r.action === 'report.resolved'));
});

test('user moderation: ban/disable blocks sessions, founder is protected, delete removes account', async () => {
  const owner = await ownerLogin();
  const victim = await registerUser('victim.user');
  const disposable = await registerUser('disposable.user');

  // founder row is protected from status change and deletion
  const fh = await ctx.pool.query("INSERT INTO users(username,display_name,password_hash,is_founder) VALUES('founder.test','Founder','x',true) RETURNING id");
  const founderId = fh.rows[0].id;
  assert.equal((await R('POST', `/api/admin/users/${founderId}/status`, { token: owner, json: { status: 'banned' } })).status, 403);
  assert.equal((await R('POST', `/api/admin/users/${founderId}/status`, { token: owner, json: { status: 'banned' } })).data.error, 'protected_account');
  assert.equal((await R('DELETE', '/api/admin/users/' + founderId, { token: owner, json: { reason: 'x' } })).status, 403);
  assert.equal((await ctx.pool.query('SELECT id FROM users WHERE id=$1', [founderId])).rows.length, 1);
  // founder can still be listed as founder
  const list = await R('GET', '/api/admin/users?q=victim', { token: owner });
  assert.equal(list.status, 200);
  assert.ok(list.data.rows.some(u => u.username === 'victim.user'));

  // ban a user: existing tokens stop working and login is refused
  const ban = await R('POST', `/api/admin/users/${victim.id}/status`, { token: owner, json: { status: 'banned', reason: 'اختبار' } });
  assert.equal(ban.status, 200, JSON.stringify(ban.data));
  // Banning bumps token_version, so existing sessions are revoked (401) while login explains the ban (403).
  const me = await R('GET', '/api/me', { token: victim.token });
  assert.equal(me.status, 401);
  assert.deepEqual(me.data, { error: 'session_expired' });
  const login = await R('POST', '/api/auth/login', { json: { username: 'victim.user', password: TEST_PASSWORD } });
  assert.equal(login.status, 403);
  assert.deepEqual(login.data, { error: 'account_banned' });
  // Re-activation requires a fresh sign-in; the revoked token must stay invalid.
  assert.equal((await R('POST', `/api/admin/users/${victim.id}/status`, { token: owner, json: { status: 'active' } })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: victim.token })).status, 401);
  const relogin = await R('POST', '/api/auth/login', { json: { username: 'victim.user', password: TEST_PASSWORD } });
  assert.equal(relogin.status, 200, JSON.stringify(relogin.data));
  assert.equal((await R('GET', '/api/me', { token: relogin.data.token })).status, 200);
  // invalid status rejected
  assert.equal((await R('POST', `/api/admin/users/${victim.id}/status`, { token: owner, json: { status: 'nope' } })).status, 400);

  // delete a disposable account
  assert.equal((await R('DELETE', '/api/admin/users/' + disposable.id, { token: owner, json: { reason: 'test cleanup' } })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: disposable.token })).status, 401);
  assert.equal((await R('DELETE', '/api/admin/users/' + disposable.id, { token: owner })).status, 404);
});

test('communities CRUD via the admin panel', async () => {
  const owner = await ownerLogin();
  const c = await R('POST', '/api/admin/communities', { token: owner, json: { slug: 'socia-test', name: 'مجتمع تجريبي', description: 'وصف', kind: 'group', visibility: 'public' } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  assert.equal((await R('POST', '/api/admin/communities', { token: owner, json: { slug: 'socia-test', name: 'مكرر' } })).status, 409);
  assert.equal((await R('POST', '/api/admin/communities', { token: owner, json: { slug: 'x', name: 'قصير' } })).status, 400);
  assert.equal((await R('POST', '/api/admin/communities', { token: owner, json: { slug: 'no-name', name: '  ' } })).status, 400);
  const p = await R('PATCH', '/api/admin/communities/' + c.data.id, { token: owner, json: { name: 'اسم محدث', visibility: 'private', is_active: false } });
  assert.equal(p.status, 200);
  assert.equal(p.data.name, 'اسم محدث');
  assert.equal(p.data.visibility, 'private');
  assert.equal(p.data.is_active, false);
  const list = await R('GET', '/api/admin/communities', { token: owner });
  assert.ok(list.data.rows.some(x => x.slug === 'socia-test'));
  assert.equal((await R('DELETE', '/api/admin/communities/' + c.data.id, { token: owner })).status, 200);
  assert.equal((await R('DELETE', '/api/admin/communities/' + c.data.id, { token: owner })).status, 404);
});

test('app settings: validation, registration lock, and public defaults', async () => {
  const owner = await ownerLogin();
  const g = await R('GET', '/api/admin/settings', { token: owner });
  assert.equal(g.status, 200);
  assert.equal(g.data.settings.registration_open, true);
  assert.equal(g.data.settings.default_language, 'ar');

  assert.equal((await R('PUT', '/api/admin/settings', { token: owner, json: { not_a_setting: true } })).status, 400);
  assert.equal((await R('PUT', '/api/admin/settings', { token: owner, json: { registration_open: 'yes' } })).status, 400);
  assert.equal((await R('PUT', '/api/admin/settings', { token: owner, json: { default_language: 'fr' } })).status, 400);

  const closed = await R('PUT', '/api/admin/settings', { token: owner, json: { registration_open: false, default_language: 'en', default_is_private: true } });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  const pub = await R('GET', '/api/public-settings');
  assert.equal(pub.data.registration_open, false);
  assert.equal(pub.data.default_language, 'en');
  const reg = await R('POST', '/api/auth/register', { json: { username: 'blocked.user', password: TEST_PASSWORD } });
  assert.equal(reg.status, 403);
  assert.deepEqual(reg.data, { error: 'registration_closed' });
  // default_is_private now applies to new accounts
  const reopen = await R('PUT', '/api/admin/settings', { token: owner, json: { registration_open: true, default_language: 'ar' } });
  assert.equal(reopen.status, 200);
  const created = await registerUser('private.by.default');
  const me = await R('GET', '/api/me', { token: created.token });
  assert.equal(me.data.is_private, true);
  await R('PUT', '/api/admin/settings', { token: owner, json: { default_is_private: false } });
});

test('admin session lifecycle: logout, revoke-sessions, disable revokes, expired sessions rejected', async () => {
  const owner = await ownerLogin();

  // logout revokes only the current session
  const s1 = await ownerLogin();
  const s2 = await ownerLogin();
  assert.equal((await R('POST', '/api/admin/auth/logout', { token: s1, json: {} })).status, 200);
  assert.equal((await R('GET', '/api/admin/auth/me', { token: s1 })).status, 401);
  assert.equal((await R('GET', '/api/admin/auth/me', { token: s2 })).status, 200);

  // expired sessions are rejected even if not revoked
  const row = (await ctx.pool.query('SELECT id FROM admin_sessions WHERE token_hash=$1', [sha(s2)])).rows[0];
  await ctx.pool.query("UPDATE admin_sessions SET expires_at=now() - interval '1 minute' WHERE id=$1", [row.id]);
  assert.equal((await R('GET', '/api/admin/auth/me', { token: s2 })).status, 401);

  // revoke-sessions logs out the target's other sessions
  const helper = await makeAdmin(owner, 'session.mod', 'moderator');
  const a = await loginPlain('session.mod');
  const b = await loginPlain('session.mod');
  assert.equal((await R('POST', `/api/admin/admins/${helper.id}/revoke-sessions`, { token: owner, json: {} })).status, 200);
  assert.equal((await R('GET', '/api/admin/stats', { token: a })).status, 401);
  assert.equal((await R('GET', '/api/admin/stats', { token: b })).status, 401);
  // disabling an account revokes its sessions and blocks login
  const c = await loginPlain('session.mod');
  await R('PATCH', '/api/admin/admins/' + helper.id, { token: owner, json: { is_active: false } });
  assert.equal((await R('GET', '/api/admin/stats', { token: c })).status, 401);
  const login = await loginAdmin(base, 'session.mod', TEST_PASSWORD);
  assert.equal(login.status, 403);
  assert.deepEqual(login.data, { error: 'account_disabled' });
  // re-enable → login works again
  await R('PATCH', '/api/admin/admins/' + helper.id, { token: owner, json: { is_active: true } });
  assert.ok(await loginPlain('session.mod'));
});

test('admin password change requires the current password and revokes other sessions', async () => {
  const owner = await ownerLogin();
  const a = await makeAdmin(owner, 'pass.mod', 'support');
  const t1 = await loginPlain('pass.mod');
  await loginPlain('pass.mod');
  const NEW_PASS = crypto.randomBytes(14).toString('base64url');

  assert.equal((await R('POST', '/api/admin/auth/password', { token: t1, json: { current_password: 'wrong', new_password: NEW_PASS } })).status, 401);
  assert.equal((await R('POST', '/api/admin/auth/password', { token: t1, json: { current_password: TEST_PASSWORD, new_password: 'short' } })).status, 400);
  const ok = await R('POST', '/api/admin/auth/password', { token: t1, json: { current_password: TEST_PASSWORD, new_password: NEW_PASS } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await R('GET', '/api/admin/auth/me', { token: t1 })).status, 200, 'current session stays valid');
  assert.equal((await loginAdmin(base, 'pass.mod', TEST_PASSWORD)).status, 401, 'old password refused');
  assert.ok(await loginPlain('pass.mod', NEW_PASS));
  assert.equal((await R('DELETE', '/api/admin/admins/' + a.id, { token: owner })).status, 200);
});

test('economy is fully locked by default: coming_soon only, no payments, flag writes refused', async () => {
  const owner = await ownerLogin();
  const pub = await R('GET', '/api/features');
  assert.equal(pub.status, 200);
  assert.equal(pub.data.economy, false);
  assert.ok(pub.data.plans.length >= 3);
  for (const p of pub.data.plans) assert.equal(p.coming_soon, true);
  for (const [k, v] of Object.entries(pub.data.flags)) assert.equal(v, false, k);
  assert.ok(pub.data.plans.some(p => p.tier === 'vip') && pub.data.plans.some(p => p.tier === 'pro') && pub.data.plans.some(p => p.tier === 'business'));

  const ov = await R('GET', '/api/admin/economy/overview', { token: owner });
  assert.equal(ov.status, 200, JSON.stringify(ov.data));
  assert.equal(ov.data.master_enabled, false);
  assert.equal(ov.data.locked, true);
  assert.equal(ov.data.flags.length, 9);
  for (const f of ov.data.flags) { assert.equal(f.enabled, false); assert.equal(f.effective, false); }
  assert.equal(ov.data.counts.subscriptions, 0);
  assert.equal(ov.data.counts.wallets, 0);
  assert.equal(ov.data.counts.wallet_transactions, 0);
  assert.equal(ov.data.counts.promotions, 0);
  assert.equal(ov.data.revenue_total_cents, 0);
  assert.ok(ov.data.plans.length >= 3 && ov.data.gifts.length >= 3);

  // the owner itself cannot enable a financial flag while ECONOMY_ENABLED is off
  const tryFlag = await R('PUT', '/api/admin/economy/flags/vip_subscriptions', { token: owner, json: { enabled: true, confirm: 'ENABLE ECONOMY' } });
  assert.equal(tryFlag.status, 403);
  assert.equal(tryFlag.data.error, 'economy_locked');
  assert.equal((await R('PUT', '/api/admin/economy/flags/unknown_flag', { token: owner, json: { enabled: true, confirm: 'ENABLE ECONOMY' } })).status, 404);
  const rows = (await ctx.pool.query('SELECT key, enabled FROM feature_flags WHERE enabled=TRUE')).rows;
  assert.equal(rows.length, 0, 'no financial flag may be enabled while the master switch is off');
  const audit = await R('GET', '/api/admin/audit?action=economy.flag_blocked', { token: owner });
  assert.ok(audit.data.rows.length >= 1);

  // no payment / wallet / subscription endpoints exist at all
  for (const p of ['/api/wallet', '/api/subscribe', '/api/plans/vip_monthly/checkout', '/api/payments']) {
    assert.equal((await R('GET', p, { token: owner })).status, 404, p);
  }
});

test('economy requires BOTH ECONOMY_ENABLED=true and explicit confirmation; locked again after reset', async () => {
  ctx2 = await createApp({ ...BASE_ENV, ECONOMY_ENABLED: 'true' });
  const srv2 = await listen(ctx2.app);
  base2 = `http://127.0.0.1:${srv2.address().port}`;
  ctx2.srv = srv2;
  const owner2 = await ownerLogin(base2);

  const locked = await loginAdmin(base, OWNER_USERNAME, OWNER_PASSWORD);
  assert.equal(locked.status, 200);
  const ok = await R('POST', '/api/admin/auth/2fa', { json: { challenge: locked.data.challenge, code: totpCode(OWNER_TOTP) } });
  assert.equal(ok.status, 200);

  // master on but no/wrong confirmation → still refused
  assert.equal((await R2('PUT', '/api/admin/economy/flags/vip_subscriptions', { token: owner2, json: { enabled: true } })).status, 400);
  assert.equal((await R2('PUT', '/api/admin/economy/flags/vip_subscriptions', { token: owner2, json: { enabled: true, confirm: 'yes' } })).status, 400);
  const on = await R2('PUT', '/api/admin/economy/flags/vip_subscriptions', { token: owner2, json: { enabled: true, confirm: 'ENABLE ECONOMY' } });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.enabled, true);

  const feat2 = await R2('GET', '/api/features');
  assert.equal(feat2.data.economy, true);
  assert.equal(feat2.data.flags.vip_subscriptions, true);
  assert.equal(feat2.data.flags.socia_wallet, false);
  const ov2 = await R2('GET', '/api/admin/economy/overview', { token: owner2 });
  assert.equal(ov2.data.master_enabled, true);
  assert.equal(ov2.data.locked, false);
  assert.equal(ov2.data.flags.find(f => f.key === 'vip_subscriptions').effective, true);
  // the default (locked) server still reports everything as coming soon because ITS master switch is off
  const featLocked = await R('GET', '/api/features');
  assert.equal(featLocked.data.economy, false);
  assert.equal(featLocked.data.flags.vip_subscriptions, false);

  // reset the flag, then close the secondary app
  const off = await R2('PUT', '/api/admin/economy/flags/vip_subscriptions', { token: owner2, json: { enabled: false, confirm: 'ENABLE ECONOMY' } });
  assert.equal(off.status, 200);
  ctx2.srv.close();
  await ctx2.pool.end();
  ctx2 = null;
  base2 = null;
  const flags = (await ctx.pool.query('SELECT count(*)::int n FROM feature_flags WHERE enabled=TRUE')).rows[0].n;
  assert.equal(flags, 0);
});

test('audit log is read-only via the API and records admin activity', async () => {
  const owner = await ownerLogin();
  const log = await R('GET', '/api/admin/audit?limit=200', { token: owner });
  assert.equal(log.status, 200);
  assert.ok(log.data.total >= 10);
  const actions = new Set(log.data.rows.map(r => r.action));
  for (const a of ['auth.login', 'admin.create', 'user.delete', 'settings.update', 'community.create']) {
    assert.ok(actions.has(a), 'audit should contain ' + a);
  }
  assert.equal((await R('DELETE', '/api/admin/audit', { token: owner })).status, 404);
  assert.equal((await R('PUT', '/api/admin/audit/1', { token: owner, json: { action: 'x' } })).status, 404);
});
