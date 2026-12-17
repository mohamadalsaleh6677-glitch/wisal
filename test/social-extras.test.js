'use strict';
// Stage 2.1 backend features: collections, pinned posts, post views, close friends, story audience
// (public/followers/close_friends/custom + hide-from), story archive/reshare, device sessions,
// personal data export, profile cover and public share-preview pages. Every route enforces
// ownership and privacy on the server; these tests exercise two separate accounts throughout.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const SECRET = crypto.randomBytes(24).toString('hex');
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-extras-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_PUBLIC: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const { createApp } = require('../src/server');

let ctx, srv, base;
const clean = async pool => pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
  messages, media_files, media_access, user_blocks, reports, user_sessions, conversation_prefs RESTART IDENTITY CASCADE`);

async function R(method, p, { token, json, form } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}
async function reg(username) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: PW, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
async function login(username) {
  const r = await R('POST', '/api/auth/login', { json: { username, password: PW } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
function storyForm(fields = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'story.png');
  return fd;
}
async function makePost(u, caption = 'hello extras') {
  const r = await R('POST', '/api/posts', { token: u.token, json: { caption } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.id;
}

before(async () => {
  ctx = await createApp(ENV);
  srv = http.createServer(ctx.app);
  ctx.realtime.attach(srv);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => {
  try { ctx.realtime.close(); } catch (e) {}
  await new Promise(resolve => srv.close(resolve));
  await ctx.pool.end();
});

test('collections: create, duplicate name, add saved post, list, remove, delete — owner only', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_alice'), bob = await reg('cx_bob');
  const postId = await makePost(alice, 'collection target');
  // validation
  assert.equal((await R('POST', '/api/collections', { token: alice.token, json: { name: '' } })).status, 400);
  assert.equal((await R('POST', '/api/collections', { token: alice.token, json: { name: 'x'.repeat(41) } })).status, 400);
  const c1 = await R('POST', '/api/collections', { token: alice.token, json: { name: 'Favorites' } });
  assert.equal(c1.status, 201, JSON.stringify(c1.data));
  assert.equal(c1.data.items, 0);
  // duplicate (case-insensitive) rejected for the same owner
  assert.equal((await R('POST', '/api/collections', { token: alice.token, json: { name: 'favorites' } })).status, 409);
  // adding a visible post also saves it, and is idempotent
  const add = await R('POST', `/api/collections/${c1.data.id}/items`, { token: alice.token, json: { post_id: postId } });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  assert.equal(add.data.added, true);
  const add2 = await R('POST', `/api/collections/${c1.data.id}/items`, { token: alice.token, json: { post_id: postId } });
  assert.equal(add2.data.added, false);
  const saves = await R('GET', '/api/me/saves', { token: alice.token });
  assert.ok(saves.data.includes(postId), 'post was auto-saved');
  // listing shows the item with its media metadata
  const list = await R('GET', `/api/collections/${c1.data.id}`, { token: alice.token });
  assert.equal(list.status, 200);
  assert.equal(list.data.items.length, 1);
  assert.equal(list.data.items[0].post_id, postId);
  assert.equal((await R('GET', '/api/collections', { token: alice.token })).data[0].items, 1);
  // another user cannot read, add to, rename or delete the collection (404, no existence leak)
  assert.equal((await R('GET', `/api/collections/${c1.data.id}`, { token: bob.token })).status, 404);
  assert.equal((await R('POST', `/api/collections/${c1.data.id}/items`, { token: bob.token, json: { post_id: postId } })).status, 404);
  assert.equal((await R('PATCH', `/api/collections/${c1.data.id}`, { token: bob.token, json: { name: 'hacked' } })).status, 404);
  assert.equal((await R('DELETE', `/api/collections/${c1.data.id}`, { token: bob.token })).status, 404);
  assert.equal((await R('GET', '/api/collections', { token: bob.token })).data.length, 0);
  // renaming works for the owner
  assert.equal((await R('PATCH', `/api/collections/${c1.data.id}`, { token: alice.token, json: { name: 'Best' } })).status, 200);
  // removing the item is owner-only
  assert.equal((await R('DELETE', `/api/collections/${c1.data.id}/items/${postId}`, { token: bob.token })).status, 404);
  assert.equal((await R('DELETE', `/api/collections/${c1.data.id}/items/${postId}`, { token: alice.token })).status, 200);
  assert.equal((await R('DELETE', `/api/collections/${c1.data.id}`, { token: alice.token })).status, 200);
  assert.equal((await R('GET', '/api/collections', { token: alice.token })).data.length, 0);
});

test('collections refuse posts the viewer is not allowed to see (private account, non-follower)', async () => {
  await clean(ctx.pool);
  const owner = await reg('cx_priv'), fan = await reg('cx_fan');
  const postId = await makePost(owner, 'secret post');
  assert.equal((await R('PATCH', '/api/me/settings', { token: owner.token, json: { is_private: true } })).status, 200);
  const col = await R('POST', '/api/collections', { token: fan.token, json: { name: 'Mine' } });
  const add = await R('POST', `/api/collections/${col.data.id}/items`, { token: fan.token, json: { post_id: postId } });
  assert.equal(add.status, 404, 'private post cannot be added by a non-follower');
});

test('pinned posts: owner-only, max 3, profile exposes pinned ids only for visible profiles', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_pin_a'), bob = await reg('cx_pin_b'), viewer = await reg('cx_pin_v');
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await makePost(alice, 'pin candidate ' + i));
  assert.equal((await R('POST', `/api/posts/${ids[0]}/pin`, { token: bob.token })).status, 403, 'non-owner cannot pin');
  for (let i = 0; i < 3; i++) assert.equal((await R('POST', `/api/posts/${ids[i]}/pin`, { token: alice.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${ids[3]}/pin`, { token: alice.token })).status, 400, 'fourth pin refused');
  assert.equal((await R('POST', `/api/posts/${ids[0]}/pin`, { token: alice.token })).status, 200, 're-pinning an existing pin is idempotent');
  const prof = await R('GET', '/api/users/cx_pin_a', { token: viewer.token });
  assert.equal(prof.status, 200);
  assert.equal(prof.data.pinned.length, 3);
  assert.ok(ids.slice(0, 3).every(id => prof.data.pinned.includes(id)));
  assert.equal((await R('DELETE', `/api/posts/${ids[0]}/pin`, { token: bob.token })).status, 403);
  assert.equal((await R('DELETE', `/api/posts/${ids[0]}/pin`, { token: alice.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${ids[3]}/pin`, { token: alice.token })).status, 200, 'slot freed after unpin');
  assert.equal((await R('DELETE', `/api/posts/${ids[3]}/pin`, { token: alice.token })).status, 200);
  // locked (private) profile never exposes pinned ids to non-followers
  await R('PATCH', '/api/me/settings', { token: alice.token, json: { is_private: true } });
  const locked = await R('GET', '/api/users/cx_pin_a', { token: viewer.token });
  assert.equal(locked.data.locked, true);
  assert.deepEqual(locked.data.pinned, []);
});

test('post views: one count per signed-in viewer, anonymous counts per request, feed exposes view_count', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_view_a'), viewer = await reg('cx_view_v');
  const postId = await makePost(alice, 'view me');
  const v1 = await R('POST', `/api/posts/${postId}/view`, { token: viewer.token });
  assert.equal(v1.status, 200);
  assert.equal(v1.data.counted, true);
  assert.equal(v1.data.views, 1);
  const v2 = await R('POST', `/api/posts/${postId}/view`, { token: viewer.token });
  assert.equal(v2.data.counted, false, 'same viewer is not counted twice');
  assert.equal(v2.data.views, 1);
  const anon = await R('POST', `/api/posts/${postId}/view`, {});
  assert.equal(anon.status, 200);
  assert.equal(anon.data.views, 2);
  const feed = await R('GET', '/api/posts?limit=10', { token: viewer.token });
  const row = feed.data.find(p => p.id === postId);
  assert.ok(row && row.view_count === 2, 'feed includes view_count');
  assert.equal((await R('POST', '/api/posts/doesnotexist/view', { token: viewer.token })).status, 404);
});

test('close friends: replace list, invalid ids filtered, self never added, auth required', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_cf_a'), bob = await reg('cx_cf_b'), ghost = { id: 99999 };
  assert.equal((await R('GET', '/api/me/close-friends')).status, 401);
  assert.equal((await R('PUT', '/api/me/close-friends', { token: alice.token, json: { ids: 'not-an-array' } })).status, 400);
  const put = await R('PUT', '/api/me/close-friends', { token: alice.token, json: { ids: [bob.id, alice.id, ghost.id, 'x'] } });
  assert.equal(put.status, 400, 'non-numeric id rejects the whole request');
  const ok = await R('PUT', '/api/me/close-friends', { token: alice.token, json: { ids: [bob.id, alice.id, ghost.id] } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data.ids, [bob.id], 'self and unknown users are dropped');
  const got = await R('GET', '/api/me/close-friends', { token: alice.token });
  assert.deepEqual(got.data.ids, [bob.id]);
  assert.equal(got.data.users[0].username, 'cx_cf_b');
  // replacing the list with an empty one clears it
  assert.deepEqual((await R('PUT', '/api/me/close-friends', { token: alice.token, json: { ids: [] } })).data.ids, []);
  assert.deepEqual((await R('GET', '/api/me/close-friends', { token: alice.token })).data.ids, []);
});

test('story audience: close_friends and custom/hide lists are enforced in listing, viewing and media access', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_st_a'), bob = await reg('cx_st_b'), carol = await reg('cx_st_c'), dave = await reg('cx_st_d');
  // bob is a close friend of alice
  assert.equal((await R('PUT', '/api/me/close-friends', { token: alice.token, json: { ids: [bob.id] } })).status, 200);
  // invalid audience is rejected before anything is stored
  assert.equal((await R('POST', '/api/stories', { token: alice.token, form: storyForm({ audience: 'everyone' }) })).status, 400);
  assert.equal((await R('POST', '/api/stories', { token: alice.token, form: storyForm({ audience: 'custom' }) })).status, 400);
  // close-friends story
  const cf = await R('POST', '/api/stories', { token: alice.token, form: storyForm({ audience: 'close_friends' }) });
  assert.equal(cf.status, 201, JSON.stringify(cf.data));
  assert.equal(cf.data.audience, 'close_friends');
  const see = async u => (await R('GET', '/api/stories', { token: u.token })).data.some(s => s.id === cf.data.id);
  assert.equal(await see(bob), true, 'close friend sees it');
  assert.equal(await see(carol), false, 'non close friend does not');
  assert.equal(await see(dave), false);
  assert.equal(await see(alice), true, 'author always sees her own story');
  assert.equal((await R('POST', `/api/stories/${cf.data.id}/view`, { token: carol.token })).status, 404, 'non-audience cannot record a view');
  assert.equal((await R('POST', `/api/stories/${cf.data.id}/view`, { token: bob.token })).status, 200);
  // media: audience story is private — bare URL denied to outsiders, signed URL / session works for the audience
  const bare = cf.data.media_path, signed = cf.data.media_url;
  assert.match(signed, /\?e=\d+&s=[a-f0-9]{64}$/);
  assert.equal((await R('GET', bare)).status, 404, 'anonymous bare access denied');
  assert.equal((await R('GET', bare, { token: carol.token })).status, 404, 'non-audience signed-in access denied');
  assert.equal((await R('GET', bare, { token: bob.token })).status, 200, 'close friend session allowed');
  assert.equal((await R('GET', signed)).status, 200, 'signed URL issued to the author works as capability');
  // custom audience with allow=[dave], hide=[bob]
  const cu = await R('POST', '/api/stories', { token: alice.token, form: storyForm({ audience: 'custom', audience_ids: [dave.id], hide_from: [bob.id] }) });
  assert.equal(cu.status, 201, JSON.stringify(cu.data));
  const seeCu = async u => (await R('GET', '/api/stories', { token: u.token })).data.some(s => s.id === cu.data.id);
  assert.equal(await seeCu(dave), true, 'allowed user sees the custom story');
  assert.equal(await seeCu(bob), false, 'hidden user (even a close friend) does not see it');
  assert.equal(await seeCu(carol), false, 'unlisted user does not see it');
  assert.equal((await R('GET', cu.data.media_path, { token: bob.token })).status, 404, 'hidden user cannot fetch the media');
  assert.equal((await R('GET', cu.data.media_path, { token: dave.token })).status, 200, 'allowed user can fetch the media');
  // followers-only story: a follower sees it, a non-follower does not
  await R('POST', `/api/users/${alice.id}/follow`, { token: carol.token });
  const fo = await R('POST', '/api/stories', { token: alice.token, form: storyForm({ audience: 'followers' }) });
  assert.equal(fo.status, 201);
  assert.equal((await R('GET', '/api/stories', { token: carol.token })).data.some(s => s.id === fo.data.id), true);
  assert.equal((await R('GET', '/api/stories', { token: dave.token })).data.some(s => s.id === fo.data.id), false);
  assert.equal((await R('GET', fo.data.media_path, { token: dave.token })).status, 404);
});

test('story archive and reshare: owner-only, keeps media, applies new audience', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_ar_a'), bob = await reg('cx_ar_b');
  const st = await R('POST', '/api/stories', { token: alice.token, form: storyForm({ audience: 'public' }) });
  assert.equal(st.status, 201);
  await R('POST', `/api/stories/${st.data.id}/view`, { token: bob.token });
  const arch = await R('GET', '/api/me/stories/archive', { token: alice.token });
  assert.equal(arch.status, 200);
  const mine = arch.data.find(s => s.id === st.data.id);
  assert.ok(mine, 'own story appears in archive');
  assert.equal(mine.views, 1);
  assert.ok(mine.media_url && /\?e=/.test(mine.media_url), 'archive returns signed media');
  assert.equal((await R('GET', '/api/me/stories/archive')).status, 401);
  assert.ok(!(await R('GET', '/api/me/stories/archive', { token: bob.token })).data.some(s => s.id === st.data.id), 'other users never see my archive');
  // reshare: owner only
  assert.equal((await R('POST', `/api/stories/${st.data.id}/reshare`, { token: bob.token, json: {} })).status, 404);
  const re = await R('POST', `/api/stories/${st.data.id}/reshare`, { token: alice.token, json: { audience: 'public' } });
  assert.equal(re.status, 201, JSON.stringify(re.data));
  assert.notEqual(re.data.id, st.data.id);
  assert.equal(re.data.media_path, st.data.media_path);
  assert.equal(re.data.audience, 'public');
  // shared media is still public (the original story is public)
  assert.equal((await R('GET', re.data.media_path)).status, 200);
});

test('sessions: list own devices, revoke one, revoke others — revoked token stops working immediately', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_sess_a');
  const second = await login('cx_sess_a');
  const third = await login('cx_sess_a');
  const list = await R('GET', '/api/me/sessions', { token: alice.token });
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 3);
  assert.equal(list.data.filter(s => s.current).length, 1, 'exactly one current session');
  const other = list.data.find(s => !s.current);
  assert.match(other.id, /^[a-f0-9]{12}$/);
  assert.ok(!JSON.stringify(list.data).includes(alice.token), 'token never echoed; only an opaque session prefix');
  // invalid id format rejected, unknown id 404
  assert.equal((await R('DELETE', '/api/me/sessions/not-a-prefix', { token: alice.token })).status, 400);
  assert.equal((await R('DELETE', '/api/me/sessions/000000000000', { token: alice.token })).status, 404);
  // revoke ONE other device by its opaque prefix: exactly that device's token dies, the caller stays signed in
  const other2 = list.data.find(s => !s.current);
  const del = await R('DELETE', `/api/me/sessions/${other2.id}`, { token: alice.token });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal(del.data.was_current, false);
  const alive = [];
  for (const u of [second, third]) alive.push((await R('GET', '/api/me', { token: u.token })).status);
  assert.deepEqual(alive.sort(), [200, 401], 'exactly one of the two other devices was signed out');
  assert.equal((await R('GET', '/api/me', { token: alice.token })).status, 200, 'current device stays signed in');
  assert.equal((await R('GET', '/api/me/sessions', { token: alice.token })).data.length, 2);
  // revoke-others kills everything except the current session
  const rev = await R('POST', '/api/me/sessions/revoke-others', { token: alice.token });
  assert.equal(rev.status, 200);
  assert.ok(rev.data.revoked >= 0);
  assert.equal((await R('GET', '/api/me', { token: second.token })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: third.token })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: alice.token })).status, 200);
  const after1 = await R('GET', '/api/me/sessions', { token: alice.token });
  assert.equal(after1.data.length, 1);
  assert.equal(after1.data[0].current, true);
});

test('personal data export: own data only, attachment header, auth required', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_exp_a'), bob = await reg('cx_exp_b');
  const aPost = await makePost(alice, 'alice exportable');
  const bPost = await makePost(bob, 'bob private to himself');
  const col = await R('POST', '/api/collections', { token: alice.token, json: { name: 'Exported' } });
  await R('POST', `/api/collections/${col.data.id}/items`, { token: alice.token, json: { post_id: aPost } });
  assert.equal((await R('GET', '/api/me/export')).status, 401);
  const ex = await R('GET', '/api/me/export', { token: alice.token });
  assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-disposition') || '', /attachment; filename="socia-export.json"/);
  assert.equal(ex.data.profile.username, 'cx_exp_a');
  assert.ok(ex.data.posts.some(p => p.id === aPost));
  assert.ok(!ex.data.posts.some(p => p.id === bPost), 'never includes other users posts');
  assert.deepEqual(ex.data.collections[0].post_ids, [aPost]);
  assert.ok(ex.data.saved_post_ids.includes(aPost));
  assert.equal(ex.data.profile.password_hash, undefined);
  assert.equal(ex.data.profile.token_version, undefined);
});

test('profile cover: image upload only, stored publicly, shown on the profile', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_cov_a');
  const fd = new FormData(); fd.append('media', new Blob([PNG], { type: 'image/png' }), 'cover.png');
  const up = await R('POST', '/api/me/cover', { token: alice.token, form: fd });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.match(up.data.cover_url, /^\/media\/[A-Za-z0-9_-]+$/);
  const prof = await R('GET', '/api/users/cx_cov_a');
  assert.equal(prof.data.cover_url, up.data.cover_url);
  const img = await R('GET', up.data.cover_url);
  assert.equal(img.status, 200, 'cover is public media');
  // non-image rejected (and spoofed type has no magic bytes)
  const bad = new FormData(); bad.append('media', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'evil.png');
  assert.equal((await R('POST', '/api/me/cover', { token: alice.token, form: bad })).status, 415);
  assert.equal((await R('POST', '/api/me/cover', { form: new FormData() })).status, 401);
});

test('share preview page /p/:id: public posts expose OG tags, private or missing posts leak nothing', async () => {
  await clean(ctx.pool);
  const alice = await reg('cx_og_a');
  const secretCaption = 'UNIQUE-PRIVATE-CAPTION-7788';
  const postId = await makePost(alice, secretCaption);
  const pubHtml = await R('GET', `/p/${postId}`);
  assert.equal(pubHtml.status, 200);
  const html = pubHtml.data.toString('utf8');
  assert.match(html, /og:title/);
  assert.ok(html.includes(secretCaption), 'public preview shows the caption');
  assert.ok(!/<script/i.test(html), 'no scripts on the preview page');
  assert.equal(pubHtml.headers.get('cache-control'), 'public, max-age=300');
  // author goes private → the same URL must not reveal the caption
  await R('PATCH', '/api/me/settings', { token: alice.token, json: { is_private: true } });
  const priv = await R('GET', `/p/${postId}`);
  assert.equal(priv.status, 404);
  const privHtml = priv.data.toString('utf8');
  assert.ok(!privHtml.includes(secretCaption), 'private caption never appears in the preview');
  assert.equal(priv.headers.get('cache-control'), 'no-store');
  // missing post
  assert.equal((await R('GET', '/p/nope-nope')).status, 404);
});
