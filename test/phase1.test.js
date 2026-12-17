'use strict';
// Phase 1 checks: notification read state, comment deletion permissions, follower/following lists
// with the private-account lock and blocks. Runs against the disposable test database (DATABASE_URL).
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
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-phase1-uploads-')),
  RATE_LIMIT_LOGIN: '1000',
  RATE_LIMIT_REGISTER: '1000',
  RATE_LIMIT_API: '100000',
  RATE_LIMIT_WRITE: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';

const { createApp } = require('../src/server');
let ctx, base;
const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
async function R(method, p, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, data };
}
async function reg(username) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: PW, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
async function makePost(tok, caption) {
  const r = await R('POST', '/api/posts', { token: tok, json: { kind: 'text', caption } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

let ann, ben, cid, dan;

before(async () => {
  ctx = await createApp(BASE_ENV);
  const srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  ctx.srv = srv;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, user_blocks, reports RESTART IDENTITY CASCADE`);
  ann = await reg('ann');
  ben = await reg('ben');
  cid = await reg('cid');
  dan = await reg('dan');
});

after(async () => {
  if (ctx) { ctx.srv.close(); await ctx.pool.end(); }
});

test('notifications: mark one or all as read, only for the owner', async () => {
  const post = await makePost(ann.token, 'notif target');
  await R('POST', `/api/posts/${post.id}/like`, { token: ben.token, json: {} });
  await R('POST', `/api/posts/${post.id}/like`, { token: cid.token, json: {} });
  let n = await R('GET', '/api/notifications', { token: ann.token });
  const unread = n.data.filter(x => x.type === 'like' && !x.is_read);
  assert.ok(unread.length >= 2, 'expected two unread like notifications, got ' + JSON.stringify(n.data.map(x => [x.type, x.is_read])));
  // Another user cannot mark ann's notification as read.
  const foreign = await R('POST', '/api/notifications/read', { token: dan.token, json: { id: unread[0].id } });
  assert.equal(foreign.status, 200);
  assert.equal(foreign.data.marked, 0);
  // Mark exactly one.
  const one = await R('POST', '/api/notifications/read', { token: ann.token, json: { id: unread[0].id } });
  assert.equal(one.status, 200);
  assert.equal(one.data.marked, 1);
  n = await R('GET', '/api/notifications', { token: ann.token });
  assert.equal(n.data.find(x => x.id === unread[0].id).is_read, true);
  assert.equal(n.data.find(x => x.id === unread[1].id).is_read, false);
  // Mark all.
  const all = await R('POST', '/api/notifications/read', { token: ann.token, json: {} });
  assert.equal(all.status, 200);
  assert.ok(all.data.marked >= 1);
  n = await R('GET', '/api/notifications', { token: ann.token });
  assert.ok(n.data.every(x => x.is_read), 'all notifications should be read');
  const anon = await R('POST', '/api/notifications/read', { json: {} });
  assert.equal(anon.status, 401);
});

test('comments: delete is limited to the comment author and the post owner, and hides the comment', async () => {
  const post = await makePost(ann.token, 'comment target');
  const b = await R('POST', `/api/posts/${post.id}/comments`, { token: ben.token, json: { body: 'ben comment' } });
  assert.equal(b.status, 201);
  const c = await R('POST', `/api/posts/${post.id}/comments`, { token: cid.token, json: { body: 'cid comment' } });
  assert.equal(c.status, 201);
  // Stranger (dan) cannot delete.
  const stranger = await R('DELETE', `/api/posts/${post.id}/comments/${b.data.id}`, { token: dan.token });
  assert.equal(stranger.status, 403);
  // Ben deletes his own comment.
  const own = await R('DELETE', `/api/posts/${post.id}/comments/${b.data.id}`, { token: ben.token });
  assert.equal(own.status, 200);
  let list = await R('GET', `/api/posts/${post.id}/comments`, { token: ann.token });
  assert.ok(!list.data.some(x => x.id === b.data.id), 'deleted comment must not be listed');
  assert.ok(list.data.some(x => x.id === c.data.id));
  // Post owner (ann) deletes cid's comment.
  const asOwner = await R('DELETE', `/api/posts/${post.id}/comments/${c.data.id}`, { token: ann.token });
  assert.equal(asOwner.status, 200);
  list = await R('GET', `/api/posts/${post.id}/comments`, { token: ann.token });
  assert.equal(list.data.length, 0);
  // Deleting again is a 404.
  const again = await R('DELETE', `/api/posts/${post.id}/comments/${c.data.id}`, { token: ann.token });
  assert.equal(again.status, 404);
  // A comment author cannot delete a comment on someone else's post by the post owner... ben tries to delete ann's comment on ann's post.
  const a = await R('POST', `/api/posts/${post.id}/comments`, { token: ann.token, json: { body: 'ann comment' } });
  const cross = await R('DELETE', `/api/posts/${post.id}/comments/${a.data.id}`, { token: ben.token });
  assert.equal(cross.status, 403);
  const anon = await R('DELETE', `/api/posts/${post.id}/comments/${a.data.id}`);
  assert.equal(anon.status, 401);
});

test('followers and following lists follow accepted follows, the private lock and blocks', async () => {
  const f1 = await R('POST', `/api/users/${ann.id}/follow`, { token: ben.token, json: {} });
  const f2 = await R('POST', `/api/users/${ann.id}/follow`, { token: cid.token, json: {} });
  assert.equal(f1.status, 200); assert.equal(f2.status, 200);
  let fol = await R('GET', `/api/users/${ann.username}/followers`, { token: dan.token });
  assert.equal(fol.status, 200);
  assert.deepEqual(fol.data.map(u => u.username).sort(), ['ben', 'cid']);
  assert.ok(!('password_hash' in fol.data[0]) && !('token_version' in fol.data[0]));
  const following = await R('GET', `/api/users/${ben.username}/following`, { token: dan.token });
  assert.deepEqual(following.data.map(u => u.username), ['ann']);
  // Private account: locked for a non-follower, visible for an accepted follower and the owner.
  await R('PATCH', '/api/me/settings', { token: ann.token, json: { is_private: true } });
  const lockedForDan = await R('GET', `/api/users/${ann.username}/followers`, { token: dan.token });
  assert.equal(lockedForDan.status, 200);
  assert.deepEqual(lockedForDan.data, []);
  const ownerView = await R('GET', `/api/users/${ann.username}/followers`, { token: ann.token });
  assert.deepEqual(ownerView.data.map(u => u.username).sort(), ['ben', 'cid']);
  const followerView = await R('GET', `/api/users/${ann.username}/followers`, { token: ben.token });
  assert.deepEqual(followerView.data.map(u => u.username).sort(), ['ben', 'cid']);
  // A pending requester does not unlock the list.
  const f3 = await R('POST', `/api/users/${ann.id}/follow`, { token: dan.token, json: {} });
  assert.equal(f3.data.requested, true);
  const pendingView = await R('GET', `/api/users/${ann.username}/followers`, { token: dan.token });
  assert.deepEqual(pendingView.data, []);
  // Blocking hides the blocked user from the list and returns 404 to them.
  await R('POST', `/api/users/${cid.username}/block`, { token: ann.token, json: {} });
  const afterBlock = await R('GET', `/api/users/${ann.username}/followers`, { token: ann.token });
  assert.deepEqual(afterBlock.data.map(u => u.username), ['ben']);
  const blockedView = await R('GET', `/api/users/${ann.username}/followers`, { token: cid.token });
  assert.equal(blockedView.status, 404);
  const missing = await R('GET', '/api/users/nobody_here/followers', { token: ann.token });
  assert.equal(missing.status, 404);
});
