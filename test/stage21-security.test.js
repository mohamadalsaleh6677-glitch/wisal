'use strict';
// Final security audit for the Stage 2.1 surfaces (collections/pin/views/sessions/export/cover/
// story audience/share preview) plus regression tests for the issues found during the audit:
//  - saved/collected posts stayed visible after the author switched to private (fixed)
//  - preview page escaping, SQLi probes, session IDOR, CSRF/CORS, headers, audience revocation.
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
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-ext-sec-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_PUBLIC: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const { createApp } = require('../src/server');

let ctx, srv, base;
const clean = async pool => pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
  messages, media_files, media_access, user_blocks, reports, user_sessions, conversation_prefs, collections, collection_items,
  close_friends, story_audience, post_views RESTART IDENTITY CASCADE`);

async function R(method, p, { token, json, form, headers } = {}) {
  const h = Object.assign({}, headers || {});
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}
async function reg(username, display_name) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: PW, display_name: display_name || username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
function storyForm(fields = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'story.png');
  return fd;
}
async function makePost(u, caption = 'hello') {
  const r = await R('POST', '/api/posts', { token: u.token, json: { caption } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.id;
}
async function follow(actor, target) {
  const r = await R('POST', `/api/users/${target.id}/follow`, { token: actor.token });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.data));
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

test('privacy: deleting a post from a collection is owner-only; collection id probes are 404/400, never 500', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_col_a'), b = await reg('sec_col_b');
  const col = await R('POST', '/api/collections', { token: a.token, json: { name: 'Mine' } });
  const probes = ["1' OR '1'='1", '1; DROP TABLE collections;--', '999999', '%00', '1 OR 1=1'];
  for (const id of probes) {
    const g = await R('GET', `/api/collections/${encodeURIComponent(id)}`, { token: b.token });
    assert.ok([400, 404].includes(g.status), `GET probe ${id} -> ${g.status}`);
    const p = await R('POST', `/api/collections/${encodeURIComponent(id)}/items`, { token: b.token, json: { post_id: 'x' } });
    assert.ok([400, 404].includes(p.status), `POST probe ${id} -> ${p.status}`);
  }
  // collection still exists and works after the SQLi probes
  const still = await R('GET', `/api/collections/${col.data.id}`, { token: a.token });
  assert.equal(still.status, 200);
  // pin / view / session probes with hostile ids
  for (const id of probes) {
    const pin = await R('POST', `/api/posts/${encodeURIComponent(id)}/pin`, { token: a.token });
    assert.ok([400, 404].includes(pin.status), `pin probe -> ${pin.status}`);
    const view = await R('POST', `/api/posts/${encodeURIComponent(id)}/view`);
    assert.ok([400, 404].includes(view.status), `view probe -> ${view.status}`);
  }
  const sq = await R('GET', `/api/search?q=${encodeURIComponent("' OR '1'='1' --")}`, { token: a.token });
  assert.equal(sq.status, 200);
  assert.ok(Array.isArray(sq.data) && sq.data.length === 0, 'search is parameterized and escapes wildcards');
});

test('privacy regression: collected/saved posts disappear when the author goes private; accepted followers keep access', async () => {
  await clean(ctx.pool);
  const author = await reg('sec_priv_a'), fan = await reg('sec_priv_f'), stranger = await reg('sec_priv_s');
  const postId = await makePost(author, 'soon-private-caption-9911');
  // fan follows and is accepted while the account is still public
  await follow(fan, author);
  const col = await R('POST', '/api/collections', { token: fan.token, json: { name: 'Saved' } });
  assert.equal((await R('POST', `/api/collections/${col.data.id}/items`, { token: fan.token, json: { post_id: postId } })).status, 201);
  let detail = await R('GET', `/api/collections/${col.data.id}`, { token: fan.token });
  assert.equal(detail.data.items.length, 1);
  assert.equal(detail.data.items[0].caption, 'soon-private-caption-9911', 'public post visible while public');
  const authorCol = await R('POST', '/api/collections', { token: author.token, json: { name: 'Mine' } });
  await R('POST', `/api/collections/${authorCol.data.id}/items`, { token: author.token, json: { post_id: postId } });
  // author goes private
  assert.equal((await R('PATCH', '/api/me/settings', { token: author.token, json: { is_private: true } })).status, 200);
  // accepted follower (fan) still sees it in the collection
  detail = await R('GET', `/api/collections/${col.data.id}`, { token: fan.token });
  assert.equal(detail.data.items.length, 1, 'accepted follower keeps access');
  // stranger cannot add it and cannot see it in own collection list
  const scol = await R('POST', '/api/collections', { token: stranger.token, json: { name: 'S' } });
  assert.equal((await R('POST', `/api/collections/${scol.data.id}/items`, { token: stranger.token, json: { post_id: postId } })).status, 404);
  // fan unfollows → the saved copy must vanish from the collection detail and /me/saves (no caption, no media URL)
  await R('DELETE', `/api/users/${author.id}/follow`, { token: fan.token });
  detail = await R('GET', `/api/collections/${col.data.id}`, { token: fan.token });
  assert.equal(detail.data.items.length, 0, 'non-follower no longer sees the private post in collections');
  assert.ok(!JSON.stringify(detail.data).includes('soon-private-caption-9911'));
  const saves = await R('GET', '/api/me/saves', { token: fan.token });
  assert.ok(!saves.data.includes(postId), '/me/saves hides the private post');
  const list = await R('GET', '/api/collections', { token: fan.token });
  assert.equal(list.data.find(c => c.id === col.data.id).items, 0, 'collection counter follows visibility');
  // the author still sees her own post in her collection
  const own = await R('GET', `/api/collections/${authorCol.data.id}`, { token: author.token });
  assert.equal(own.data.items.length, 1);
});

test('story audience revocation: removing a close friend revokes listing, viewing and media access immediately', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_aud_a'), b = await reg('sec_aud_b');
  await R('PUT', '/api/me/close-friends', { token: a.token, json: { ids: [b.id] } });
  const st = await R('POST', '/api/stories', { token: a.token, form: storyForm({ audience: 'close_friends' }) });
  assert.equal(st.status, 201, JSON.stringify(st.data));
  const bare = st.data.media_path, signed = st.data.media_url;
  assert.equal((await R('GET', bare, { token: b.token })).status, 200);
  // tampering with the signature is rejected
  assert.equal((await R('GET', signed.replace(/s=[a-f0-9]+/, 's=' + '0'.repeat(64)))).status, 404);
  // remove from close friends → immediate revocation (media + listing + view)
  await R('PUT', '/api/me/close-friends', { token: a.token, json: { ids: [] } });
  assert.equal((await R('GET', bare, { token: b.token })).status, 404, 'bare media denied after revocation');
  assert.equal((await R('POST', `/api/stories/${st.data.id}/view`, { token: b.token })).status, 404);
  assert.equal((await R('GET', '/api/stories', { token: b.token })).data.some(s => s.id === st.data.id), false);
  // the signed URL is a capability, but a random signature gives nothing
  assert.equal((await R('GET', signed.replace(/s=[a-f0-9]+/, 's=' + 'f'.repeat(64)))).status, 404);
});

test('sessions IDOR: another user cannot revoke or enumerate my sessions', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_ses_a');
  const b = await reg('sec_ses_b');
  const login2 = await R('POST', '/api/auth/login', { json: { username: 'sec_ses_a', password: PW } });
  const aSession = (await R('GET', '/api/me/sessions', { token: a.token })).data[0];
  assert.match(aSession.id, /^[a-f0-9]{12}$/);
  // B tries to revoke A's session prefix
  const del = await R('DELETE', `/api/me/sessions/${aSession.id}`, { token: b.token });
  assert.equal(del.status, 404);
  // A's second session and current session are still alive
  assert.equal((await R('GET', '/api/me', { token: a.token })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: login2.data.token })).status, 200);
  // B's own session list never contains A's prefixes
  const bl = await R('GET', '/api/me/sessions', { token: b.token });
  assert.ok(!bl.data.some(s => s.id === aSession.id));
  // B's revoke-others only affects B
  await R('POST', '/api/me/sessions/revoke-others', { token: b.token });
  assert.equal((await R('GET', '/api/me', { token: a.token })).status, 200);
  // unauthenticated access to session endpoints is 401
  assert.equal((await R('GET', '/api/me/sessions')).status, 401);
  assert.equal((await R('POST', '/api/me/sessions/revoke-others')).status, 401);
  assert.equal((await R('GET', '/api/me/export')).status, 401);
});

test('preview page /p/:id escapes captions and display names (XSS), and keeps private content hidden', async () => {
  await clean(ctx.pool);
  const evil = await reg('sec_xss_u', '<b onmouseover="x()">Evil</b>');
  const payload = `</title><script>alert(1)</script><img src=x onerror="alert(2)"> "quoted" & 'single'`;
  const postId = await makePost(evil, payload);
  const page = await R('GET', `/p/${postId}`);
  assert.equal(page.status, 200);
  const html = page.data.toString('utf8');
  assert.ok(!/<script/i.test(html), 'no script tag survives');
  assert.ok(!/<img src=x/i.test(html), 'no injected img tag');
  assert.ok(!/<b onmouseover/i.test(html), 'display name is escaped');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'payload is shown as text');
  assert.ok(html.includes('&quot;quoted&quot; &amp; &#39;single&#39;'));
  // extra security headers on the preview page
  assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  // a blocked viewer does not get the caption through a public preview? The page is public content,
  // but the post must be non-approved or the author banned → 404
  await ctx.pool.query("UPDATE posts SET moderation_status='hidden' WHERE id=$1", [postId]);
  const hidden = await R('GET', `/p/${postId}`);
  assert.equal(hidden.status, 404);
  assert.ok(!hidden.data.toString('utf8').includes('alert(1)'));
});

test('CSRF / CORS: state-changing routes reject cookie-less cross-origin posts, ACAO never becomes *', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_csrf_a');
  // A classic cross-site form POST carries no Authorization header → must be 401 on every mutation
  const mutations = [
    ['POST', '/api/collections', { name: 'csrf' }],
    ['POST', '/api/me/cover', null],
    ['POST', '/api/posts/p1/pin', null],
    ['POST', '/api/me/sessions/revoke-others', null],
    ['PATCH', '/api/me/settings', { is_private: true }],
    ['DELETE', '/api/me/sessions/000000000000', null],
  ];
  for (const [m, p, body] of mutations) {
    const r = await R(m, p, { json: body === null ? undefined : body, headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 401, `${m} ${p} must require a bearer token (got ${r.status})`);
    const acao = r.headers.get('access-control-allow-origin');
    assert.ok(acao !== '*' && acao !== 'https://evil.example', `no CORS grant for evil origin on ${p}`);
  }
  // the victim's account was not modified by any of the above
  const me = await R('GET', '/api/me', { token: a.token });
  assert.equal(me.data.is_private, false);
  // preflight from a foreign origin gets no allow-origin header
  const pre = await fetch(base + '/api/collections', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  assert.notEqual(pre.headers.get('access-control-allow-origin'), 'https://evil.example');
  assert.notEqual(pre.headers.get('access-control-allow-origin'), '*');
  // API responses are no-store and have nosniff
  const api = await R('GET', '/api/me', { token: a.token });
  assert.equal(api.headers.get('cache-control'), 'no-store');
  assert.equal(api.headers.get('x-content-type-options'), 'nosniff');
  // auth token is never set as a cookie by the current (localStorage) scheme
  const login = await R('POST', '/api/auth/login', { json: { username: 'sec_csrf_a', password: PW } });
  assert.equal(login.headers.get('set-cookie'), null, 'no ambient cookie credential exists → no CSRF surface');
});

test('cover upload: only the owner can change it, spoofed types rejected, old cover never leaks another user data', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_cov_a'), b = await reg('sec_cov_b');
  const fd = new FormData(); fd.append('media', new Blob([PNG], { type: 'image/png' }), 'cover.png');
  const up = await R('POST', '/api/me/cover', { token: a.token, form: fd });
  assert.equal(up.status, 200);
  // B's attempt changes nothing for A
  const fd2 = new FormData(); fd2.append('media', new Blob([PNG], { type: 'image/png' }), 'cover.png');
  assert.equal((await R('POST', '/api/me/cover', { token: b.token, form: fd2 })).status, 200);
  const pa = await R('GET', '/api/users/sec_cov_a');
  assert.equal(pa.data.cover_url, up.data.cover_url, 'A cover unchanged by B upload');
  // spoofed html/svg with image mime is rejected (magic bytes check + no svg)
  const bad = new FormData(); bad.append('media', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/png' }), 'x.png');
  assert.equal((await R('POST', '/api/me/cover', { token: a.token, form: bad })).status, 415);
  const html = new FormData(); html.append('media', new Blob(['<html><script>alert(1)</script></html>'], { type: 'text/html' }), 'x.html');
  assert.equal((await R('POST', '/api/me/cover', { token: a.token, form: html })).status, 415);
  // cover path traversal attempts are irrelevant: the stored path is server generated
  assert.match(up.data.cover_url, /^\/media\/[A-Za-z0-9_-]+$/);
});

test('groups & conversations IDOR: non-members cannot read group info, attachments or private chat media', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_grp_a'), b = await reg('sec_grp_b'), out = await reg('sec_grp_o');
  // private conversation between A and B with an image attachment
  const started = await R('POST', '/api/messages', { token: a.token, json: { to_id: b.id, body: 'secret-chat-4412' } });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const fd = new FormData();
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'pic.png');
  fd.append('to_id', String(b.id));
  fd.append('body', 'attached');
  const att = await R('POST', '/api/messages', { token: a.token, form: fd });
  assert.equal(att.status, 201, JSON.stringify(att.data));
  const mediaUrl = String(att.data.media_url || '').replace(/^https?:\/\/[^/]+/, '');
  assert.ok(mediaUrl.startsWith('/media/'), 'attachment media path: ' + mediaUrl);
  // outsider's own thread with A or B contains nothing from the A↔B conversation
  for (const other of [a, b]) {
    const th = await R('GET', `/api/messages?with=${other.id}`, { token: out.token });
    assert.equal(th.status, 200);
    assert.equal(th.data.length, 0, 'outsider cannot read the private thread');
  }
  // the thread is readable by its two participants
  const thB = await R('GET', `/api/messages?with=${a.id}`, { token: b.token });
  assert.ok(thB.data.some(m => m.body === 'secret-chat-4412'));
  // The signed form (?e=&s=) is a short-lived bearer capability handed only to conversation participants.
  // Without that signature an outsider can fetch nothing — not even with their own valid session.
  const bareUrl = mediaUrl.replace(/\?.*$/, '');
  assert.equal((await R('GET', bareUrl, { token: out.token })).status, 404);
  assert.equal((await R('GET', bareUrl)).status, 404);
  assert.equal((await R('GET', mediaUrl.replace(/s=[a-f0-9]+/, 's=' + '0'.repeat(64)))).status, 404, 'tampered signature rejected');
  // a participant can fetch it with a session (bare path) and via the signed URL
  assert.equal((await R('GET', bareUrl, { token: b.token })).status, 200);
  assert.equal((await R('GET', mediaUrl)).status, 200);
  // group: outsider cannot read, post or add themselves
  const grp = await R('POST', '/api/groups', { token: a.token, json: { name: 'Private group', member_ids: [b.id] } });
  assert.equal(grp.status, 201, JSON.stringify(grp.data));
  const gid = grp.data.id;
  assert.equal((await R('GET', `/api/groups/${gid}`, { token: out.token })).status, 404);
  assert.equal((await R('GET', `/api/groups/${gid}/messages`, { token: out.token })).status, 404);
  assert.equal((await R('POST', `/api/groups/${gid}/messages`, { token: out.token, json: { body: 'hi' } })).status, 404);
  assert.equal((await R('POST', `/api/groups/${gid}/members`, { token: out.token, json: { user_ids: [out.id] } })).status, 404);
  assert.equal((await R('PATCH', `/api/groups/${gid}`, { token: out.token, json: { name: 'hijacked' } })).status, 404);
  // the outsider's group list does not include it
  const gl = await R('GET', '/api/groups', { token: out.token });
  assert.ok(!gl.data.some(g => g.id === gid));
  // a member can still use it
  const gm = await R('POST', `/api/groups/${gid}/messages`, { token: b.token, json: { body: 'members ok' } });
  assert.equal(gm.status, 201, JSON.stringify(gm.data));
});

test('export hardening: export never contains credentials or other users messages; revoked token gets 401', async () => {
  await clean(ctx.pool);
  const a = await reg('sec_exp_a'), b = await reg('sec_exp_b');
  await R('POST', '/api/messages', { token: a.token, json: { to_id: b.id, body: 'from-a-1' } });
  await R('POST', '/api/messages', { token: b.token, json: { to_id: a.id, body: 'from-b-secret-7781' } });
  const ex = await R('GET', '/api/me/export', { token: a.token });
  assert.equal(ex.status, 200);
  const raw = JSON.stringify(ex.data);
  assert.ok(!raw.includes('from-b-secret-7781'), 'received messages of other users are not exported');
  assert.ok(raw.includes('from-a-1'));
  assert.ok(!/password_hash|token_version|passwordHash|jwt|sid\b/i.test(raw), 'no credential fields in export');
  assert.equal(ex.headers.get('cache-control'), 'no-store');
  // logout → the same token cannot export anymore
  await R('POST', '/api/auth/logout', { token: a.token, json: {} });
  assert.equal((await R('GET', '/api/me/export', { token: a.token })).status, 401);
});

test('private accounts: pending follow requests grant nothing; admin routes stay closed to normal users', async () => {
  await clean(ctx.pool);
  const owner = await reg('sec_pr_own'), req = await reg('sec_pr_req'), adminless = await reg('sec_pr_user');
  const pid = await makePost(owner, 'private-post-body');
  await R('PATCH', '/api/me/settings', { token: owner.token, json: { is_private: true } });
  // follow request is pending (private account) → no post/media/profile content
  const fr = await R('POST', `/api/users/${owner.id}/follow`, { token: req.token });
  assert.ok([200, 201, 202].includes(fr.status), JSON.stringify(fr.data));
  const prof = await R('GET', '/api/users/sec_pr_own', { token: req.token });
  assert.equal(prof.data.locked, true);
  assert.deepEqual(prof.data.pinned, []);
  assert.ok(!JSON.stringify(prof.data).includes('private-post-body'));
  const feed = await R('GET', '/api/posts?limit=50', { token: req.token });
  assert.ok(!feed.data.some(p => p.id === pid), 'pending follower does not see private posts in the feed');
  assert.equal((await R('POST', `/api/posts/${pid}/view`, { token: req.token })).status, 404, 'cannot even count a view on a hidden post');
  // admin surface: normal user is refused on every admin endpoint
  for (const p of ['/api/admin/me', '/api/admin/users', '/api/admin/stats', '/api/admin/admins', '/api/admin/settings', '/api/admin/economy']) {
    const r = await R('GET', p, { token: adminless.token });
    assert.ok([401, 403, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  const post = await R('POST', '/api/admin/users/1/ban', { token: adminless.token, json: { reason: 'x' } });
  assert.ok([401, 403, 404].includes(post.status));
});
