'use strict';
// Likes / reactions and follows / unfollow / follow-requests end to end against the real API + database:
//   - like & unlike return the authoritative { liked, likes } count the client reconciles with
//   - liking twice is idempotent; unliking twice is harmless; the count only reflects real rows
//   - like notifications are created once and removed on unlike
//   - public follow / unfollow updates follower & following counts, lists and the new GET /api/me/following
//   - private accounts: follow -> pending request -> notification -> accept / reject -> lists and counts
//   - blocking removes follows in both directions and refuses new follows (403 blocked)
//   - GET /api/me/following requires authentication
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { createApp } = require('../src/server');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'LikeFollow-' + crypto.randomBytes(8).toString('hex');
const sfx = crypto.randomBytes(4).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-lf-'));

let ctx, server, base;
function listen(srv) { return new Promise(r => srv.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + srv.address().port))); }
async function api(method, p, { token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
}
async function register(name, extra) {
  const r = await api('POST', '/api/auth/register', { json: { username: name + sfx, password: PASSWORD, display_name: name, ...(extra || {}) } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { ...r.data, uname: name + sfx };
}
const notifs = async tok => (await api('GET', '/api/notifications', { token: tok })).data;
const profile = async (uname, tok) => (await api('GET', '/api/users/' + uname, { token: tok })).data;

let alice, bob, carol, dave, post;

before(async () => {
  ctx = await createApp({
    DATABASE_URL: DB_URL, JWT_SECRET: SECRET, NODE_ENV: 'test', STORAGE_DRIVER: 'db', TRUST_PROXY: '0',
    APP_ORIGINS: 'http://127.0.0.1', REDIS_URL: '', SELFHEAL_INTERVAL_MS: '600000', RETENTION_ENABLED: 'false',
    RATE_LIMIT_API: '100000', RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_LOGIN: '100000',
    RATE_LIMIT_REGISTER: '100000', RATE_LIMIT_TRANSLATE: '100000', DB_POOL_MAX: '4',
    UPLOAD_DIR: path.join(tmp, 'u'), BACKUP_DIR: path.join(tmp, 'b'),
  });
  server = http.createServer(ctx.app);
  base = await listen(server);
  alice = await register('lfa'); bob = await register('lfb'); carol = await register('lfc'); dave = await register('lfd');
  const p = await api('POST', '/api/posts', { token: alice.token, json: { kind: 'text', caption: 'Like test post ' + sfx } });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  post = p.data;
});
after(async () => {
  await new Promise(r => server.close(r));
  await ctx.pool.end();
});

test('L1: like and unlike return the real count and are idempotent', async () => {
  const likeRow = async uid => (await ctx.pool.query('SELECT count(*)::int AS n FROM likes WHERE post_id=$1 AND user_id=$2', [post.id, uid])).rows[0].n;

  const a1 = await api('POST', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.equal(a1.status, 200);
  assert.deepEqual(a1.data, { liked: true, likes: 1 }, 'first like: liked + authoritative count');
  assert.equal(await likeRow(bob.user.id), 1);

  const a2 = await api('POST', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.equal(a2.status, 200);
  assert.deepEqual(a2.data, { liked: true, likes: 1 }, 'liking twice must not inflate the count');

  const feedBob = (await api('GET', '/api/posts?limit=50', { token: bob.token })).data;
  const row = feedBob.find(x => x.id === post.id);
  assert.ok(row, 'post is in the feed');
  assert.equal(row.likes, 1); assert.equal(row.liked_by_me, true);

  const c1 = await api('POST', `/api/posts/${post.id}/like`, { token: carol.token });
  assert.deepEqual(c1.data, { liked: true, likes: 2 }, 'another user increases the shared count');
  const bDel = await api('DELETE', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.deepEqual(bDel.data, { liked: false, likes: 1 }, 'unlike returns the count without my like');
  assert.equal(await likeRow(bob.user.id), 0);
  const bDel2 = await api('DELETE', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.deepEqual(bDel2.data, { liked: false, likes: 1 }, 'unliking twice is harmless');

  const feedAnon = (await api('GET', '/api/posts?limit=50')).data.find(x => x.id === post.id);
  assert.equal(feedAnon.likes, 1); assert.equal(!!feedAnon.liked_by_me, false);
});

test('L2: like notifications are created once and removed on unlike', async () => {
  const mine = async () => (await notifs(alice.token)).filter(n => n.type === 'like' && n.post_id === post.id && n.actor_id === bob.user.id);
  // L1 ended with bob's unlike, so his like notification was already removed.
  assert.equal((await mine()).length, 0);
  await api('POST', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.equal((await mine()).length, 1, 'a new like creates one notification');
  await api('POST', `/api/posts/${post.id}/like`, { token: bob.token });
  await api('POST', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.equal((await mine()).length, 1, 'repeated likes never duplicate the notification');
  await api('DELETE', `/api/posts/${post.id}/like`, { token: bob.token });
  assert.equal((await mine()).length, 0, 'unlike removes the like notification');
  await api('DELETE', `/api/posts/${post.id}/like`, { token: carol.token });
});

test('F1: public follow / unfollow updates counts, lists, /api/me/following and notifications', async () => {
  const f1 = await api('POST', `/api/users/${alice.user.id}/follow`, { token: bob.token });
  assert.equal(f1.status, 200);
  assert.deepEqual(f1.data, { following: true, requested: false });
  const f2 = await api('POST', `/api/users/${alice.user.id}/follow`, { token: bob.token });
  assert.deepEqual(f2.data, { following: true, requested: false }, 'follow is idempotent');

  const pa = await profile(alice.uname, bob.token);
  assert.equal(pa.followers, 1, 'alice has one follower');
  assert.equal(pa.is_following, true, 'viewer sees that they follow alice');
  const pb = await profile(bob.uname, bob.token);
  assert.equal(pb.following, 1, 'bob follows one account');

  const followers = (await api('GET', `/api/users/${alice.uname}/followers`, { token: bob.token })).data;
  assert.deepEqual(followers.map(u => u.username), [bob.uname]);
  const mine = (await api('GET', '/api/me/following', { token: bob.token })).data;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].username, alice.uname);
  assert.equal(mine[0].status, 'accepted');

  const aliceNot = (await notifs(alice.token)).filter(n => n.type === 'follow' && n.actor_id === bob.user.id);
  assert.equal(aliceNot.length, 1, 'one follow notification despite the repeated POST');

  const d1 = await api('DELETE', `/api/users/${alice.user.id}/follow`, { token: bob.token });
  assert.equal(d1.status, 200);
  assert.deepEqual(d1.data, { following: false });
  assert.equal((await profile(alice.uname, bob.token)).followers, 0);
  assert.equal((await api('GET', `/api/users/${alice.uname}/followers`, { token: bob.token })).data.length, 0);
  assert.deepEqual((await api('GET', '/api/me/following', { token: bob.token })).data, []);
  assert.equal((await notifs(alice.token)).filter(n => n.type === 'follow' && n.actor_id === bob.user.id).length, 0, 'unfollow removes the follow notification');
});

test('F2: private account — pending request, accept, then unfollow', async () => {
  const priv = await api('PATCH', '/api/me/settings', { token: carol.token, json: { is_private: true } });
  assert.equal(priv.status, 200, JSON.stringify(priv.data));

  const rq = await api('POST', `/api/users/${carol.user.id}/follow`, { token: bob.token });
  assert.equal(rq.status, 200);
  assert.deepEqual(rq.data, { following: false, requested: true }, 'private account: follow becomes a request');
  const rq2 = await api('POST', `/api/users/${carol.user.id}/follow`, { token: bob.token });
  assert.deepEqual(rq2.data, { following: false, requested: true }, 're-request is idempotent');
  assert.equal((await profile(carol.uname, bob.token)).followers, 0, 'pending request is not a follower yet');
  const view = await profile(carol.uname, bob.token);
  assert.equal(view.is_following, false); assert.equal(view.follow_pending, true, 'profile reports the pending request');

  const mine = (await api('GET', '/api/me/following', { token: bob.token })).data;
  assert.deepEqual(mine.map(x => [x.username, x.status]), [[carol.uname, 'pending']], 'pending outgoing request is exposed for reload hydration');

  const reqs = (await notifs(carol.token)).filter(n => n.type === 'follow_request' && n.actor_id === bob.user.id);
  assert.equal(reqs.length, 1, 'owner gets exactly one follow_request notification');

  const acc = await api('POST', `/api/users/${bob.user.id}/follow/accept`, { token: carol.token });
  assert.equal(acc.status, 200);
  assert.deepEqual(acc.data, { accepted: true });
  assert.equal((await profile(carol.uname, bob.token)).followers, 1);
  const mine2 = (await api('GET', '/api/me/following', { token: bob.token })).data;
  assert.deepEqual(mine2.map(x => [x.username, x.status]), [[carol.uname, 'accepted']]);
  const reqs2 = (await notifs(carol.token)).filter(n => n.type === 'follow_request' && n.actor_id === bob.user.id);
  assert.equal(reqs2.length, 0, 'accepted request notification is cleared');
  const accNote = (await notifs(bob.token)).filter(n => n.type === 'follow_accept' && n.actor_id === carol.user.id);
  assert.equal(accNote.length, 1, 'requester is told the request was accepted');
  const acc2 = await api('POST', `/api/users/${bob.user.id}/follow/accept`, { token: carol.token });
  assert.equal(acc2.status, 404, 'accepting an already accepted request is a 404, not a double count');

  await api('DELETE', `/api/users/${carol.user.id}/follow`, { token: bob.token });
  assert.equal((await profile(carol.uname, bob.token)).followers, 0, 'unfollow after acceptance works');
  assert.deepEqual((await api('GET', '/api/me/following', { token: bob.token })).data, []);
});

test('F3: private account — reject removes the request and the requester can try again later', async () => {
  const rq = await api('POST', `/api/users/${carol.user.id}/follow`, { token: dave.token });
  assert.deepEqual(rq.data, { following: false, requested: true });
  const rej = await api('POST', `/api/users/${dave.user.id}/follow/reject`, { token: carol.token });
  assert.equal(rej.status, 200);
  assert.deepEqual(rej.data, { rejected: true });
  assert.deepEqual((await api('GET', '/api/me/following', { token: dave.token })).data, [], 'rejected request disappears from my outgoing list');
  assert.equal((await notifs(carol.token)).filter(n => n.type === 'follow_request' && n.actor_id === dave.user.id).length, 0);
  const acc = await api('POST', `/api/users/${dave.user.id}/follow/accept`, { token: carol.token });
  assert.equal(acc.status, 404, 'nothing pending to accept after a rejection');
  assert.equal((await profile(carol.uname, dave.token)).followers, 0);
  const again = await api('POST', `/api/users/${carol.user.id}/follow`, { token: dave.token });
  assert.deepEqual(again.data, { following: false, requested: true }, 'a rejected requester may send a new request');
  await api('DELETE', `/api/users/${carol.user.id}/follow`, { token: dave.token }); // withdraw the pending request
  assert.equal((await notifs(carol.token)).filter(n => n.type === 'follow_request' && n.actor_id === dave.user.id).length, 0, 'withdrawing a request clears it from the owner’s notifications');
  await api('PATCH', '/api/me/settings', { token: carol.token, json: { is_private: false } });
});

test('F4: blocking removes follows both ways and refuses new follows', async () => {
  const f = await api('POST', `/api/users/${alice.user.id}/follow`, { token: dave.token });
  assert.deepEqual(f.data, { following: true, requested: false });
  await api('POST', `/api/users/${dave.uname}/block`, { token: alice.token, json: {} });
  const seenByDave = await api('GET', '/api/users/' + alice.uname, { token: dave.token });
  assert.equal(seenByDave.status, 404, 'the blocked account can no longer see the profile');
  assert.equal((await profile(alice.uname, bob.token)).followers, 0, 'block removes the follower');
  assert.equal((await api('GET', `/api/users/${alice.uname}/followers`, { token: alice.token })).data.length, 0, 'follower list is clean');
  assert.deepEqual((await api('GET', '/api/me/following', { token: dave.token })).data, [], 'blocked account is gone from my following list');
  assert.equal((await notifs(alice.token)).filter(n => n.type === 'follow' && n.actor_id === dave.user.id).length, 0);
  const tryAgain = await api('POST', `/api/users/${alice.user.id}/follow`, { token: dave.token });
  assert.equal(tryAgain.status, 403);
  assert.equal(tryAgain.data.error, 'blocked');
  await api('DELETE', `/api/users/${dave.uname}/block`, { token: alice.token });
});

test('F5: /api/me/following is private to the signed-in account', async () => {
  const anon = await api('GET', '/api/me/following');
  assert.equal(anon.status, 401);
  const a = await api('GET', '/api/me/following', { token: alice.token });
  assert.equal(a.status, 200);
  assert.ok(Array.isArray(a.data));
  assert.ok(!a.data.some(x => x.username === alice.uname), 'never lists yourself');
});

// ---- front-end follow logic (the real functions from public/app.js executed in a vm with DOM/API stand-ins) ----
const APP_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
function sliceApp(startMarker, endMarker) {
  const a = APP_SRC.indexOf(startMarker), b = APP_SRC.indexOf(endMarker, a + 1);
  assert.ok(a >= 0 && b > a, 'marker not found in app.js: ' + startMarker);
  return APP_SRC.slice(a, b);
}
const flush = () => new Promise(r => setTimeout(r, 20));

test('F6: accepting/rejecting a follow request changes my follower count only, never my outgoing follow state', async () => {
  const src = sliceApp("document.addEventListener('click', function (e) {\n  var b = e.target.closest('[data-freq]');", "\nfunction askLogout()");
  async function run(act, uid, seedFollowing, seedFollowers, apiOk = true) {
    const handlers = [];
    const calls = { api: [], toasts: [], reloads: [] };
    const state = { following: Object.assign({}, seedFollowing), requested: {}, followBusy: {} };
    const ME = { stats: { followers: seedFollowers, following: 7 } };
    const ctx = {
      document: { addEventListener: (t, fn) => handlers.push(fn) },
      state, ME, NOTIFS: [{ actor_id: uid, actor_username: 'requester', type: 'follow_request' }],
      token: () => 'tok', tr: k => k, fmt: n => String(n), $: () => null,
      jsonOf: r => r.json().catch(() => null),
      syncFollowUI: () => { throw new Error('must not touch outgoing Follow buttons'); },
      toast: (m, k) => calls.toasts.push([m, k]),
      api: (p, m, body) => { calls.api.push([p, m, body]); return Promise.resolve({ ok: apiOk, status: apiOk ? 200 : 500, json: () => Promise.resolve(apiOk ? { ok: true } : { error: 'x' }) }); },
      loadNotifications: () => calls.reloads.push('notifications'), loadPosts: () => calls.reloads.push('posts'),
      loadProfile: () => calls.reloads.push('profile'), loadDirectory: () => calls.reloads.push('directory'),
    };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    assert.equal(handlers.length, 1, 'one delegated click handler for [data-freq]');
    const btn = { disabled: false, getAttribute: k => (k === 'data-freq' ? act : k === 'data-uid' ? String(uid) : null) };
    handlers[0]({ target: { closest: sel => (sel === '[data-freq]' ? btn : null) } });
    await flush();
    return { state, ME, calls, btn };
  }

  // Alice accepts bob's request: bob follows alice now. Alice does NOT follow bob.
  let r = await run('accept', 42, { carl: true }, 3);
  assert.equal(r.calls.api[0][0], '/api/users/42/follow/accept');
  assert.ok(!r.state.following.bob && !r.state.following['42'], 'accepting must not mark the requester as someone I follow');
  Object.keys(r.state.following).forEach(k => assert.equal(r.state.requested[k], undefined, 'accepting must not create outgoing request state'));
  assert.equal(r.ME.stats.followers, 4, 'my follower count goes up by one');
  assert.equal(r.ME.stats.following, 7, 'my following count is untouched');
  assert.deepEqual(r.calls.toasts, [['followAccepted', 'ok']]);
  assert.ok(r.calls.reloads.includes('profile'), 'counts are reconciled from the server afterwards');

  // Alice rejects dave's request while she genuinely follows carl: carl's Follow state must survive.
  r = await run('reject', 43, { carl: true }, 5);
  assert.equal(r.calls.api[0][0], '/api/users/43/follow/reject');
  assert.equal(r.state.following.carl, true, 'rejecting a request must not clear an unrelated outgoing follow');
  assert.equal(r.state.following['43'], undefined);
  assert.equal(r.ME.stats.followers, 5, 'rejecting does not change my follower count');

  // Failure leaves the button usable and shows the error toast.
  r = await run('accept', 44, {}, 5, false);
  assert.equal(r.btn.disabled, false);
  assert.deepEqual(r.calls.toasts, [['followFail', 'err']]);
  assert.equal(r.ME.stats.followers, 5);
});

test('F7: toggleFollow moves the Following counter up on follow and down on unfollow, and rolls back on failure', async () => {
  const src = sliceApp('function toggleFollow(username, uid) {', '\nfunction syncFollowUI(');
  const state = { following: {}, requested: {}, followBusy: {} };
  const ME = { stats: { following: 2, followers: 0 } };
  const apiCalls = [];
  let reply = () => ({ ok: true, status: 200, body: { following: true, requested: false } });
  const ctx = {
    state, ME, USERS: {}, USER_IDS: {},
    token: () => 'tok', tr: k => k, toast: () => {}, fmt: n => String(n), $: () => null,
    syncFollowUI: () => {}, renderRail: () => {},
    jsonOf: r => r.json().catch(() => null),
    api: (p, m, body) => { apiCalls.push([p, m]); const x = reply(m); return Promise.resolve({ ok: x.ok, status: x.status, json: () => Promise.resolve(x.body) }); },
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis.toggleFollow = toggleFollow;', ctx);

  ctx.toggleFollow('alice', 5); await flush();
  assert.equal(state.following.alice, true);
  assert.equal(ME.stats.following, 3, 'following someone increments the Following counter');
  assert.deepEqual(apiCalls.pop(), ['/api/users/5/follow', 'POST']);
  assert.deepEqual(Object.keys(state.followBusy), [], 'in-flight guard is released');

  // Private account: the request is pending, not counted as following.
  reply = () => ({ ok: true, status: 200, body: { following: false, requested: true } });
  ctx.toggleFollow('priv', 6); await flush();
  assert.equal(state.requested.priv, true);
  assert.equal(state.following.priv, false);
  assert.equal(ME.stats.following, 3, 'a pending request does not change the Following counter');

  // Unfollow: counter goes back down.
  reply = () => ({ ok: true, status: 200, body: { following: false } });
  ctx.toggleFollow('alice', 5); await flush();
  assert.equal(state.following.alice, false);
  assert.equal(ME.stats.following, 2, 'unfollowing decrements the Following counter');
  assert.deepEqual(apiCalls.pop(), ['/api/users/5/follow', 'DELETE']);

  // Failed follow: the optimistic state is rolled back, the counter is not moved and the guard is released.
  reply = () => ({ ok: false, status: 500, body: { error: 'x' } });
  ctx.toggleFollow('bob', 8); await flush();
  assert.equal(state.following.bob, false, 'optimistic follow is rolled back');
  assert.equal(ME.stats.following, 2);
  assert.deepEqual(Object.keys(state.followBusy), []);
});
