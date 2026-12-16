'use strict';
// Integration tests for WISAL backend. Requires a disposable PostgreSQL database:
//   DATABASE_URL=postgres://ubuntu@127.0.0.1:55432/wisal_test npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
// Test-only credentials are generated per run; nothing here is a real account password.
const TEST_PASSWORD = crypto.randomBytes(12).toString('base64url');
const FOUNDER_TEST_PASSWORD = crypto.randomBytes(12).toString('base64url');
const TEST_JWT_SECRET = crypto.randomBytes(24).toString('hex');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const BASE_ENV = {
  DATABASE_URL: DB_URL,
  JWT_SECRET: TEST_JWT_SECRET,
  STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0',
  NODE_ENV: 'test',
  APP_ORIGINS: 'https://app.example',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wisal-uploads-')),
  RATE_LIMIT_LOGIN: '50',
  RATE_LIMIT_REGISTER: '50',
  RATE_LIMIT_API: '100000',
  RATE_LIMIT_WRITE: '100000',
};

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32306d703431', 'hex');

let ctx, base, ctx2, base2;
const { createApp } = require('../src/server');

function listen(app) {
  return new Promise(resolve => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function req(urlBase, method, p, { token, json, form, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (raw !== undefined) body = raw;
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

async function registerUser(username, password = TEST_PASSWORD, display_name) {
  const r = await R('POST', '/api/auth/register', { json: { username, password, display_name } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

before(async () => {
  ctx = await createApp(BASE_ENV);
  const srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  ctx.srv = srv;
  // clean slate for the disposable test database only
  await ctx.pool.query('TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views, messages, media_files RESTART IDENTITY CASCADE');
  const hash = await bcrypt.hash(FOUNDER_TEST_PASSWORD, 10);
  const f = await ctx.pool.query(
    "INSERT INTO users(username,display_name,password_hash,is_founder,bio) VALUES('wasal01','ابو تيم',$1,true,'مؤسس وصال') RETURNING id", [hash]);
  ctx.founderId = f.rows[0].id;
});

after(async () => {
  if (ctx) { ctx.srv.close(); await ctx.pool.end(); }
  if (ctx2) { ctx2.srv.close(); await ctx2.pool.end(); }
});

test('health endpoint', async () => {
  const r = await R('GET', '/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, service: 'wisal-backend' });
});

test('security headers present and X-Powered-By removed', async () => {
  const r = await R('GET', '/');
  assert.equal(r.status, 200);
  const csp = r.headers.get('content-security-policy');
  assert.ok(csp && csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'"), csp);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.ok(r.headers.get('referrer-policy'));
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
});

test('CORS: open wildcard removed, only configured origins allowed', async () => {
  const evil = await R('GET', '/api/posts', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const pre = await R('OPTIONS', '/api/posts', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const good = await R('GET', '/api/posts', { headers: { Origin: 'https://app.example' } });
  assert.equal(good.headers.get('access-control-allow-origin'), 'https://app.example');
});

test('founder password-less endpoint is removed (server + frontend)', async () => {
  const r = await R('POST', '/api/auth/founder', { json: { username: 'wasal01' } });
  assert.equal(r.status, 404);
  assert.deepEqual(r.data, { error: 'not_found' });
  const html = (await R('GET', '/')).data;
  assert.ok(!html.includes('auth/founder'), 'frontend must not reference the founder endpoint');
  assert.ok(!/wasal01'\s*&&\s*!p/.test(html), 'frontend must always require a password');
});

test('founder account requires its password like any other account', async () => {
  const empty = await R('POST', '/api/auth/login', { json: { username: 'wasal01', password: '' } });
  assert.equal(empty.status, 401);
  const wrong = await R('POST', '/api/auth/login', { json: { username: 'wasal01', password: 'nope' } });
  assert.equal(wrong.status, 401);
  const ok = await R('POST', '/api/auth/login', { json: { username: 'wasal01', password: FOUNDER_TEST_PASSWORD } });
  assert.equal(ok.status, 200);
  assert.ok(ok.data.token);
  assert.equal(ok.data.user.is_founder, true);
});

test('registration validation and duplicate usernames', async () => {
  assert.equal((await R('POST', '/api/auth/register', { json: { username: 'a', password: TEST_PASSWORD } })).status, 400);
  assert.equal((await R('POST', '/api/auth/register', { json: { username: 'valid_user', password: '123' } })).status, 400);
  const ok = await R('POST', '/api/auth/register', { json: { username: 'valid_user', password: TEST_PASSWORD, display_name: 'مستخدم' } });
  assert.equal(ok.status, 200);
  const dup = await R('POST', '/api/auth/register', { json: { username: 'valid_user', password: TEST_PASSWORD } });
  assert.equal(dup.status, 409);
});

test('errors do not leak stack traces or filesystem paths', async () => {
  const bad = await R('POST', '/api/auth/login', { headers: { 'Content-Type': 'application/json' }, raw: '{bad json' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.data, { error: 'invalid_json' });
  const s = JSON.stringify(bad.data) + bad.data;
  assert.ok(!/at |node_modules|\/app\//.test(s));

  const nf = await R('GET', '/api/does-not-exist');
  assert.equal(nf.status, 404);
  assert.deepEqual(nf.data, { error: 'not_found' });

  const page = await R('GET', '/does-not-exist-page');
  assert.equal(page.status, 404);
  assert.equal(typeof page.data, 'string');
  assert.ok(!page.data.includes('/app') && !page.data.includes('stack'));

  const media = await R('GET', '/media/0123456789abcdef0123456789abcdef');
  assert.equal(media.status, 404);
  assert.deepEqual(media.data, { error: 'not_found' });
  assert.ok(!JSON.stringify(media.data).includes('uploads'));
});

test('media route blocks path traversal', async () => {
  for (const p of ['/media/..%2f..%2fetc%2fpasswd', '/media/%2e%2e%2fpackage.json', '/media/..%5cpackage.json', '/media/a.b.c']) {
    const r = await R('GET', p);
    assert.equal(r.status, 404, p + ' -> ' + r.status);
    assert.ok(!String(r.data).includes('root:'), 'must never return a system file');
  }
});

test('auth is required for write endpoints', async () => {
  assert.equal((await R('POST', '/api/posts')).status, 401);
  assert.equal((await R('GET', '/api/me')).status, 401);
  assert.equal((await R('GET', '/api/me', { token: 'bogus.token.value' })).status, 401);
  assert.equal((await R('POST', '/api/messages', { json: { to_id: 1, body: 'hi' } })).status, 401);
  assert.equal((await R('POST', '/api/stories/s1/view')).status, 401);
});

test('uploaded media is stored durably in Postgres and survives an app restart', async () => {
  const a = await registerUser('alice');
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'photo.png');
  fd.append('caption', 'first real photo #wisal');
  fd.append('kind', 'photo');
  const up = await R('POST', '/api/posts', { token: a.token, form: fd });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal(up.data.kind, 'photo');
  assert.match(up.data.media_path, /^\/media\/[a-f0-9]{32}$/);

  // stored in media_files, not in the local ephemeral uploads folder
  const name = up.data.media_path.replace('/media/', '');
  const row = await ctx.pool.query('SELECT content_type, size FROM media_files WHERE name=$1', [name]);
  assert.equal(row.rows[0].content_type, 'image/png');
  assert.equal(Number(row.rows[0].size), PNG.length);
  assert.ok(!fs.existsSync(path.join(BASE_ENV.UPLOAD_DIR, name)));

  // served with correct headers + range support
  const g = await R('GET', up.data.media_path);
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('content-type'), 'image/png');
  assert.equal(g.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(g.data.equals(PNG));
  const part = await R('GET', up.data.media_path, { headers: { Range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-3/${PNG.length}`);
  assert.ok(part.data.equals(PNG.subarray(0, 4)));
  const badRange = await R('GET', up.data.media_path, { headers: { Range: 'bytes=999-1000' } });
  assert.equal(badRange.status, 416);

  // simulate a redeploy/restart: brand new app + pool, empty uploads dir
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisal-fresh-'));
  const ctxR = await createApp({ ...BASE_ENV, UPLOAD_DIR: freshDir });
  const srvR = await listen(ctxR.app);
  const baseR = `http://127.0.0.1:${srvR.address().port}`;
  const afterRestart = await req(baseR, 'GET', up.data.media_path);
  assert.equal(afterRestart.status, 200);
  assert.ok(afterRestart.data.equals(PNG));
  srvR.close(); await ctxR.pool.end();

  ctx.alice = a; ctx.postId = up.data.id; ctx.mediaPath = up.data.media_path;
});

test('uploads reject spoofed media types and accept videos', async () => {
  const fd = new FormData();
  fd.append('media', new Blob([Buffer.from('this is not an image at all')], { type: 'image/jpeg' }), 'evil.jpg');
  const bad = await R('POST', '/api/posts', { token: ctx.alice.token, form: fd });
  assert.equal(bad.status, 415);
  assert.deepEqual(bad.data, { error: 'unsupported_media_type' });

  const fv = new FormData();
  fv.append('media', new Blob([MP4], { type: 'video/mp4' }), 'clip.mp4');
  fv.append('kind', 'reel');
  const good = await R('POST', '/api/posts', { token: ctx.alice.token, form: fv });
  assert.equal(good.status, 201);
  assert.equal(good.data.kind, 'reel');
  const g = await R('GET', good.data.media_path);
  assert.equal(g.headers.get('content-type'), 'video/mp4');
});

test('avatar upload stores the image and updates the profile', async () => {
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'me.png');
  const r = await R('POST', '/api/me/avatar', { token: ctx.alice.token, form: fd });
  assert.equal(r.status, 200);
  assert.match(r.data.avatar_url, /^\/media\/[a-f0-9]{32}$/);
  assert.equal((await R('GET', r.data.avatar_url)).status, 200);
  const me = await R('GET', '/api/me', { token: ctx.alice.token });
  assert.equal(me.data.avatar_url, r.data.avatar_url);
});

test('likes, comments, follows create real counters and notifications', async () => {
  ctx.bob = await registerUser('bob');
  const post = ctx.postId;
  const like = await R('POST', `/api/posts/${post}/like`, { token: ctx.bob.token });
  assert.equal(like.status, 200);
  let posts = await R('GET', '/api/posts?limit=100', { token: ctx.bob.token });
  assert.equal(posts.data.find(p => p.id === post).likes, 1);
  assert.equal(posts.data.find(p => p.id === post).liked_by_me, true);
  const anonPosts = await R('GET', '/api/posts?limit=100');
  assert.equal(anonPosts.data.find(p => p.id === post).liked_by_me, false);
  let n = await R('GET', '/api/notifications', { token: ctx.alice.token });
  assert.equal(n.data.length, 1);
  assert.equal(n.data[0].type, 'like');
  assert.equal(n.data[0].actor_username, 'bob');

  await R('DELETE', `/api/posts/${post}/like`, { token: ctx.bob.token });
  posts = await R('GET', '/api/posts?limit=100');
  assert.equal(posts.data.find(p => p.id === post).likes, 0);
  n = await R('GET', '/api/notifications', { token: ctx.alice.token });
  assert.equal(n.data.filter(x => x.type === 'like').length, 0);

  const c = await R('POST', `/api/posts/${post}/comments`, { token: ctx.bob.token, json: { body: 'تعليق حقيقي' } });
  assert.equal(c.status, 201);
  assert.equal(c.data.username, 'bob');
  const list = await R('GET', `/api/posts/${post}/comments`);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].body, 'تعليق حقيقي');
  posts = await R('GET', '/api/posts?limit=100');
  assert.equal(posts.data.find(p => p.id === post).comments, 1);
  const bad = await R('POST', `/api/posts/${post}/comments`, { token: ctx.bob.token, json: { body: '   ' } });
  assert.equal(bad.status, 400);
  assert.equal((await R('POST', '/api/posts/missing-post/comments', { token: ctx.bob.token, json: { body: 'x' } })).status, 404);

  const bobId = ctx.bob.user.id;
  await R('POST', `/api/users/${bobId}/follow`, { token: ctx.alice.token });
  assert.equal((await R('POST', `/api/users/${ctx.alice.user.id}/follow`, { token: ctx.alice.token })).status, 400);
  const bn = await R('GET', '/api/notifications', { token: ctx.bob.token });
  assert.ok(bn.data.some(x => x.type === 'follow' && x.actor_username === 'alice'));
  const aliceProfile = await R('GET', '/api/users/alice');
  assert.equal(aliceProfile.data.following, 1);
  assert.equal(aliceProfile.data.posts, 2);
  const bobProfile = await R('GET', '/api/users/bob');
  assert.equal(bobProfile.data.followers, 1);
});

test('saves persist per user', async () => {
  const p = ctx.postId;
  assert.equal((await R('POST', `/api/posts/${p}/save`, { token: ctx.alice.token })).status, 200);
  let s = await R('GET', '/api/me/saves', { token: ctx.alice.token });
  assert.deepEqual(s.data, [p]);
  await R('DELETE', `/api/posts/${p}/save`, { token: ctx.alice.token });
  s = await R('GET', '/api/me/saves', { token: ctx.alice.token });
  assert.deepEqual(s.data, []);
});

test('stories: publish, view tracking, expiry filter', async () => {
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'story.png');
  const st = await R('POST', '/api/stories', { token: ctx.alice.token, form: fd });
  assert.equal(st.status, 201);
  const id = st.data.id;

  let list = await R('GET', '/api/stories', { token: ctx.bob.token });
  let mine = list.data.find(s => s.id === id);
  assert.equal(mine.viewed_by_me, false);
  assert.equal(mine.views, 0);

  const v = await R('POST', `/api/stories/${id}/view`, { token: ctx.bob.token });
  assert.equal(v.status, 200);
  assert.equal(v.data.views, 1);
  await R('POST', `/api/stories/${id}/view`, { token: ctx.bob.token }); // idempotent
  list = await R('GET', '/api/stories', { token: ctx.bob.token });
  mine = list.data.find(s => s.id === id);
  assert.equal(mine.viewed_by_me, true);
  assert.equal(mine.views, 1);
  const anon = await R('GET', '/api/stories');
  assert.equal(anon.data.find(s => s.id === id).viewed_by_me, false);

  // expired story is hidden and cannot be viewed
  await ctx.pool.query("UPDATE stories SET created_at = now() - interval '25 hours' WHERE id=$1", [id]);
  list = await R('GET', '/api/stories');
  assert.ok(!list.data.some(s => s.id === id));
  assert.equal((await R('POST', `/api/stories/${id}/view`, { token: ctx.bob.token })).status, 404);
});

test('messages: JSON and multipart sends, threads, conversation, notifications', async () => {
  const alice = ctx.alice, bob = ctx.bob;
  const m1 = await R('POST', '/api/messages', { token: alice.token, json: { to_id: bob.user.id, body: 'مرحبا' } });
  assert.equal(m1.status, 201);
  const fd = new FormData();
  fd.append('to_id', String(bob.user.id));
  fd.append('body', 'رسالة من نموذج');
  const m2 = await R('POST', '/api/messages', { token: alice.token, form: fd });
  assert.equal(m2.status, 201, JSON.stringify(m2.data));

  const threads = await R('GET', '/api/messages/threads', { token: bob.token });
  assert.equal(threads.status, 200);
  assert.equal(threads.data[0].username, 'alice');
  assert.equal(threads.data[0].last_body, 'رسالة من نموذج');

  const conv = await R('GET', `/api/messages?with=${alice.user.id}`, { token: bob.token });
  assert.equal(conv.data.length, 2);
  assert.equal(conv.data[0].body, 'مرحبا');

  const n = await R('GET', '/api/notifications', { token: bob.token });
  assert.ok(n.data.some(x => x.type === 'message' && x.actor_username === 'alice'));

  assert.equal((await R('POST', '/api/messages', { token: alice.token, json: { to_id: bob.user.id, body: '' } })).status, 400);
  assert.equal((await R('POST', '/api/messages', { token: alice.token, json: { to_id: 99999, body: 'hi' } })).status, 404);
  assert.equal((await R('GET', '/api/messages')).status, 401);
});

test('post edit/delete are owner-only and clean up unused media', async () => {
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'tmp.png');
  const up = await R('POST', '/api/posts', { token: ctx.alice.token, form: fd });
  const id = up.data.id, name = up.data.media_path.replace('/media/', '');
  assert.equal((await R('PATCH', `/api/posts/${id}`, { token: ctx.bob.token, json: { caption: 'hack' } })).status, 404);
  assert.equal((await R('DELETE', `/api/posts/${id}`, { token: ctx.bob.token })).status, 404);
  const ok = await R('PATCH', `/api/posts/${id}`, { token: ctx.alice.token, json: { caption: 'معدل' } });
  assert.equal(ok.data.caption, 'معدل');
  assert.equal((await R('DELETE', `/api/posts/${id}`, { token: ctx.alice.token })).status, 200);
  assert.equal((await R('GET', '/media/' + name)).status, 404);
  assert.equal((await ctx.pool.query('SELECT 1 FROM media_files WHERE name=$1', [name])).rowCount, 0);
});

test('login attempts are rate limited', async () => {
  ctx2 = await createApp({ ...BASE_ENV, RATE_LIMIT_LOGIN: '3', RATE_LIMIT_AUTH_WINDOW_MS: '60000' });
  const srv = await listen(ctx2.app);
  base2 = `http://127.0.0.1:${srv.address().port}`;
  ctx2.srv = srv;
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const r = await req(base2, 'POST', '/api/auth/login', { json: { username: 'alice', password: 'wrong-password' } });
    statuses.push(r.status);
    if (r.status === 429) assert.ok(Number(r.headers.get('retry-after')) > 0);
  }
  assert.deepEqual(statuses, [401, 401, 401, 429]);
});

test('large JSON bodies are rejected without crashing', async () => {
  const big = JSON.stringify({ username: 'x'.repeat(2 * 1024 * 1024), password: 'y' });
  const r = await R('POST', '/api/auth/login', { headers: { 'Content-Type': 'application/json' }, raw: big });
  assert.equal(r.status, 413);
  assert.deepEqual(r.data, { error: 'payload_too_large' });
});

test('production mode enforces a real JWT secret and sends HSTS', async () => {
  await assert.rejects(
    () => createApp({ ...BASE_ENV, NODE_ENV: 'production', JWT_SECRET: '' }),
    /JWT_SECRET must be set/);
  await assert.rejects(
    () => createApp({ ...BASE_ENV, NODE_ENV: 'production', JWT_SECRET: 'dev-only-change-me' }),
    /JWT_SECRET must be set/);
  const prod = await createApp({ ...BASE_ENV, NODE_ENV: 'production', JWT_SECRET: crypto.randomBytes(24).toString('hex') });
  const srv = await listen(prod.app);
  const b = `http://127.0.0.1:${srv.address().port}`;
  const r = await req(b, 'GET', '/');
  assert.ok(r.headers.get('strict-transport-security'), 'HSTS header expected');
  assert.ok(r.headers.get('content-security-policy').includes('upgrade-insecure-requests'));
  assert.equal(r.headers.get('x-powered-by'), null);
  srv.close(); await prod.pool.end();
});

// ================= High-priority fixes (privacy, usernames, uploads, sessions) =================

const uniq = prefix => prefix + crypto.randomBytes(3).toString('hex');
const authH = token => ({ Authorization: 'Bearer ' + token });
async function loginUser(username, password) {
  return R('POST', '/api/auth/login', { json: { username, password } });
}

test('usernames: stricter rules, case-insensitive uniqueness, legacy accounts untouched', async () => {
  const bad = ['bad user name', 'space name', '.leading', 'trailing_', 'two..dots', 'user/name', 'ab',
    'a'.repeat(31), 'user@mail', 'مستخدم تجريبي', '_start', 'bad-name'];
  for (const username of bad) {
    const r = await R('POST', '/api/auth/register', { json: { username, password: TEST_PASSWORD } });
    assert.equal(r.status, 400, username + ' should be rejected');
  }
  const arabic = await R('POST', '/api/auth/register', { json: { username: 'مستخدم_تجريبي', password: TEST_PASSWORD } });
  assert.equal(arabic.status, 200);

  const base = uniq('CaseMix');
  assert.equal((await R('POST', '/api/auth/register', { json: { username: base, password: TEST_PASSWORD } })).status, 200);
  assert.equal((await R('POST', '/api/auth/register', { json: { username: base.toLowerCase(), password: TEST_PASSWORD } })).status, 409);
  assert.equal((await R('POST', '/api/auth/register', { json: { username: base.toUpperCase(), password: TEST_PASSWORD } })).status, 409);
  const loginLower = await loginUser(base.toLowerCase(), TEST_PASSWORD);
  assert.equal(loginLower.status, 200);
  assert.equal(loginLower.data.user.username, base);
  // founder casing cannot be used to register an impostor account
  assert.equal((await R('POST', '/api/auth/register', { json: { username: 'Wasal01', password: TEST_PASSWORD } })).status, 409);
  const founderCaps = await loginUser('Wasal01', FOUNDER_TEST_PASSWORD);
  assert.equal(founderCaps.status, 200);
  assert.equal(founderCaps.data.user.username, 'wasal01');

  // Existing legacy account with a space: never renamed, still logs in regardless of typing case.
  const legacyUsername = 'legacy user';
  const legacyHash = await bcrypt.hash(TEST_PASSWORD, 10);
  const legacyIns = await ctx.pool.query(
    'INSERT INTO users(username,display_name,password_hash) VALUES($1,$2,$3) RETURNING id',
    [legacyUsername, 'حساب قديم', legacyHash]);
  const legacyLogin = await loginUser('Legacy User', TEST_PASSWORD);
  assert.equal(legacyLogin.status, 200);
  assert.equal(legacyLogin.data.user.username, legacyUsername);
  const row = await ctx.pool.query('SELECT username FROM users WHERE id=$1', [legacyIns.rows[0].id]);
  assert.equal(row.rows[0].username, legacyUsername);

  // Re-running the schema on boot never renames legacy accounts and never fails.
  const restarted = await createApp({ ...BASE_ENV });
  const still = await restarted.pool.query('SELECT username FROM users WHERE id=$1', [legacyIns.rows[0].id]);
  assert.equal(still.rows[0].username, legacyUsername);
  const log = await restarted.pool.query("SELECT to_regclass('users_username_lower_key') AS idx");
  assert.ok(log.rows[0].idx, 'case-insensitive unique index must exist when data has no duplicates');
  restarted.pool.end();

  // Database-level protection against case variants.
  await assert.rejects(
    ctx.pool.query("INSERT INTO users(username,display_name,password_hash) VALUES($1,'dup','x')", [base.toLowerCase()]),
    /duplicate key|unique/i);

  // Pure read-only audit helper reports conflicts without changing anything.
  const { auditUsernames } = require('../src/usernames');
  const report = auditUsernames([
    { id: 1, username: 'Wasal01' }, { id: 2, username: 'wasal01' }, { id: 3, username: 'bad user' },
  ]);
  assert.equal(report.duplicates.length, 1);
  assert.equal(report.duplicates[0].users.length, 2);
  assert.equal(report.invalid.length, 1);
});

test('private accounts: content hidden from strangers, follow requests enforced, media revoked on unfollow', async () => {
  const ownerPass = crypto.randomBytes(12).toString('base64url');
  const owner = await registerUser(uniq('PrivOwner'), ownerPass);
  const follower = await registerUser(uniq('PrivFol'));
  const stranger = await registerUser(uniq('PrivStr'));
  const ownerId = owner.user.id, strangerId = stranger.user.id;

  const setPriv = await R('PATCH', '/api/me/settings', { token: owner.token, json: { is_private: true } });
  assert.equal(setPriv.status, 200);
  assert.equal(setPriv.data.is_private, true);

  // Owner publishes a photo post and a story (responses already carry signed URLs for the owner).
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'p.png');
  fd.append('caption', 'منشور خاص');
  fd.append('kind', 'photo');
  const post = await R('POST', '/api/posts', { token: owner.token, form: fd });
  assert.equal(post.status, 201);
  assert.match(post.data.media_path, /^\/media\/[a-f0-9]{32}\?v=\d+&exp=\d+&sig=[A-Za-z0-9_-]+$/);
  const postId = post.data.id;
  const postRow = await ctx.pool.query('SELECT media_path FROM posts WHERE id=$1', [postId]);
  const rawMedia = postRow.rows[0].media_path; // /media/<name> as stored in DB
  const mediaName = rawMedia.replace('/media/', '');

  const sfd = new FormData();
  sfd.append('media', new Blob([PNG], { type: 'image/png' }), 's.png');
  const story = await R('POST', '/api/stories', { token: owner.token, form: sfd });
  assert.equal(story.status, 201);
  assert.match(story.data.media_path, /\?v=\d+&exp=\d+&sig=/);
  const storyId = story.data.id;
  const storyRow = await ctx.pool.query('SELECT media_path FROM stories WHERE id=$1', [storyId]);
  const rawStoryMedia = storyRow.rows[0].media_path;

  // Feed and stories: absent for anonymous and strangers, visible for owner.
  for (const [label, token] of [['anon', undefined], ['stranger', stranger.token]]) {
    const feed = await R('GET', '/api/posts?limit=100', token ? { token } : {});
    assert.ok(!feed.data.some(p => p.id === postId), label + ' must not see private post');
    const stories = await R('GET', '/api/stories', token ? { token } : {});
    assert.ok(!stories.data.some(s => s.id === storyId), label + ' must not see private story');
  }
  const ownerFeed = await R('GET', '/api/posts?limit=100', { token: owner.token });
  assert.ok(ownerFeed.data.some(p => p.id === postId));

  // Profile hides post count and content.
  const anonProfile = await R('GET', `/api/users/${owner.user.username}`);
  assert.equal(anonProfile.data.posts, 0);
  assert.equal(anonProfile.data.can_view, false);
  const strangerProfile = await R('GET', `/api/users/${owner.user.username}`, { token: stranger.token });
  assert.equal(strangerProfile.data.posts, 0);
  assert.equal(strangerProfile.data.can_view, false);
  assert.equal(strangerProfile.data.is_following, false);
  assert.equal(strangerProfile.data.follow_requested, false);
  const ownerProfile = await R('GET', `/api/users/${owner.user.username}`, { token: owner.token });
  assert.equal(ownerProfile.data.posts, 1);
  assert.equal(ownerProfile.data.can_view, true);
  assert.equal(ownerProfile.data.is_self, true);

  // Media endpoint: raw URL is 404 for everyone except authorized viewers; signed URL works for owner only.
  assert.equal((await R('GET', rawMedia)).status, 404);
  assert.equal((await R('GET', rawMedia, { token: stranger.token })).status, 404);
  assert.equal((await R('GET', rawStoryMedia)).status, 404);
  assert.equal((await R('GET', rawMedia, { token: owner.token })).status, 200);
  assert.equal((await R('GET', post.data.media_path)).status, 200);
  const tampered = post.data.media_path.replace(/sig=[^&]+/, 'sig=AAAA');
  assert.equal((await R('GET', tampered)).status, 404);
  const tamperedViewer = post.data.media_path.replace(/v=\d+/, 'v=' + strangerId);
  assert.equal((await R('GET', tamperedViewer)).status, 404);

  // Comments and interactions on private post are blocked for strangers/anonymous.
  assert.equal((await R('GET', `/api/posts/${postId}/comments`)).status, 404);
  assert.equal((await R('GET', `/api/posts/${postId}/comments`, { token: stranger.token })).status, 404);
  assert.equal((await R('GET', `/api/posts/${postId}/comments`, { token: owner.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${postId}/like`, { token: stranger.token })).status, 404);
  assert.equal((await R('POST', `/api/posts/${postId}/save`, { token: stranger.token })).status, 404);
  assert.equal((await R('POST', `/api/posts/${postId}/comments`, { token: stranger.token, json: { body: 'hi' } })).status, 404);
  assert.equal((await R('POST', `/api/stories/${storyId}/view`, { token: stranger.token })).status, 404);
  assert.equal((await R('POST', `/api/stories/${storyId}/view`, { token: owner.token })).status, 200);

  // Stranger requests to follow a private account.
  const reqFollow = await R('POST', `/api/users/${ownerId}/follow`, { token: stranger.token });
  assert.equal(reqFollow.status, 200);
  assert.deepEqual(reqFollow.data, { following: false, requested: true });
  const afterRequest = await R('GET', `/api/users/${owner.user.username}`, { token: stranger.token });
  assert.equal(afterRequest.data.follow_requested, true);
  assert.equal(afterRequest.data.is_following, false);
  assert.equal(afterRequest.data.can_view, false);
  assert.equal(afterRequest.data.posts, 0);
  const ownerNotifs = await R('GET', '/api/notifications', { token: owner.token });
  assert.ok(ownerNotifs.data.some(n => n.type === 'follow_request' && n.actor_username === stranger.user.username));
  const reqList = await R('GET', '/api/me/follow-requests', { token: owner.token });
  assert.equal(reqList.status, 200);
  assert.ok(reqList.data.some(u => u.id === strangerId));
  assert.equal((await R('GET', '/api/me/follow-requests')).status, 401);

  // Unauthorized users cannot accept/reject requests that are not theirs.
  assert.equal((await R('POST', `/api/me/follow-requests/${strangerId}/accept`, { token: follower.token })).status, 404);
  assert.equal((await R('POST', `/api/me/follow-requests/${strangerId}/reject`, { token: follower.token })).status, 404);
  assert.equal((await R('POST', `/api/me/follow-requests/${ownerId}/accept`, { token: stranger.token })).status, 404);
  assert.equal((await R('POST', '/api/me/follow-requests/99999/accept', { token: owner.token })).status, 404);

  // Owner accepts: stranger becomes an accepted follower and can see posts/stories/comments/media.
  const accept = await R('POST', `/api/me/follow-requests/${strangerId}/accept`, { token: owner.token });
  assert.equal(accept.status, 200);
  assert.deepEqual(accept.data, { following: true, accepted: true });
  const strangerNotifs = await R('GET', '/api/notifications', { token: stranger.token });
  assert.ok(strangerNotifs.data.some(n => n.type === 'follow_accept' && n.actor_username === owner.user.username));
  const followedProfile = await R('GET', `/api/users/${owner.user.username}`, { token: stranger.token });
  assert.equal(followedProfile.data.can_view, true);
  assert.equal(followedProfile.data.is_following, true);
  assert.equal(followedProfile.data.posts, 1);
  const followedFeed = await R('GET', '/api/posts?limit=100', { token: stranger.token });
  const seenPost = followedFeed.data.find(p => p.id === postId);
  assert.ok(seenPost, 'accepted follower must see private post');
  assert.match(seenPost.media_path, /\?v=\d+&exp=\d+&sig=/);
  const followedStories = await R('GET', '/api/stories', { token: stranger.token });
  const seenStory = followedStories.data.find(s => s.id === storyId);
  assert.ok(seenStory, 'accepted follower must see private story');
  assert.equal((await R('GET', seenPost.media_path)).status, 200);
  assert.equal((await R('GET', seenStory.media_path)).status, 200);
  assert.equal((await R('GET', `/api/posts/${postId}/comments`, { token: stranger.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${postId}/like`, { token: stranger.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${postId}/like`, { token: stranger.token })).status, 200);
  await R('DELETE', `/api/posts/${postId}/like`, { token: stranger.token });

  // Unfollowing revokes access immediately, including previously issued signed URLs.
  const unfollow = await R('DELETE', `/api/users/${ownerId}/follow`, { token: stranger.token });
  assert.equal(unfollow.status, 200);
  assert.equal((await R('GET', seenPost.media_path)).status, 404);
  assert.equal((await R('GET', seenStory.media_path)).status, 404);
  assert.equal((await R('GET', `/api/posts/${postId}/comments`, { token: stranger.token })).status, 404);
  const afterUnfollow = await R('GET', '/api/posts?limit=100', { token: stranger.token });
  assert.ok(!afterUnfollow.data.some(p => p.id === postId));
  const profileAfterUnfollow = await R('GET', `/api/users/${owner.user.username}`, { token: stranger.token });
  assert.equal(profileAfterUnfollow.data.can_view, false);
  assert.equal(profileAfterUnfollow.data.posts, 0);

  // Reject flow: request again, then owner rejects; no access granted, notification removed.
  assert.deepEqual((await R('POST', `/api/users/${ownerId}/follow`, { token: stranger.token })).data,
    { following: false, requested: true });
  const reject = await R('POST', `/api/me/follow-requests/${strangerId}/reject`, { token: owner.token });
  assert.equal(reject.status, 200);
  assert.deepEqual(reject.data, { following: false, accepted: false });
  const afterRejectFeed = await R('GET', '/api/posts?limit=100', { token: stranger.token });
  assert.ok(!afterRejectFeed.data.some(p => p.id === postId));
  const profileAfterReject = await R('GET', `/api/users/${owner.user.username}`, { token: stranger.token });
  assert.equal(profileAfterReject.data.follow_requested, false);
  assert.equal(profileAfterReject.data.can_view, false);
  assert.equal(profileAfterReject.data.posts, 0);
  const ownerNotifsAfter = await R('GET', '/api/notifications', { token: owner.token });
  assert.ok(!ownerNotifsAfter.data.some(n => n.type === 'follow_request' && n.actor_username === stranger.user.username));
  const rejectAgain = await R('POST', `/api/me/follow-requests/${strangerId}/accept`, { token: owner.token });
  assert.equal(rejectAgain.status, 404);

  // Cancel a pending request by unfollowing (DELETE).
  await R('POST', `/api/users/${ownerId}/follow`, { token: stranger.token });
  const cancel = await R('DELETE', `/api/users/${ownerId}/follow`, { token: stranger.token });
  assert.deepEqual(cancel.data, { following: false, requested: false });
  const reqListAfterCancel = await R('GET', '/api/me/follow-requests', { token: owner.token });
  assert.ok(!reqListAfterCancel.data.some(u => u.id === strangerId));

  // Public account still follows immediately.
  const pubFollow = await R('POST', `/api/users/${ctx.bob.user.id}/follow`, { token: stranger.token });
  assert.deepEqual(pubFollow.data, { following: true, requested: false });
  const pubProfile = await R('GET', '/api/users/bob', { token: stranger.token });
  assert.equal(pubProfile.data.is_following, true);
  assert.equal(pubProfile.data.follow_requested, false);
  await R('DELETE', `/api/users/${ctx.bob.user.id}/follow`, { token: stranger.token });
});

test('uploads: safe 25MB default, configurable limit, disk temp cleanup, streamed range reads', async () => {
  const { resolveMaxUploadMB } = require('../src/server');
  assert.equal(resolveMaxUploadMB({}), 25);
  assert.equal(resolveMaxUploadMB({ NODE_ENV: 'production' }), 25);
  assert.equal(resolveMaxUploadMB({ MAX_UPLOAD_MB: '50' }), 50);
  assert.equal(resolveMaxUploadMB({ MAX_UPLOAD_MB: 'nonsense' }), 25);
  assert.equal(resolveMaxUploadMB({ MAX_UPLOAD_MB: '-5' }), 25);
  assert.equal(ctx.config.maxUploadMB, 25);

  const prod = await createApp({ ...BASE_ENV, NODE_ENV: 'production', JWT_SECRET: crypto.randomBytes(24).toString('hex') });
  assert.equal(prod.config.maxUploadMB, 25);
  assert.equal(prod.config.maxUploadBytes, 25 * 1024 * 1024);
  await prod.pool.end();

  // Small limit app rejects oversized uploads with 413 and leaves no temp files behind.
  const small = await createApp({ ...BASE_ENV, MAX_UPLOAD_MB: '0.002' });
  const srv = await listen(small.app);
  const smallBase = `http://127.0.0.1:${srv.address().port}`;
  const beforeCount = Number((await ctx.pool.query('SELECT count(*) FROM media_files')).rows[0].count);
  const oversized = Buffer.concat([PNG, Buffer.alloc(8192)]);
  const fd = new FormData();
  fd.append('media', new Blob([oversized], { type: 'image/png' }), 'big.png');
  fd.append('caption', 'too big');
  const tooBig = await req(smallBase, 'POST', '/api/posts', { token: ctx.alice.token, form: fd });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(tooBig.data, { error: 'file_too_large' });
  assert.equal(fs.readdirSync(small.config.tmpUploadDir).length, 0);
  const afterCount = Number((await ctx.pool.query('SELECT count(*) FROM media_files')).rows[0].count);
  assert.equal(afterCount, beforeCount);

  // Same app accepts a small valid file under the limit and cleans the temp file.
  const okFd = new FormData();
  okFd.append('media', new Blob([PNG], { type: 'image/png' }), 'small.png');
  okFd.append('kind', 'photo');
  const okUp = await req(smallBase, 'POST', '/api/posts', { token: ctx.alice.token, form: okFd });
  assert.equal(okUp.status, 201, JSON.stringify(okUp.data));
  assert.equal(fs.readdirSync(small.config.tmpUploadDir).length, 0);
  srv.close(); await small.pool.end();

  // Default app accepts a 2.3MB video and serves it via streamed chunks + range requests.
  const bigMp4 = Buffer.alloc(2 * 1024 * 1024 + 300000, 0);
  MP4.copy(bigMp4, 0);
  const vfd = new FormData();
  vfd.append('media', new Blob([bigMp4], { type: 'video/mp4' }), 'big.mp4');
  vfd.append('kind', 'reel');
  const up = await R('POST', '/api/posts', { token: ctx.alice.token, form: vfd });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal(fs.readdirSync(ctx.config.tmpUploadDir).length, 0);
  const full = await R('GET', up.data.media_path);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(bigMp4.length));
  assert.equal(full.data.length, bigMp4.length);
  assert.ok(full.data.equals(bigMp4));
  const range = await R('GET', up.data.media_path, { headers: { Range: 'bytes=524288-1048575' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), `bytes 524288-1048575/${bigMp4.length}`);
  assert.equal(range.data.length, 524288);
  assert.ok(range.data.equals(bigMp4.subarray(524288, 1048576)));
  // Cross-chunk partial range near the end.
  const tail = await R('GET', up.data.media_path, { headers: { Range: `bytes=${bigMp4.length - 700000}-${bigMp4.length - 1}` } });
  assert.equal(tail.status, 206);
  assert.equal(tail.data.length, 700000);
  assert.ok(tail.data.equals(bigMp4.subarray(bigMp4.length - 700000)));
  assert.equal((await R('DELETE', `/api/posts/${up.data.id}`, { token: ctx.alice.token })).status, 200);
});

test('sessions: logout and password change invalidate issued tokens; legacy tokens stay valid until then', async () => {
  const jwt = require('jsonwebtoken');
  const username = uniq('Session');
  const p1 = crypto.randomBytes(12).toString('base64url');
  const p2 = crypto.randomBytes(12).toString('base64url');
  const reg = await R('POST', '/api/auth/register', { json: { username, password: p1 } });
  assert.equal(reg.status, 200);
  const tokenA = reg.data.token;
  const tokenB = (await loginUser(username, p1)).data.token;
  assert.equal((await R('GET', '/api/me', { token: tokenA })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: tokenB })).status, 200);

  // Token without token_version (like tokens issued before this update) still works.
  const legacyToken = jwt.sign({ id: reg.data.user.id, username }, TEST_JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  assert.equal((await R('GET', '/api/me', { token: legacyToken })).status, 200);

  assert.equal((await R('POST', '/api/auth/logout')).status, 401);
  const logout = await R('POST', '/api/auth/logout', { token: tokenA });
  assert.equal(logout.status, 200);
  assert.deepEqual(logout.data, { ok: true });
  assert.equal((await R('GET', '/api/me', { token: tokenA })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: tokenB })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: legacyToken })).status, 401);

  const loginAgain = await loginUser(username, p1);
  assert.equal(loginAgain.status, 200);
  const tokenC = loginAgain.data.token;
  assert.equal((await R('GET', '/api/me', { token: tokenC })).status, 200);

  // Password change requires auth and the current password.
  assert.equal((await R('POST', '/api/me/password', { json: { current_password: p1, new_password: p2 } })).status, 401);
  const wrongCurrent = await R('POST', '/api/me/password', { token: tokenC, json: { current_password: 'wrong-password', new_password: p2 } });
  assert.equal(wrongCurrent.status, 401);
  assert.deepEqual(wrongCurrent.data, { error: 'wrong_password' });
  assert.equal((await R('GET', '/api/me', { token: tokenC })).status, 200);
  const shortNew = await R('POST', '/api/me/password', { token: tokenC, json: { current_password: p1, new_password: '123' } });
  assert.equal(shortNew.status, 400);
  assert.deepEqual(shortNew.data, { error: 'invalid_password' });
  const noCurrent = await R('POST', '/api/me/password', { token: tokenC, json: { new_password: p2 } });
  assert.equal(noCurrent.status, 400);

  const changed = await R('POST', '/api/me/password', { token: tokenC, json: { current_password: p1, new_password: p2 } });
  assert.equal(changed.status, 200);
  assert.ok(changed.data.token);
  const tokenD = changed.data.token;
  assert.equal((await R('GET', '/api/me', { token: tokenC })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: tokenD })).status, 200);
  assert.equal((await loginUser(username, p1)).status, 401);
  const loginNew = await loginUser(username, p2);
  assert.equal(loginNew.status, 200);
  const tokenE = loginNew.data.token;
  assert.equal((await R('GET', '/api/me', { token: tokenE })).status, 200);

  // Logout invalidates all sessions (both devices).
  assert.equal((await R('POST', '/api/auth/logout', { token: tokenD })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: tokenD })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: tokenE })).status, 401);

  // No fake account-recovery endpoints are exposed without a real email service.
  assert.equal((await R('POST', '/api/auth/forgot-password', { json: { email: 'a@b.c' } })).status, 404);
  assert.equal((await R('POST', '/api/auth/reset-password', { json: { token: 'x', password: 'y' } })).status, 404);
});
