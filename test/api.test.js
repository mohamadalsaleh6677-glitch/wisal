'use strict';
// Integration tests for SOCIA backend. Requires a disposable PostgreSQL database:
//   DATABASE_URL=postgres://ubuntu@127.0.0.1:55432/socia_test npm test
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
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-uploads-')),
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
    "INSERT INTO users(username,display_name,password_hash,is_founder,bio) VALUES('wasal01','ابو تيم',$1,true,'مؤسس سوشيا') RETURNING id", [hash]);
  ctx.founderId = f.rows[0].id;
});

after(async () => {
  if (ctx) { ctx.srv.close(); await ctx.pool.end(); }
  if (ctx2) { ctx2.srv.close(); await ctx2.pool.end(); }
});

test('health endpoint', async () => {
  const r = await R('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.service, 'socia-backend');
  // Added for zero-downtime deploys: build version + uptime for post-deploy verification.
  assert.equal(typeof r.data.version, 'string');
  assert.ok(r.data.version.length > 0);
  assert.equal(typeof r.data.uptime_s, 'number');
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
  fd.append('caption', 'first real photo #socia');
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
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-fresh-'));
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
