'use strict';
// Practical verification (Stage 0): legacy-data compatibility, signed-URL expiry / unauthorized access,
// and token/session invalidation after logout and password change.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const SECRET = crypto.randomBytes(24).toString('hex');
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-prac-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const mediaAccess = require('../src/media-access');
const { createApp } = require('../src/server');

let ctx, srv, base;
const clean = async pool => pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
  messages, media_files, media_access, user_blocks, reports, user_sessions, conversation_prefs RESTART IDENTITY CASCADE`);

async function makeApp(extra = {}) {
  const c = await createApp({ ...ENV, UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-prac-')), ...extra });
  const s = http.createServer(c.app);
  c.realtime.attach(s);
  await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  return { ctx: c, srv: s, base: `http://127.0.0.1:${s.address().port}` };
}
async function R(method, p, { token, json, form, b = base } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(b + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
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
const nameOf = p => String(p || '').replace(/^\/media\//, '').split('?')[0];
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Insert a stored media blob directly (like rows written before A2 existed: no media_access row).
async function legacyMedia(name, userId) {
  await ctx.pool.query("INSERT INTO media_files(name,user_id,content_type,size,data) VALUES($1,$2,'image/png',$3,$4)", [name, userId, PNG.length, PNG]);
}
function connectSocket(b, token) {
  return new Promise(resolve => {
    const s = io(b, { path: '/socket.io', transports: ['websocket'], reconnection: false, auth: { token } });
    const done = v => { s.removeAllListeners(); resolve(v); };
    s.on('connect', () => done({ ok: true, sock: s }));
    s.on('connect_error', e => { try { s.close(); } catch (_) {} done({ ok: false, error: e.message }); });
    setTimeout(() => done({ ok: false, error: 'timeout' }), 4000);
  });
}

before(async () => {
  ctx = await createApp(ENV);
  srv = http.createServer(ctx.app);
  ctx.realtime.attach(srv);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
  await clean(ctx.pool);
});
after(async () => { if (srv) srv.close(); if (ctx) { try { ctx.realtime.close(); } catch (e) {} await ctx.pool.end(); } });

// ---------------------------------------------------------------------------------------------------
// 1) Legacy data / accounts compatibility
// ---------------------------------------------------------------------------------------------------

test('legacy account (row created before sessions existed) logs in, gets a session row, and works', async () => {
  await clean(ctx.pool);
  const hash = await bcrypt.hash(PW, 10);
  const ins = await ctx.pool.query(
    "INSERT INTO users(username, display_name, password_hash, bio) VALUES('legacy_user','Legacy',$1,'old account') RETURNING id, token_version", [hash]);
  const id = ins.rows[0].id;
  assert.equal(ins.rows[0].token_version, 0);
  assert.equal((await ctx.pool.query('SELECT 1 FROM user_sessions WHERE user_id=$1', [id])).rowCount, 0, 'no session rows before first login');

  const login = await R('POST', '/api/auth/login', { json: { username: 'legacy_user', password: PW } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const payload = JSON.parse(Buffer.from(login.data.token.split('.')[1], 'base64url').toString());
  assert.ok(payload.sid && payload.tv === 0 && payload.id === id);
  const srow = (await ctx.pool.query('SELECT user_id, revoked_at, expires_at FROM user_sessions WHERE id=$1', [sha(payload.sid)])).rows[0];
  assert.ok(srow && srow.user_id === id && srow.revoked_at === null && new Date(srow.expires_at) > new Date());
  assert.equal((await R('GET', '/api/me', { token: login.data.token })).status, 200);
  // Legacy account can post and then log out like any other account.
  const post = await R('POST', '/api/posts', { token: login.data.token, json: { kind: 'text', caption: 'hello from legacy' } });
  assert.equal(post.status, 201, JSON.stringify(post.data));
  assert.equal((await R('POST', '/api/auth/logout', { token: login.data.token })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: login.data.token })).status, 401);
});

test('tokens issued before sessions (no sid) are anonymous on read routes and rejected on auth, sockets and private media', async () => {
  const u = await reg('legacy_tok');
  const priv = await reg('legacy_tok_priv');
  assert.equal((await R('PATCH', '/api/me/settings', { token: priv.token, json: { is_private: true } })).status, 200);
  const media = await R('POST', '/api/posts', { token: priv.token, form: imgForm({ kind: 'photo', caption: 'private legacy media' }) });
  assert.equal(media.status, 201, JSON.stringify(media.data));
  const bare = media.data.media_path;
  // Old-style token: exact payload/shape the previous code signed (no sid).
  const oldToken = jwt.sign({ id: u.id, username: u.username, tv: 0 }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });

  const me = await R('GET', '/api/me', { token: oldToken });
  assert.equal(me.status, 401);
  assert.equal(me.data.error, 'session_revoked');
  assert.equal((await R('GET', '/api/notifications', { token: oldToken })).status, 401);
  assert.equal((await R('POST', '/api/auth/refresh', { token: oldToken })).status, 401);
  assert.equal((await R('POST', '/api/posts', { token: oldToken, json: { caption: 'x' } })).status, 401, 'old token cannot write');
  const feed = await R('GET', '/api/posts', { token: oldToken });
  assert.equal(feed.status, 200, 'read routes still render for a stale token (treated as anonymous)');
  assert.equal((await R('GET', '/api/stories', { token: oldToken })).status, 200);
  assert.equal((await R('GET', bare, { token: oldToken })).status, 404, 'old token cannot unlock private media');
  const sock = await connectSocket(base, oldToken);
  assert.equal(sock.ok, false);
  assert.equal(sock.error, 'session_revoked');
});

test('legacy public post/story/avatar media without media_access rows stay public; private-account legacy media is protected', async () => {
  await clean(ctx.pool);
  const pub = await reg('leg_pub'), privAcc = await reg('leg_priv');
  assert.equal((await R('PATCH', '/api/me/settings', { token: privAcc.token, json: { is_private: true } })).status, 200);

  // Rows written by the previous version: media_files + posts/stories/users, zero media_access rows.
  const names = {
    post: 'aa' + crypto.randomBytes(15).toString('hex'),
    story: 'bb' + crypto.randomBytes(15).toString('hex'),
    privPost: 'cc' + crypto.randomBytes(15).toString('hex'),
    privStory: 'dd' + crypto.randomBytes(15).toString('hex'),
    avatar: 'ee' + crypto.randomBytes(15).toString('hex'),
  };
  for (const n of Object.values(names)) await legacyMedia(n, pub.id);
  await ctx.pool.query("INSERT INTO posts(id,user_id,kind,caption,media_path) VALUES('legacy_p1',$1,'photo','old public post',$2)", [pub.id, '/media/' + names.post]);
  await ctx.pool.query("INSERT INTO stories(id,user_id,media_path,content_type) VALUES('legacy_s1',$1,$2,'image/png')", [pub.id, '/media/' + names.story]);
  await ctx.pool.query("INSERT INTO posts(id,user_id,kind,caption,media_path) VALUES('legacy_p2',$1,'photo','old private post',$2)", [privAcc.id, '/media/' + names.privPost]);
  await ctx.pool.query("INSERT INTO stories(id,user_id,media_path,content_type) VALUES('legacy_s2',$1,$2,'image/png')", [privAcc.id, '/media/' + names.privStory]);
  await ctx.pool.query('UPDATE users SET avatar_url=$2 WHERE id=$1', [pub.id, '/media/' + names.avatar]);
  assert.equal((await ctx.pool.query("SELECT 1 FROM media_access WHERE name = ANY($1::text[])", [Object.values(names)])).rowCount, 0, 'no registry rows for legacy media');

  // Public legacy post: bare URL is public and the feed exposes it (media_url === media_path).
  assert.equal((await R('GET', '/media/' + names.post)).status, 200);
  const feedAnon = await R('GET', '/api/posts?limit=100');
  assert.equal(feedAnon.status, 200);
  const row = feedAnon.data.find(p => p.id === 'legacy_p1');
  assert.ok(row, 'legacy public post appears in the anonymous feed');
  assert.equal(row.media_url, '/media/' + names.post);
  assert.equal(row.likes, 0);
  assert.equal(row.comments, 0);
  // Public legacy story + avatar stay public too.
  assert.equal((await R('GET', '/media/' + names.story)).status, 200);
  assert.equal((await R('GET', '/media/' + names.avatar)).status, 200);
  const storiesAnon = await R('GET', '/api/stories');
  assert.equal(storiesAnon.status, 200);
  const st = storiesAnon.data.find(s => s.id === 'legacy_s1');
  assert.ok(st && st.media_url === '/media/' + names.story, 'legacy public story has a public media_url');
  assert.ok(!storiesAnon.data.some(s => s.id === 'legacy_s2'), 'legacy private-account story is hidden from anonymous');

  // Legacy private-account post/story: denied anonymously and to strangers, allowed to the owner.
  for (const n of [names.privPost, names.privStory]) {
    assert.equal((await R('GET', '/media/' + n)).status, 404, 'anonymous denied: ' + n);
    assert.equal((await R('GET', '/media/' + n, { token: pub.token })).status, 404, 'stranger denied: ' + n);
  }
  assert.equal((await R('GET', '/media/' + names.privPost, { token: privAcc.token })).status, 200, 'owner session allowed');
  assert.equal((await R('GET', '/media/' + names.privStory, { token: privAcc.token })).status, 200, 'owner session allowed (story)');
  const ownFeed = await R('GET', '/api/posts?limit=100', { token: privAcc.token });
  const prow = ownFeed.data.find(p => p.id === 'legacy_p2');
  assert.ok(prow, 'owner sees the legacy private post');
  assert.match(prow.media_url, new RegExp('^/media/' + names.privPost + '\\?e=\\d+&s=[a-f0-9]{64}$'), 'owner feed returns a signed URL for legacy private media');
  assert.equal((await R('GET', prow.media_url)).status, 200, 'signed URL for legacy private media works');

  // The registry table is not required for the policy: a stale "unknown" row does not make public media private.
  await ctx.pool.query("INSERT INTO media_access(name,owner_id,context) VALUES($1,$2,'unknown') ON CONFLICT (name) DO NOTHING", [names.post, pub.id]);
  assert.equal((await R('GET', '/media/' + names.post)).status, 200, 'scope is derived from live rows, not the registry row');
});

test('legacy conversations and attachments (rows from before A2/A3) remain readable and attachments resolve via signed URL', async () => {
  await clean(ctx.pool);
  const a = await reg('leg_chat_a'), b = await reg('leg_chat_b'), c = await reg('leg_chat_c');
  // Old text message and old image message inserted straight into messages (new optional columns left at defaults).
  await ctx.pool.query("INSERT INTO messages(id,from_id,to_id,body) VALUES('legacy_m_text',$1,$2,'old message')", [a.id, b.id]);
  const mname = 'ab' + crypto.randomBytes(15).toString('hex');
  await legacyMedia(mname, a.id);
  await ctx.pool.query(
    "INSERT INTO messages(id,from_id,to_id,body,kind,media_path,media_mime,media_name,media_size) VALUES('legacy_m_img',$1,$2,'','image',$3,'image/png','old.png',$4)",
    [a.id, b.id, '/media/' + mname, PNG.length]);
  assert.equal((await ctx.pool.query("SELECT 1 FROM media_access WHERE name=$1", [mname])).rowCount, 0, 'no registry row for the old attachment');

  // Recipient reads the old conversation: both messages are there, the old attachment gets a signed media_url.
  const conv = await R('GET', `/api/messages?with=${a.id}`, { token: b.token });
  assert.equal(conv.status, 200, JSON.stringify(conv.data));
  const oldText = conv.data.find(m => m.id === 'legacy_m_text');
  const oldImg = conv.data.find(m => m.id === 'legacy_m_img');
  assert.ok(oldText && oldText.body === 'old message' && !oldText.media_url);
  assert.ok(oldImg, 'legacy image message listed');
  assert.match(oldImg.media_url, new RegExp('^/media/' + mname + '\\?e=\\d+&s=[a-f0-9]{64}$'));
  assert.equal((await R('GET', oldImg.media_url)).status, 200, 'signed URL for the legacy attachment works');
  assert.equal((await R('GET', '/media/' + mname)).status, 404, 'legacy attachment is private without signature');
  assert.equal((await R('GET', '/media/' + mname, { token: c.token })).status, 404, 'third party denied');
  assert.equal((await R('GET', '/media/' + mname, { token: a.token })).status, 200, 'sender session allowed');
  assert.equal((await R('GET', '/media/' + mname, { token: b.token })).status, 200, 'recipient session allowed');

  // Thread list (used by the chat UI) still works with legacy rows.
  const threads = await R('GET', '/api/messages/threads', { token: b.token });
  assert.equal(threads.status, 200, JSON.stringify(threads.data));
  assert.ok(Array.isArray(threads.data) && threads.data.some(t => Number(t.user_id || t.id || (t.user && t.user.id)) === a.id), 'legacy thread listed: ' + JSON.stringify(threads.data).slice(0, 200));
});

// ---------------------------------------------------------------------------------------------------
// 2) Signed URL expiry + unauthorized access
// ---------------------------------------------------------------------------------------------------

test('private media signed URLs expire after MEDIA_URL_TTL_SEC; forging or tampering is rejected; owner session still works', async () => {
  const short = await makeApp({ MEDIA_URL_TTL_SEC: '2' });
  try {
  const S = (method, p, opts = {}) => R(method, p, { ...opts, b: short.base });
    await clean(short.ctx.pool);
    const owner = await reg('exp_owner'), fan = await reg('exp_fan'), stranger = await reg('exp_stranger');
    assert.equal((await S('PATCH', '/api/me/settings', { token: owner.token, json: { is_private: true } })).status, 200);
    const p = await S('POST', '/api/posts', { token: owner.token, form: imgForm({ kind: 'photo', caption: 'expiring' }) });
    assert.equal(p.status, 201, JSON.stringify(p.data));
    const url = p.data.media_url, bare = p.data.media_path;
    const m = /\?e=(\d+)&s=([a-f0-9]{64})$/.exec(url);
    assert.ok(m, 'signed URL shape');
    const e = Number(m[1]);
    assert.ok(e - Math.floor(Date.now() / 1000) <= 2 + 1, 'expiry about TTL seconds ahead, got ' + (e - Math.floor(Date.now() / 1000)));

    // Valid before expiry (anonymous holder of the signed link, and an unauthorized signed-in user).
    assert.equal((await S('GET', url)).status, 200);
    assert.equal((await S('GET', url, { token: stranger.token })).status, 200, 'signed URL is a capability until it expires');
    // Bare path is denied to anonymous/stranger even before expiry.
    assert.equal((await S('GET', bare)).status, 404);
    assert.equal((await S('GET', bare, { token: stranger.token })).status, 404);
    assert.equal((await S('GET', bare, { token: fan.token })).status, 404, 'unfollowed/unrelated user denied');

    // Forged variants are rejected: extended e with the old signature, tampered signature, wrong secret, absurd e.
    const tamperedSig = url.slice(0, -1) + (url.endsWith('0') ? '1' : '0');
    assert.equal((await S('GET', tamperedSig)).status, 404);
    assert.equal((await S('GET', bare + '?e=' + (e + 3600) + '&s=' + m[2])).status, 404, 'extending e invalidates the signature');
    const otherSecret = mediaAccess.signedMediaPath(bare, { secret: 'not-the-server-secret', ttlSec: 60 });
    assert.equal((await S('GET', otherSecret)).status, 404, 'URL signed with another secret rejected');
    const farFuture = mediaAccess.signMediaName(nameOf(bare), { secret: SECRET, ttlSec: 61 * 24 * 3600 });
    assert.equal((await S('GET', bare + '?e=' + farFuture.e + '&s=' + farFuture.s)).status, 404, 'absurdly long expiry rejected');
    assert.equal((await S('GET', bare + '?e=abc&s=zz')).status, 404, 'malformed signature rejected');
    // Missing media file is still 404 and leaks nothing about existence.
    assert.equal((await S('GET', '/media/ffffffffffffffffffffffffffffffff?e=1&s=00')).status, 404);

    // Wait past the TTL: the signed URL stops working, even for the owner.
    await sleep(2400);
    const expired = await S('GET', url);
    assert.equal(expired.status, 404, 'expired signed URL must be rejected');
    // An expired signature grants nothing by itself; a live, authorized session is checked separately.
    assert.equal((await S('GET', url, { token: owner.token })).status, 200, 'authorized owner session still opens its own media after link expiry');
    assert.equal((await S('GET', url, { token: stranger.token })).status, 404, 'expired signature + unauthorized session is denied');
    // Re-requesting the feed issues a fresh signed URL.
    assert.equal((await S('GET', bare, { token: owner.token })).status, 200, 'owner session still allowed after link expiry');
    const feed = await S('GET', '/api/posts?limit=10', { token: owner.token });
    const row = feed.data.find(x => x.id === p.data.id);
    assert.ok(row && /[?&]e=\d+&s=/.test(row.media_url), 'fresh feed request issues a new signed URL');
    assert.equal((await S('GET', row.media_url)).status, 200, 'freshly issued URL works');
    // Logout does not extend the capability: the signed link still expires, and the revoked token is useless.
    assert.equal((await S('POST', '/api/auth/logout', { token: owner.token })).status, 200);
    assert.equal((await S('GET', bare, { token: owner.token })).status, 404, 'revoked session cannot open private media');
  } finally {
    short.srv.close();
    try { short.ctx.realtime.close(); } catch (e) {}
    await short.ctx.pool.end();
  }
});

// ---------------------------------------------------------------------------------------------------
// 3) Session / token invalidation after logout and password change
// ---------------------------------------------------------------------------------------------------

test('logout invalidates the token for HTTP, refresh and socket reconnect; password change invalidates every other token', async () => {
  await clean(ctx.pool);
  const u = await reg('inv_user');
  const login2 = await R('POST', '/api/auth/login', { json: { username: 'inv_user', password: PW } });
  assert.equal(login2.status, 200);
  const deviceB = login2.data.token;

  // Socket connected with device B is kicked when device B logs out.
  const sockB = await connectSocket(base, deviceB);
  assert.equal(sockB.ok, true);
  const closed = new Promise(resolve => sockB.sock.on('disconnect', reason => resolve(reason)));
  assert.equal((await R('POST', '/api/auth/logout', { token: deviceB })).status, 200);
  await Promise.race([closed, sleep(1500)]);
  assert.equal(sockB.sock.connected, false, 'socket of the logged-out session is disconnected');
  assert.equal((await R('GET', '/api/me', { token: deviceB })).status, 401);
  assert.equal((await R('GET', '/api/me', { token: deviceB })).data.error, 'session_revoked');
  assert.equal((await R('POST', '/api/auth/refresh', { token: deviceB })).status, 401, 'refresh after logout is rejected');
  const reB = await connectSocket(base, deviceB);
  assert.equal(reB.ok, false, 'socket cannot reconnect with the logged-out token');
  assert.equal(reB.error, 'session_revoked');
  assert.equal((await R('GET', '/api/me', { token: u.token })).status, 200, 'device A is unaffected by device B logout');

  // Password change from device A: A gets a fresh token, device C (logged in before) is revoked, sockets dropped.
  const login3 = await R('POST', '/api/auth/login', { json: { username: 'inv_user', password: PW } });
  const deviceC = login3.data.token;
  const sockA = await connectSocket(base, u.token);
  assert.equal(sockA.ok, true);
  const closedA = new Promise(resolve => sockA.sock.on('disconnect', reason => resolve(reason)));
  const NEWPW = 'N3w-Str0ng-Pass-2026';
  const chg = await R('PATCH', '/api/me/password', { token: u.token, json: { current_password: PW, new_password: NEWPW } });
  assert.equal(chg.status, 200, JSON.stringify(chg.data));
  assert.ok(chg.data.token && chg.data.token !== u.token, 'fresh token returned to the changing device');
  await Promise.race([closedA, sleep(1500)]);
  assert.equal(sockA.sock.connected, false, 'socket of the old token is disconnected after password change');
  for (const [label, tok] of [['old device A token', u.token], ['other device C token', deviceC]]) {
    const me = await R('GET', '/api/me', { token: tok });
    assert.equal(me.status, 401, label + ' rejected');
    assert.ok(['session_expired', 'session_revoked'].includes(me.data.error), label + ' error code: ' + me.data.error);
    assert.equal((await R('POST', '/api/auth/refresh', { token: tok })).status, 401, label + ' cannot refresh');
    const s = await connectSocket(base, tok);
    assert.equal(s.ok, false, label + ' cannot open a socket');
    assert.ok(['session_expired', 'session_revoked'].includes(s.error), 'socket error code: ' + s.error);
  }
  // New token works for HTTP and sockets; the old password no longer logs in, the new one does.
  assert.equal((await R('GET', '/api/me', { token: chg.data.token })).status, 200);
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'inv_user', password: PW } })).status, 401);
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'inv_user', password: NEWPW } })).status, 200);
  const sockNew = await connectSocket(base, chg.data.token);
  assert.equal(sockNew.ok, true, 'fresh token connects');
  sockNew.sock.close();
  // Refresh with the fresh token returns a working token for the same session; logout-all revokes everything.
  const ref = await R('POST', '/api/auth/refresh', { token: chg.data.token });
  assert.equal(ref.status, 200, JSON.stringify(ref.data));
  assert.equal((await R('GET', '/api/me', { token: ref.data.token })).status, 200);
  assert.equal((await R('POST', '/api/auth/logout', { token: ref.data.token, json: { all: true } })).status, 200);
  for (const tok of [chg.data.token, ref.data.token]) {
    assert.equal((await R('GET', '/api/me', { token: tok })).status, 401, 'logout all revokes every session');
  }
});
