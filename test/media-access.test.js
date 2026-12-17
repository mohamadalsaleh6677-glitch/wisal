'use strict';
// A2: media protection — public media stays public, private media (chat attachments, private-account or
// pending posts/stories) requires a valid HMAC-signed URL or an authorized session.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const SECRET = crypto.randomBytes(24).toString('hex');
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-media-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PW = 'Str0ng-Passw0rd-2026';

const { createApp } = require('../src/server');
const mediaAccess = require('../src/media-access');
let ctx, srv, base;

const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
async function R(method, p, { token, json, form, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('json')) data = await r.json();
  else if (ct.startsWith('image/')) data = Buffer.from(await r.arrayBuffer());
  else data = await r.text();
  return { status: r.status, headers: r.headers, data };
}
async function reg(username) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: PW, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
function imgForm(fields = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'pic.png');
  return fd;
}
async function uploadPost(token, caption = 'pic') {
  const r = await R('POST', '/api/posts', { token, form: imgForm({ kind: 'photo', caption }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
async function uploadStory(token) {
  const r = await R('POST', '/api/stories', { token, form: imgForm() });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
const nameOf = p => String(p || '').replace(/^\/media\//, '').split('?')[0];

before(async () => {
  ctx = await createApp(ENV);
  srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, conversation_prefs RESTART IDENTITY CASCADE`);
});
after(async () => { if (srv) srv.close(); if (ctx) await ctx.pool.end(); });

test('public post media and avatars stay public and are registered with owner/context', async () => {
  const u = await reg('mp_pub');
  const av = await R('POST', '/api/me/avatar', { token: u.token, form: imgForm() });
  assert.equal(av.status, 200, JSON.stringify(av.data));
  assert.equal((await R('GET', av.data.avatar_url)).status, 200, 'avatars remain public');
  const avRow = (await ctx.pool.query('SELECT owner_id, context FROM media_access WHERE name=$1', [nameOf(av.data.avatar_url)])).rows[0];
  assert.deepEqual(avRow, { owner_id: u.id, context: 'avatar' });

  const p = await uploadPost(u.token, 'public post');
  assert.match(p.media_path, /^\/media\/[a-f0-9]{32}$/);
  assert.equal(p.media_url, p.media_path, 'public media_url is the canonical path');
  const g = await R('GET', p.media_path);
  assert.equal(g.status, 200);
  assert.match(g.headers.get('cache-control'), /public/);
  const row = (await ctx.pool.query('SELECT owner_id, context FROM media_access WHERE name=$1', [nameOf(p.media_path)])).rows[0];
  assert.deepEqual(row, { owner_id: u.id, context: 'post' });
  const feed = await R('GET', '/api/posts?limit=100');
  const fp = feed.data.find(x => x.id === p.id);
  assert.equal(fp.media_url, p.media_path);
  assert.equal(Object.prototype.hasOwnProperty.call(fp, '_author_private'), false, 'internal column must not leak');
});

test('private-account post and story media require a signature or an authorized session', async () => {
  const owner = await reg('mp_priv'), fan = await reg('mp_fan'), stranger = await reg('mp_stranger');
  assert.equal((await R('PATCH', '/api/me/settings', { token: owner.token, json: { is_private: true } })).status, 200);
  const p = await uploadPost(owner.token, 'private pic');
  assert.match(p.media_url, /^\/media\/[a-f0-9]{32}\?e=\d+&s=[a-f0-9]{64}$/, 'owner gets a signed URL for private media');
  const bare = '/media/' + nameOf(p.media_path);

  assert.equal((await R('GET', bare)).status, 404, 'anonymous bare access denied');
  assert.equal((await R('GET', bare, { token: stranger.token })).status, 404, 'stranger denied');
  assert.equal((await R('GET', bare, { token: owner.token })).status, 200, 'owner session allowed');
  const viaSigned = await R('GET', p.media_url);
  assert.equal(viaSigned.status, 200);
  assert.match(viaSigned.headers.get('cache-control'), /private/);
  assert.equal((await R('GET', bare, { token: fan.token })).status, 404, 'pending follower denied');

  // Follow request -> accept -> accepted follower can see the post and its media.
  assert.equal((await R('POST', `/api/users/${owner.id}/follow`, { token: fan.token })).status, 200);
  assert.equal((await R('POST', `/api/users/${fan.id}/follow/accept`, { token: owner.token })).status, 200);
  assert.equal((await R('GET', bare, { token: fan.token })).status, 200, 'accepted follower session allowed');
  const feed = await R('GET', '/api/posts?limit=100', { token: fan.token });
  const fp = feed.data.find(x => x.id === p.id);
  assert.ok(fp, 'accepted follower sees private post');
  assert.match(fp.media_url, /\?e=\d+&s=[a-f0-9]{64}$/);
  assert.equal((await R('GET', fp.media_url)).status, 200, 'signed URL works without an Authorization header');
  const strangerFeed = await R('GET', '/api/posts?limit=100', { token: stranger.token });
  assert.ok(!strangerFeed.data.some(x => x.id === p.id));
  assert.equal((await R('GET', bare, { token: stranger.token })).status, 404);

  // Story media follows the same rule.
  const st = await uploadStory(owner.token);
  const stBare = '/media/' + nameOf(st.media_path);
  assert.match(st.media_url, /\?e=\d+&s=[a-f0-9]{64}$/);
  assert.equal((await R('GET', stBare)).status, 404);
  assert.equal((await R('GET', stBare, { token: stranger.token })).status, 404);
  assert.equal((await R('GET', stBare, { token: fan.token })).status, 200);
  const stories = await R('GET', '/api/stories', { token: fan.token });
  const fsRow = stories.data.find(x => x.id === st.id);
  assert.ok(fsRow && /\?e=\d+&s=/.test(fsRow.media_url), 'follower receives a signed story media URL');
  assert.equal((await R('GET', fsRow.media_url)).status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(fsRow, '_author_private'), false);
  const strangerStories = await R('GET', '/api/stories', { token: stranger.token });
  assert.ok(!strangerStories.data.some(x => x.id === st.id));

  // Toggling the account back to public re-opens the same media (scope is derived from live rows).
  assert.equal((await R('PATCH', '/api/me/settings', { token: owner.token, json: { is_private: false } })).status, 200);
  assert.equal((await R('GET', bare)).status, 200, 'public again after leaving private mode');
});

test('signed URLs reject tampering and expiry', async () => {
  const name = 'abcdef0123456789abcdef0123456789';
  const good = mediaAccess.signMediaName(name, { secret: SECRET, ttlSec: 60 });
  assert.equal(mediaAccess.verifyMediaSignature(name, good.e, good.s, { secret: SECRET }), true);
  assert.equal(mediaAccess.verifyMediaSignature(name, good.e, good.s, { secret: 'other-secret' }), false);
  assert.equal(mediaAccess.verifyMediaSignature(name, good.e + 1, good.s, { secret: SECRET }), false);
  assert.equal(mediaAccess.verifyMediaSignature(name, good.e, good.s.slice(0, -1) + (good.s.endsWith('0') ? '1' : '0'), { secret: SECRET }), false);
  assert.equal(mediaAccess.verifyMediaSignature(name, good.e, good.s, { secret: SECRET, nowMs: Date.now() + 120000 }), false, 'expired signature rejected');

  // HTTP level: private post media with expired / tampered signatures -> 404, valid -> 200.
  const u = await reg('mp_sig');
  await R('PATCH', '/api/me/settings', { token: u.token, json: { is_private: true } });
  const p = await uploadPost(u.token, 'for sig test');
  const n = nameOf(p.media_path);
  const bare = '/media/' + n;
  const expired = mediaAccess.signedMediaPath(bare, { secret: SECRET, ttlSec: 60, nowMs: Date.now() - 3600 * 1000 });
  assert.equal((await R('GET', expired)).status, 404);
  const valid = mediaAccess.signedMediaPath(bare, { secret: SECRET, ttlSec: 60 });
  const bad = valid.replace(/s=([a-f0-9]{63})[a-f0-9]$/, 's=$1' + (valid.endsWith('0') ? '1' : '0'));
  assert.equal((await R('GET', bad)).status, 404);
  assert.equal((await R('GET', valid)).status, 200);
  // Range requests keep working through the signature (video seeking in private chats).
  const rng = await R('GET', valid, { headers: { Range: 'bytes=0-3' } });
  assert.equal(rng.status, 206);
});

test('chat attachments are private: only participants (session or signed URL) can fetch them', async () => {
  const a = await reg('mp_chat_a'), b = await reg('mp_chat_b'), c = await reg('mp_chat_c');
  const r = await R('POST', '/api/messages', { token: a.token, form: imgForm({ to_id: b.id, body: '' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.kind, 'image');
  assert.match(r.data.media_path, /^\/media\/[a-f0-9]{32}$/);
  assert.match(r.data.media_url, /^\/media\/[a-f0-9]{32}\?e=\d+&s=[a-f0-9]{64}$/);
  const bare = r.data.media_path;

  assert.equal((await R('GET', bare)).status, 404, 'anonymous cannot fetch chat attachment');
  assert.equal((await R('GET', bare, { token: a.token })).status, 200, 'sender allowed');
  assert.equal((await R('GET', bare, { token: b.token })).status, 200, 'recipient allowed');
  assert.equal((await R('GET', bare, { token: c.token })).status, 404, 'third party denied');
  const signed = await R('GET', r.data.media_url);
  assert.equal(signed.status, 200);
  assert.match(signed.headers.get('cache-control'), /private/);
  const tampered = r.data.media_url.replace(/s=([a-f0-9]{63})[a-f0-9]$/, 's=$1' + (r.data.media_url.endsWith('0') ? '1' : '0'));
  assert.equal((await R('GET', tampered)).status, 404);

  const conv = await R('GET', `/api/messages?with=${a.id}`, { token: b.token });
  assert.equal(conv.status, 200);
  const msg = conv.data.find(m => m.id === r.data.id);
  assert.ok(msg);
  assert.equal(msg.media_path, bare, 'stored canonical path is preserved');
  assert.match(msg.media_url, /\?e=\d+&s=[a-f0-9]{64}$/);
  assert.equal((await R('GET', msg.media_url)).status, 200);

  const regRow = (await ctx.pool.query('SELECT owner_id, context FROM media_access WHERE name=$1', [nameOf(bare)])).rows[0];
  assert.deepEqual(regRow, { owner_id: a.id, context: 'chat' });
});

test('group chat attachments are limited to group members', async () => {
  const a = await reg('mp_grp_a'), b = await reg('mp_grp_b'), c = await reg('mp_grp_c');
  const g = await R('POST', '/api/groups', { token: a.token, json: { name: 'media group', member_ids: [b.id] } });
  assert.equal(g.status, 201, JSON.stringify(g.data));
  const gid = g.data.id;
  const r = await R('POST', `/api/groups/${gid}/messages`, { token: a.token, form: imgForm({ body: '' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const bare = r.data.media_path;
  assert.match(r.data.media_url, /\?e=\d+&s=[a-f0-9]{64}$/);
  assert.equal((await R('GET', bare)).status, 404);
  assert.equal((await R('GET', bare, { token: a.token })).status, 200);
  assert.equal((await R('GET', bare, { token: b.token })).status, 200, 'group member allowed');
  assert.equal((await R('GET', bare, { token: c.token })).status, 404, 'non-member denied');
  assert.equal((await R('GET', r.data.media_url)).status, 200, 'signed URL works');
  const list = await R('GET', `/api/groups/${gid}/messages`, { token: b.token });
  assert.equal(list.status, 200);
  const m = list.data.find(x => x.id === r.data.id);
  assert.ok(m && m.media_url && /\?e=\d+&s=/.test(m.media_url), 'group message list includes signed URL');
});

test('unreferenced media rows are denied to everyone by default', async () => {
  const u = await reg('mp_orphan');
  const name = 'ffffffffffffffffffffffffffffffff';
  await ctx.pool.query("INSERT INTO media_files(name,user_id,content_type,size,data) VALUES($1,$2,'image/png',$3,$4)", [name, u.id, PNG.length, PNG]);
  assert.equal((await R('GET', '/media/' + name)).status, 404);
  assert.equal((await R('GET', '/media/' + name, { token: u.token })).status, 404, 'not even the uploader can fetch an unreferenced file');
});

test('signed media URLs expire exactly at their advertised second (no one-second leak, no forged extension)', () => {
  const mediaAccess = require('../src/media-access');
  const secret = 'unit-test-secret';
  const name = 'abc12345deadbeef';
  // Issue at an arbitrary sub-second moment: the link is stamped with floor(now)+ttl.
  const nowMs = 1_700_000_000_950;
  const { e, s } = mediaAccess.signMediaName(name, { secret, ttlSec: 2, nowMs });
  assert.equal(e, Math.floor(nowMs / 1000) + 2);
  // Still valid just before the expiry second…
  assert.equal(mediaAccess.verifyMediaSignature(name, e, s, { secret, nowMs: (e - 1) * 1000 + 999 }), true);
  // …and rejected the moment the clock reaches it, not one second later.
  assert.equal(mediaAccess.verifyMediaSignature(name, e, s, { secret, nowMs: e * 1000 }), false, 'expiry second itself is already expired');
  assert.equal(mediaAccess.verifyMediaSignature(name, e, s, { secret, nowMs: e * 1000 + 500 }), false);
  // Extending e by one second (or any amount) invalidates the signature.
  assert.equal(mediaAccess.verifyMediaSignature(name, e + 1, s, { secret, nowMs: (e - 1) * 1000 }), false, 'e+1 with the old signature rejected');
  assert.equal(mediaAccess.verifyMediaSignature(name, e + 3600, s, { secret, nowMs: (e - 1) * 1000 }), false);
  // Tampered signature / wrong secret / malformed values stay rejected.
  const bad = (s[0] === '0' ? '1' : '0') + s.slice(1);
  assert.equal(mediaAccess.verifyMediaSignature(name, e, bad, { secret, nowMs: (e - 1) * 1000 }), false);
  assert.equal(mediaAccess.verifyMediaSignature(name, e, s, { secret: 'other', nowMs: (e - 1) * 1000 }), false);
  assert.equal(mediaAccess.verifyMediaSignature(name, 'abc', s, { secret, nowMs: (e - 1) * 1000 }), false);
});
