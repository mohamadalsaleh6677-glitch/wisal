'use strict';
// Privacy, blocking, session-revocation, deletion and header checks for SOCIA.
// Runs against the disposable test database (DATABASE_URL) like the other suites.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const BASE_ENV = {
  DATABASE_URL: DB_URL,
  JWT_SECRET: crypto.randomBytes(24).toString('hex'),
  STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0',
  NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-sec-uploads-')),
  RATE_LIMIT_LOGIN: '1000',
  RATE_LIMIT_REGISTER: '1000',
  RATE_LIMIT_API: '100000',
  RATE_LIMIT_WRITE: '100000',
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PW = 'Str0ng-Passw0rd-2026';

const { createApp } = require('../src/server');
let ctx, base;
const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
async function R(method, p, { token, json, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : (ct.startsWith('image/') || ct.startsWith('video/') ? await r.arrayBuffer() : await r.text());
  return { status: r.status, headers: r.headers, data };
}
async function reg(username, password = PW) {
  const r = await R('POST', '/api/auth/register', { json: { username, password, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, user: r.data.user, id: r.data.user.id, username };
}
async function makePost(tok, caption) {
  const r = await R('POST', '/api/posts', { token: tok, json: { kind: 'text', caption } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

let alice, bob, carol, dave, eve, frank;

before(async () => {
  ctx = await createApp(BASE_ENV);
  const srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  ctx.srv = srv;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, user_blocks, reports RESTART IDENTITY CASCADE`);
  alice = await reg('alice');
  bob = await reg('bob');
  carol = await reg('carol');
  dave = await reg('dave');
  eve = await reg('eve');
  frank = await reg('frank');
});

after(async () => {
  if (ctx) { ctx.srv.close(); await ctx.pool.end(); }
});

test('private accounts: posts, profile, stories and comments stay hidden until a follow request is accepted', async () => {
  const setPriv = await R('PATCH', '/api/me/settings', { token: alice.token, json: { is_private: true } });
  assert.equal(setPriv.status, 200, JSON.stringify(setPriv.data));
  const post = await makePost(alice.token, 'private thoughts');
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 's.png');
  const sr = await fetch(base + '/api/stories', { method: 'POST', headers: { Authorization: 'Bearer ' + alice.token }, body: fd });
  assert.equal(sr.status, 201, await sr.clone().text());
  const storyId = (await sr.json()).id;

  // Anonymous and non-follower views are locked.
  for (const viewer of [null, carol]) {
    const tok = viewer ? viewer.token : undefined;
    const feed = await R('GET', '/api/posts', { token: tok });
    assert.ok(!feed.data.some(p => p.id === post.id), 'private post leaked into feed');
    const prof = await R('GET', '/api/users/alice', { token: tok });
    assert.equal(prof.status, 200);
    assert.equal(prof.data.locked, true);
    assert.equal(prof.data.posts, 0);
    assert.equal(prof.data.follow_pending, false);
    const cmts = await R('GET', `/api/posts/${post.id}/comments`, { token: tok });
    assert.equal(cmts.status, 404);
    const like = await R('POST', `/api/posts/${post.id}/like`, { token: tok });
    if (tok) assert.equal(like.status, 404);
    const save = await R('POST', `/api/posts/${post.id}/save`, { token: tok });
    if (tok) assert.equal(save.status, 404);
    const stories = await R('GET', '/api/stories', { token: tok });
    assert.ok(!stories.data.some(s => s.id === storyId), 'private story leaked');
    if (tok) {
      const view = await R('POST', `/api/stories/${storyId}/view`, { token: tok });
      assert.equal(view.status, 404);
      const comment = await R('POST', `/api/posts/${post.id}/comments`, { token: tok, json: { body: 'hello there' } });
      assert.equal(comment.status, 404);
    }
  }

  // Follow request stays pending and notifies the owner.
  const freq = await R('POST', `/api/users/${alice.id}/follow`, { token: bob.token });
  assert.equal(freq.status, 200);
  assert.deepEqual(freq.data, { following: false, requested: true });
  const dup = await R('POST', `/api/users/${alice.id}/follow`, { token: bob.token });
  assert.deepEqual(dup.data, { following: false, requested: true });
  const bobProf = await R('GET', '/api/users/alice', { token: bob.token });
  assert.equal(bobProf.data.locked, true);
  assert.equal(bobProf.data.follow_pending, true);
  assert.equal(bobProf.data.is_following, false);
  const bobFeed = await R('GET', '/api/posts', { token: bob.token });
  assert.ok(!bobFeed.data.some(p => p.id === post.id), 'pending follower must not see private posts');

  const aNotifs = await R('GET', '/api/notifications', { token: alice.token });
  const reqs = aNotifs.data.filter(n => n.type === 'follow_request' && n.actor_id === bob.id);
  assert.equal(reqs.length, 1, 'exactly one follow_request notification expected');

  // Only the owner of the private account can accept; a stranger gets 404.
  const badAccept = await R('POST', `/api/users/${bob.id}/follow/accept`, { token: carol.token });
  assert.equal(badAccept.status, 404);
  const accept = await R('POST', `/api/users/${bob.id}/follow/accept`, { token: alice.token });
  assert.equal(accept.status, 200);
  assert.deepEqual(accept.data, { accepted: true });

  const bobProf2 = await R('GET', '/api/users/alice', { token: bob.token });
  assert.equal(bobProf2.data.locked, false);
  assert.equal(bobProf2.data.is_following, true);
  assert.equal(bobProf2.data.posts, 1);
  const bobFeed2 = await R('GET', '/api/posts', { token: bob.token });
  assert.ok(bobFeed2.data.some(p => p.id === post.id));
  const bobStories = await R('GET', '/api/stories', { token: bob.token });
  assert.ok(bobStories.data.some(s => s.id === storyId));
  assert.equal((await R('POST', `/api/posts/${post.id}/like`, { token: bob.token })).status, 200);
  const cmt = await R('POST', `/api/posts/${post.id}/comments`, { token: bob.token, json: { body: 'nice one' } });
  assert.ok([200, 201].includes(cmt.status), JSON.stringify(cmt.data));
  assert.equal((await R('GET', `/api/posts/${post.id}/comments`, { token: bob.token })).data.length, 1);
  // Carol (still not a follower) cannot read the comments either.
  assert.equal((await R('GET', `/api/posts/${post.id}/comments`, { token: carol.token })).status, 404);
  const bobNotifs = await R('GET', '/api/notifications', { token: bob.token });
  assert.ok(bobNotifs.data.some(n => n.type === 'follow_accept' && n.actor_id === alice.id));

  // Reject flow: Carol requests, Alice rejects; nothing becomes visible and no accept notification is sent.
  await R('POST', `/api/users/${alice.id}/follow`, { token: carol.token });
  const rej = await R('POST', `/api/users/${carol.id}/follow/reject`, { token: alice.token });
  assert.equal(rej.status, 200);
  const carolProf = await R('GET', '/api/users/alice', { token: carol.token });
  assert.equal(carolProf.data.locked, true);
  assert.equal(carolProf.data.follow_pending, false);
  const carolNotifs = await R('GET', '/api/notifications', { token: carol.token });
  assert.ok(!carolNotifs.data.some(n => n.type === 'follow_accept'));
});

test('blocking hides both sides from each other and stops follows, messages, comments and notifications', async () => {
  const dPost = await makePost(dave.token, 'public post from dave');
  const ePost = await makePost(eve.token, 'public post from eve');
  // Establish an accepted follow and a notification before blocking.
  await R('POST', `/api/users/${dave.id}/follow`, { token: eve.token });
  await R('POST', `/api/posts/${dPost.id}/like`, { token: eve.token });
  const block = await R('POST', '/api/users/eve/block', { token: dave.token, json: {} });
  assert.equal(block.status, 200);
  assert.deepEqual(block.data, { blocked: true });

  for (const [viewer, other, otherPost] of [[dave, eve, ePost], [eve, dave, dPost]]) {
    const prof = await R('GET', `/api/users/${other.username}`, { token: viewer.token });
    assert.equal(prof.status, 404, 'blocked profile should be 404');
    const feed = await R('GET', '/api/posts', { token: viewer.token });
    assert.ok(!feed.data.some(p => p.id === otherPost.id), 'blocked user post leaked into feed');
    const fol = await R('POST', `/api/users/${other.id}/follow`, { token: viewer.token });
    assert.equal(fol.status, 403);
    assert.equal(fol.data.error, 'blocked');
    const msg = await R('POST', '/api/messages', { token: viewer.token, json: { to_id: other.id, body: 'hi there' } });
    assert.equal(msg.status, 403);
    assert.equal(msg.data.error, 'blocked');
    const thread = await R('GET', `/api/messages?with=${other.id}`, { token: viewer.token });
    assert.equal(thread.status, 403);
    const cmt = await R('POST', `/api/posts/${otherPost.id}/comments`, { token: viewer.token, json: { body: 'hello' } });
    assert.ok([403, 404].includes(cmt.status), 'blocked user must not be able to comment: ' + cmt.status);
    const threads = await R('GET', '/api/messages/threads', { token: viewer.token });
    assert.ok(!threads.data.some(t => t.id === other.id));
  }
  // David no longer receives interaction notifications from Eve.
  const dNotifs = await R('GET', '/api/notifications', { token: dave.token });
  assert.ok(!dNotifs.data.some(n => n.actor_id === eve.id));
  // Blocked user disappears from search results and from comment lists.
  const search = await R('GET', '/api/search?q=eve', { token: dave.token });
  assert.ok(!(search.data.users || search.data).some(u => u.username === 'eve'));
  const blocks = await R('GET', '/api/me/blocks', { token: dave.token });
  assert.equal(blocks.data.length, 1);
  assert.equal(blocks.data[0].username, 'eve');
  assert.deepEqual((await R('GET', '/api/me/blocks', { token: eve.token })).data, []);

  // Unblock restores visibility and messaging.
  const un = await R('DELETE', '/api/users/eve/block', { token: dave.token });
  assert.equal(un.status, 200);
  const prof = await R('GET', '/api/users/eve', { token: dave.token });
  assert.equal(prof.status, 200);
  const msg = await R('POST', '/api/messages', { token: dave.token, json: { to_id: eve.id, body: 'hello again' } });
  assert.equal(msg.status, 201, JSON.stringify(msg.data));
  // Blocking is also enforced against self-block.
  const self = await R('POST', '/api/users/dave/block', { token: dave.token, json: {} });
  assert.equal(self.status, 400);
});

test('password change requires the current password, rejects short passwords and revokes old sessions', async () => {
  // Fresh account so other tests keep their tokens.
  const u = await reg('pwuser');
  const second = await R('POST', '/api/auth/login', { json: { username: 'pwuser', password: PW } });
  assert.equal(second.status, 200);
  const otherToken = second.data.token;

  const wrong = await R('PATCH', '/api/me/password', { token: u.token, json: { current_password: 'nope-nope', new_password: 'New-Password-123' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.data.error, 'invalid_password');
  const short = await R('PATCH', '/api/me/password', { token: u.token, json: { current_password: PW, new_password: 'short' } });
  assert.equal(short.status, 400);
  const missing = await R('PATCH', '/api/me/password', { token: u.token, json: { new_password: 'New-Password-123' } });
  assert.equal(missing.status, 400);
  const noauth = await R('PATCH', '/api/me/password', { json: { current_password: PW, new_password: 'New-Password-123' } });
  assert.equal(noauth.status, 401);

  const NEW = 'New-Password-123';
  const ok = await R('PATCH', '/api/me/password', { token: u.token, json: { current_password: PW, new_password: NEW } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.ok(ok.data.token && ok.data.token !== u.token);
  // The returned token works; both previously issued tokens are rejected as expired.
  assert.equal((await R('GET', '/api/me', { token: ok.data.token })).status, 200);
  for (const old of [u.token, otherToken]) {
    const r = await R('GET', '/api/me', { token: old });
    assert.equal(r.status, 401);
    assert.equal(r.data.error, 'session_expired');
  }
  // Old password no longer logs in, new one does.
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'pwuser', password: PW } })).status, 401);
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'pwuser', password: NEW } })).status, 200);
});

test('account deletion requires the password, removes the account and its data, and invalidates the token', async () => {
  const u = await reg('deluser');
  const friend = await reg('delfriend');
  const post = await makePost(u.token, 'to be deleted');
  const pfd = new FormData();
  pfd.append('kind', 'photo'); pfd.append('caption', 'photo post');
  pfd.append('media', new Blob([PNG], { type: 'image/png' }), 'a.png');
  const postImg = await fetch(base + '/api/posts', { method: 'POST', headers: { Authorization: 'Bearer ' + u.token }, body: pfd });
  assert.equal(postImg.status, 201, await postImg.clone().text());
  const img = await postImg.json();
  assert.ok(img.media_path || img.img, 'expected stored media path');
  const mediaName = String(img.media_path || img.img).replace(/^\/media\//, '');
  const fds = new FormData();
  fds.append('media', new Blob([PNG], { type: 'image/png' }), 's.png');
  const st = await fetch(base + '/api/stories', { method: 'POST', headers: { Authorization: 'Bearer ' + u.token }, body: fds });
  assert.equal(st.status, 201);
  const story = await st.clone().json();
  assert.equal((await R('POST', '/api/messages', { token: friend.token, json: { to_id: u.id, body: 'hello friend' } })).status, 201);
  await R('POST', `/api/users/${u.id}/follow`, { token: friend.token });
  const fPost = await makePost(friend.token, 'friend public post');
  await R('POST', `/api/posts/${fPost.id}/like`, { token: u.token });
  await R('POST', `/api/posts/${fPost.id}/comments`, { token: u.token, json: { body: 'a comment from deluser' } });
  await R('POST', `/api/posts/${post.id}/like`, { token: friend.token });
  const fdsave = await R('POST', `/api/posts/${fPost.id}/save`, { token: u.token });
  assert.equal(fdsave.status, 200);
  await R('POST', `/api/users/${friend.username}/block`, { token: u.token, json: {} });

  const bad = await R('DELETE', '/api/me', { token: u.token, json: { password: 'wrong-password' } });
  assert.equal(bad.status, 403);
  assert.equal((await R('DELETE', '/api/me', { token: u.token, json: {} })).status, 400);
  assert.equal((await R('DELETE', '/api/me', { json: { password: PW } })).status, 401);
  // Still alive after failed attempts.
  assert.equal((await R('GET', '/api/me', { token: u.token })).status, 200);

  const del = await R('DELETE', '/api/me', { token: u.token, json: { password: PW } });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.deepEqual(del.data, { deleted: true });

  // Account gone: login fails, token rejected, profile 404, feed and search no longer mention it.
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'deluser', password: PW } })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: u.token })).status, 401);
  assert.equal((await R('GET', '/api/users/deluser')).status, 404);
  assert.ok(!(await R('GET', '/api/posts')).data.some(p => p.id === post.id));
  const frFeed = await R('GET', '/api/posts', { token: friend.token });
  assert.ok(!frFeed.data.some(p => p.id === post.id));
  const cmts = await R('GET', `/api/posts/${fPost.id}/comments`, { token: friend.token });
  assert.ok(cmts.data.every(c => c.username !== 'deluser'), 'comments by deleted user should be removed');
  assert.equal((await R('GET', '/api/me/blocks', { token: friend.token })).data.length, 0);
  const frThreads = await R('GET', '/api/messages/threads', { token: friend.token });
  assert.ok(!frThreads.data.some(t => t.username === 'deluser'));

  // Stored rows are removed from the database.
  const db = ctx.pool;
  assert.equal((await db.query('SELECT count(*)::int n FROM users WHERE username=$1', ['deluser'])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int n FROM posts WHERE id=$1', [post.id])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int n FROM posts WHERE id=$1', [img.id])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int n FROM stories WHERE id=$1', [story.id])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int n FROM messages WHERE body=$1', ['hello friend'])).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM user_blocks WHERE blocked_id=(SELECT id FROM users WHERE username='delfriend')")).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int n FROM media_files WHERE name=$1', [mediaName])).rows[0].n, 0, 'media bytes should be deleted with the account');
  assert.equal((await db.query("SELECT count(*)::int n FROM likes l JOIN users u ON u.id=l.user_id WHERE u.username='deluser'")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM saves s JOIN users u ON u.id=s.user_id WHERE u.username='deluser'")).rows[0].n, 0);
});

test('API responses are never cached and never expose secret columns or admin panel links', async () => {
  const feed = await R('GET', '/api/posts', { token: bob.token });
  assert.match(feed.headers.get('cache-control') || '', /no-store/);
  const me = await R('GET', '/api/me', { token: bob.token });
  assert.match(me.headers.get('cache-control') || '', /no-store/);
  const login = await R('POST', '/api/auth/login', { json: { username: 'bob', password: PW } });
  assert.match(login.headers.get('cache-control') || '', /no-store/);
  const prof = await R('GET', '/api/users/bob', { token: bob.token });
  assert.match(prof.headers.get('cache-control') || '', /no-store/);

  // No response body may contain password hashes, token versions, email or phone fields.
  const blobs = [
    JSON.stringify((await R('POST', '/api/auth/login', { json: { username: 'bob', password: PW } })).data),
    JSON.stringify(me.data), JSON.stringify(prof.data), JSON.stringify(feed.data),
    JSON.stringify((await R('GET', '/api/notifications', { token: bob.token })).data),
    JSON.stringify((await R('GET', '/api/search?q=alice', { token: bob.token })).data),
    JSON.stringify((await R('GET', '/api/stories', { token: bob.token })).data),
    JSON.stringify((await R('GET', '/api/messages/threads', { token: bob.token })).data),
    JSON.stringify((await R('GET', '/api/me/blocks', { token: bob.token })).data),
  ];
  for (const b of blobs) {
    for (const bad of ['password_hash', 'passwordHash', 'token_version', '"email"', '"phone"', '$2a$', '$2b$']) {
      assert.ok(!b.includes(bad), `response leaked ${bad}`);
    }
  }

  // /admin is not indexed and is not reachable with a normal user token.
  const adminHtml = await R('GET', '/admin/');
  assert.match(adminHtml.headers.get('x-robots-tag') || '', /noindex/);
  const adminApiNoAuth = await R('GET', '/api/admin/me');
  assert.ok([401, 403, 404].includes(adminApiNoAuth.status), 'admin API must reject anonymous calls: ' + adminApiNoAuth.status);
  const adminApiUser = await R('GET', '/api/admin/me', { token: bob.token });
  assert.ok([401, 403, 404].includes(adminApiUser.status), 'admin API must reject user tokens: ' + adminApiUser.status);
  const adminLogin = await R('POST', '/api/admin/login', { token: bob.token, json: { username: 'bob', password: PW } });
  assert.ok([400, 401, 403, 404].includes(adminLogin.status));
  // Registration locked by admin settings / admin panel routes must not be discoverable from the public app shell.
  const index = await R('GET', '/');
  assert.equal(index.status, 200);
  assert.ok(!String(index.data).includes('/admin'), 'public app shell should not link to the admin panel');
  const appJs = await R('GET', '/app.js');
  assert.ok(!String(appJs.data).includes('/admin/'), 'public app bundle should not reference the admin panel');
  // Security headers on HTML responses.
  assert.ok(index.headers.get('content-security-policy'));
  assert.equal(index.headers.get('x-powered-by'), null);
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(index.headers.get('referrer-policy'));
});

test('a normal user cannot reach moderation/admin endpoints and error responses stay generic', async () => {
  for (const [m, p] of [['GET', '/api/admin/moderation/queue'], ['GET', '/api/admin/users'], ['GET', '/api/admin/audit'],
    ['POST', '/api/admin/moderation/1/decide'], ['GET', '/api/admin/settings'], ['GET', '/api/admin/admins']]) {
    const r = await R(m, p, { token: carol.token, json: m === 'POST' ? {} : undefined });
    assert.ok([401, 403, 404].includes(r.status), `${m} ${p} returned ${r.status} for a normal user`);
  }
  // Malformed JSON and unknown routes return structured JSON without stack traces.
  const bad = await R('POST', '/api/auth/login', { headers: { 'Content-Type': 'application/json' }, json: undefined });
  assert.ok(bad.status >= 400 && bad.status < 500);
  const raw = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
  assert.ok([400, 422].includes(raw.status));
  const rawText = await raw.text();
  assert.ok(!/at .*\.js:\d+/.test(rawText), 'error response leaked a stack trace');
  const nf = await R('GET', '/api/does-not-exist');
  assert.equal(nf.status, 404);
  assert.ok(!JSON.stringify(nf.data).includes('/home/'));
});

test('server-side rate limits still apply to writes and logins in the security-sensitive routes', async () => {
  // Separate app instance with tiny write limit so the shared instance stays usable for other tests.
  const prev = { ...BASE_ENV, RATE_LIMIT_WRITE: '2', RATE_LIMIT_LOGIN: '2' };
  const small = await createApp(prev);
  const srv = await listen(small.app);
  const b = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, p, token, json) => {
    const h = {}; if (token) h.Authorization = 'Bearer ' + token; if (json !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetch(b + p, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : undefined });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  try {
    const u = await reg('rluser');
    // Write-limited route (password change) with a wrong current password: 403 twice, then 429.
    const body = { current_password: 'definitely-wrong', new_password: 'Another-Pass-123' };
    const a1 = await call('PATCH', '/api/me/password', u.token, body);
    const a2 = await call('PATCH', '/api/me/password', u.token, body);
    const a3 = await call('PATCH', '/api/me/password', u.token, body);
    assert.equal(a1.status, 403, JSON.stringify(a1.data));
    assert.equal(a2.status, 403, JSON.stringify(a2.data));
    assert.equal(a3.status, 429, 'write rate limit should trigger 429');

    const l1 = await call('POST', '/api/auth/login', null, { username: 'rluser', password: 'wrong-one' });
    const l2 = await call('POST', '/api/auth/login', null, { username: 'rluser', password: 'wrong-two' });
    const l3 = await call('POST', '/api/auth/login', null, { username: 'rluser', password: PW });
    assert.equal(l1.status, 401);
    assert.equal(l2.status, 401);
    assert.equal(l3.status, 429, 'login rate limit should trigger 429');
  } finally {
    await new Promise(r => srv.close(r));
    await small.pool.end();
  }
});
