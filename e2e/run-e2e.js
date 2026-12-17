#!/usr/bin/env node
'use strict';
/*
 * SOCIA end-to-end test harness (no extra dependencies).
 *
 * Modes
 *   1) LOCAL (default): boots the real app in-process against a disposable PostgreSQL database
 *      (DATABASE_URL), attaches Socket.IO, and runs the full authenticated write flow over HTTP.
 *        DATABASE_URL=postgres://... node e2e/run-e2e.js --out=e2e-report.json
 *   2) STAGING READ-ONLY: checks public endpoints, auth boundaries, assets, media and Socket.IO
 *      rejection without creating or changing any data.
 *        node e2e/run-e2e.js --base=https://socia-staging-api.onrender.com --readonly --out=...
 *   3) STAGING WRITE (not run by default): only with explicit owner approval. Refuses unless
 *      --allow-remote-writes --confirm-staging-writes=yes are both passed. Test data is tagged with
 *      the prefix given via --prefix and must be removed afterwards with scripts/delete-test-account.js.
 *
 * Safety: in local mode it uses its own disposable test database; in remote mode nothing is sent
 * unless read-only checks (GET only) or the explicit write flags above are used.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const STAGING_HOST = 'socia-staging-api.onrender.com';
const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] === undefined ? true : m[2];
}
const BASE_ARG = typeof args.base === 'string' ? args.base.replace(/\/+$/, '') : null;
const IS_LOCAL = !BASE_ARG;
const READONLY = args.readonly === true;
const ALLOW_REMOTE_WRITES = args['allow-remote-writes'] === true && args['confirm-staging-writes'] === 'yes';
const PREFIX = String(args.prefix || 'e2e').replace(/[^a-z0-9_]/gi, '').slice(0, 12) || 'e2e';
const PACE_MS = args['pace-ms'] !== undefined ? Math.max(0, Number(args['pace-ms']) || 0) : (IS_LOCAL || READONLY ? 0 : 600);
const OUT = typeof args.out === 'string' ? args.out : path.join(__dirname, 'e2e-report.json');

if (!IS_LOCAL) {
  let u;
  try { u = new URL(BASE_ARG); } catch (e) { console.error('invalid --base URL'); process.exit(2); }
  if (u.hostname !== STAGING_HOST) { console.error('refusing: remote target must be ' + STAGING_HOST); process.exit(2); }
  if (u.protocol !== 'https:') { console.error('refusing: staging must be https'); process.exit(2); }
  if (!READONLY && !ALLOW_REMOTE_WRITES) {
    console.error('refusing: remote run needs --readonly, or --allow-remote-writes --confirm-staging-writes=yes (owner approval required)');
    process.exit(2);
  }
}

const PW = 'E2e-' + crypto.randomBytes(9).toString('base64url');
const PW2 = 'E2e2-' + crypto.randomBytes(9).toString('base64url');
const OWNER_USER = 'e2e_owner_' + crypto.randomBytes(2).toString('hex');
const OWNER_PW = 'Owner-' + crypto.randomBytes(12).toString('base64url');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// Minimal ISO-BMFF (MP4) with an mvhd duration box: enough for detectMediaType + duration checks.
function mp4OfSeconds(seconds) {
  const timescale = 1000, dur = Math.round(seconds * timescale);
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0); mvhd.write('mvhd', 4, 'ascii');
  mvhd[8] = 0;
  mvhd.writeUInt32BE(timescale, 20); mvhd.writeUInt32BE(dur, 24);
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0); moov.write('moov', 4, 'ascii'); mvhd.copy(moov, 8);
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0); ftyp.write('ftyp', 4, 'ascii'); ftyp.write('isom', 8, 'ascii'); ftyp.writeUInt32BE(512, 12); ftyp.write('mp41', 16, 'ascii');
  return Buffer.concat([ftyp, moov]);
}

const results = [];
let base = BASE_ARG;
let localCtx = null, localSrv = null;

async function request(method, p, { token, json, form, headers, binary = false } = {}) {
  // Remote write runs are paced to stay well below the Staging write limiter (60 writes/min/IP).
  if (!IS_LOCAL && !READONLY && method !== 'GET' && PACE_MS > 0) await new Promise(r => setTimeout(r, PACE_MS));
  const h = Object.assign({}, headers || {});
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  let data;
  if (binary) data = Buffer.from(await r.arrayBuffer());
  else if (ct.includes('json')) data = await r.json().catch(() => null);
  else data = await r.text();
  return { status: r.status, headers: r.headers, data };
}

function formWith(fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields || {})) fd.append(k, String(v));
  if (file) fd.append('media', new Blob([file.buf], { type: file.type }), file.name);
  return fd;
}

async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail === undefined ? null : detail });
    console.log('PASS  ' + name + (detail ? ' — ' + JSON.stringify(detail).slice(0, 140) : ''));
    return true;
  } catch (e) {
    results.push({ name, ok: false, error: String(e && e.message ? e.message : e).slice(0, 400) });
    console.log('FAIL  ' + name + ' — ' + (e && e.message ? e.message : e));
    return false;
  }
}

async function register(username, password, display_name) {
  const r = await request('POST', '/api/auth/register', { json: { username, password, display_name } });
  assert.equal(r.status, 200, `register ${username}: ${JSON.stringify(r.data)}`);
  assert.ok(r.data.token && r.data.user && r.data.user.id);
  return { token: r.data.token, user: r.data.user, username, password };
}
async function login(username, password) {
  const r = await request('POST', '/api/auth/login', { json: { username, password } });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.data)}`);
  return { token: r.data.token, user: r.data.user, username, password };
}

async function resetLocalDb(databaseUrl) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public'");
    if (rows.length) {
      const list = rows.map(r => '"' + String(r.tablename).replace(/"/g, '""') + '"').join(', ');
      await pool.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
    }
  } finally { await pool.end(); }
}

async function bootLocal() {
  if (!process.env.DATABASE_URL) { console.error('LOCAL mode needs DATABASE_URL (disposable test database)'); process.exit(2); }
  await resetLocalDb(process.env.DATABASE_URL);
  process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(24).toString('hex');
  const { createApp } = require('../src/server');
  localCtx = await createApp({
    DATABASE_URL: process.env.DATABASE_URL,
    JWT_SECRET: process.env.JWT_SECRET,
    STORAGE_DRIVER: 'db',
    TRUST_PROXY: '0',
    NODE_ENV: 'test',
    APP_ORIGINS: 'http://127.0.0.1',
    UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-e2e-')),
    RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
    ADMIN_OWNER_USERNAME: OWNER_USER, ADMIN_OWNER_PASSWORD: OWNER_PW, ADMIN_OWNER_NAME: 'E2E Owner',
  });
  localSrv = http.createServer(localCtx.app);
  localCtx.realtime.attach(localSrv);
  await new Promise(resolve => localSrv.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${localSrv.address().port}`;
}

/* ===================== public / read-only checks (shared) ===================== */
async function publicChecks() {
  await step('public: health, shell headers, settings and features', async () => {
    const h = await request('GET', '/health');
    assert.equal(h.status, 200); assert.equal(h.data.ok, true); assert.equal(typeof h.data.version, 'string');
    const page = await request('GET', '/');
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/); assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('x-powered-by'), null);
    assert.match(page.headers.get('permissions-policy') || '', /camera=\(self\)/);
    const ps = await request('GET', '/api/public-settings');
    assert.equal(ps.status, 200); assert.equal(typeof ps.data.default_language, 'string');
    const ft = await request('GET', '/api/features');
    assert.equal(ft.status, 200); assert.equal(ft.data.economy, false);
    return { version: h.data.version, economy: ft.data.economy };
  });

  await step('public: auth boundaries, CORS and error hygiene', async () => {
    for (const p of ['/api/me', '/api/notifications', '/api/messages', '/api/admin/stats', '/api/admin/auth/me', '/api/me/sessions', '/api/me/export']) {
      const r = await request('GET', p);
      assert.equal(r.status, 401, p + ' must require auth, got ' + r.status);
    }
    const nf = await request('GET', '/api/__nope__');
    assert.equal(nf.status, 404); assert.deepEqual(Object.keys(nf.data || {}), ['error']);
    const evil = await request('GET', '/api/public-settings', { headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    const trav = await request('GET', '/media/%2e%2e%2fpackage.json');
    assert.ok(trav.status === 404 || trav.status === 400, 'traversal must be rejected, got ' + trav.status);
  });

  await step('public: manifest, service worker and referenced assets', async () => {
    const man = await request('GET', '/manifest.webmanifest');
    assert.equal(man.status, 200);
    const sw = await request('GET', '/sw.js');
    assert.equal(sw.status, 200); assert.match(String(sw.data), /addEventListener/);
    for (const p of ['/flag-sy.svg', '/icon-192.png', '/icon-512.png', '/admin/manifest.webmanifest']) {
      const r = await request('GET', p);
      assert.equal(r.status, 200, p + ' -> ' + r.status);
    }
  });

  await step('public: feed, public media and byte-range support', async () => {
    const feed = await request('GET', '/api/posts?limit=3');
    assert.equal(feed.status, 200); assert.ok(Array.isArray(feed.data));
    if (feed.data.length && feed.data[0].media_path) {
      const m = await request('GET', feed.data[0].media_path, { binary: true });
      assert.equal(m.status, 200);
      assert.ok((m.headers.get('content-type') || '').startsWith('image/') || (m.headers.get('content-type') || '').startsWith('video/'));
      const range = await request('GET', feed.data[0].media_path, { headers: { Range: 'bytes=0-15' }, binary: true });
      assert.equal(range.status, 206);
      assert.ok(range.headers.get('content-range'));
    }
    return { posts: feed.data.length };
  });

  await step('public: Socket.IO rejects missing and forged tokens', async () => {
    const { io } = require('socket.io-client');
    const probe = (auth) => new Promise(resolve => {
      const s = io(base, { path: '/socket.io', reconnection: false, timeout: 15000, transports: ['websocket', 'polling'], auth: auth || {} });
      const done = (msg) => { try { s.close(); } catch (e) {} resolve(msg); };
      s.on('connect', () => done('connected'));
      s.on('connect_error', e => done(String(e && e.message || e)));
      setTimeout(() => done('timeout'), 16000);
    });
    const a = await probe({});
    assert.match(a, /unauthorized/i, 'no token: ' + a);
    const b = await probe({ token: 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.invalid' });
    assert.match(b, /unauthorized/i, 'forged token: ' + b);
    return { noToken: a, forged: b };
  });
}

/* ===================== full authenticated write flow (local only by default) ===================== */
async function writeFlow() {
  const suffix = crypto.randomBytes(3).toString('hex');
  const names = { a: `${PREFIX}_a_${suffix}`, b: `${PREFIX}_b_${suffix}`, c: `${PREFIX}_c_${suffix}` };
  const ctx = {};

  await step('auth: register, duplicate rejection, login, sessions, refresh, logout', async () => {
    ctx.a = await register(names.a, PW, 'E2E Alice');
    ctx.b = await register(names.b, PW, 'E2E Bob');
    ctx.c = await register(names.c, PW, 'E2E Carol');
    const dup = await request('POST', '/api/auth/register', { json: { username: names.a, password: PW, display_name: 'dup' } });
    assert.equal(dup.status, 409);
    const weak = await request('POST', '/api/auth/register', { json: { username: `${PREFIX}_w_${suffix}`, password: 'short', display_name: 'weak' } });
    assert.ok(weak.status === 400 || weak.status === 422, 'weak password must be rejected: ' + weak.status);
    const bad = await request('POST', '/api/auth/login', { json: { username: names.a, password: 'wrong-password-123' } });
    assert.equal(bad.status, 401);
    const a2 = await login(names.a, PW);
    const me = await request('GET', '/api/me', { token: a2.token });
    assert.equal(me.status, 200); assert.equal(me.data.username, names.a);
    const sess = await request('GET', '/api/me/sessions', { token: a2.token });
    assert.equal(sess.status, 200); assert.ok(Array.isArray(sess.data) && sess.data.length >= 1, 'session list');
    const ref = await request('POST', '/api/auth/refresh', { token: a2.token });
    assert.equal(ref.status, 200); assert.ok(ref.data.token);
    const out = await request('POST', '/api/auth/logout', { token: ref.data.token, json: {} });
    assert.equal(out.status, 200); assert.equal(out.data.ok, true);
    const after = await request('GET', '/api/me', { token: ref.data.token });
    assert.equal(after.status, 401, 'token must be invalid after logout');
    ctx.a = await login(names.a, PW);
    return { sessions: sess.data.length };
  });

  await step('profile: update, avatar upload, public profile and public avatar', async () => {
    const upd = await request('PATCH', '/api/me', { token: ctx.a.token, json: { display_name: 'E2E Alice', bio: 'hello from e2e' } });
    assert.equal(upd.status, 200); assert.equal(upd.data.display_name, 'E2E Alice');
    const av = await request('POST', '/api/me/avatar', { token: ctx.a.token, form: formWith({}, { buf: PNG, type: 'image/png', name: 'avatar.png' }) });
    assert.equal(av.status, 200, JSON.stringify(av.data)); assert.match(av.data.avatar_url || '', /^\/media\//);
    ctx.avatarUrl = av.data.avatar_url;
    const prof = await request('GET', '/api/users/' + encodeURIComponent(names.a), { token: ctx.b.token });
    assert.equal(prof.status, 200); assert.equal(prof.data.display_name, 'E2E Alice');
    const img = await request('GET', ctx.avatarUrl, { binary: true });
    assert.equal(img.status, 200); assert.match(img.headers.get('content-type') || '', /^image\//);
  });

  await step('follows and private accounts: request, lock, accept, unlock', async () => {
    const f1 = await request('POST', '/api/users/' + ctx.a.user.id + '/follow', { token: ctx.b.token });
    assert.equal(f1.status, 200); assert.equal(f1.data.following, true);
    const priv = await request('PATCH', '/api/me/settings', { token: ctx.b.token, json: { is_private: true } });
    assert.equal(priv.status, 200); assert.equal(priv.data.is_private, true);
    const f2 = await request('POST', '/api/users/' + ctx.b.user.id + '/follow', { token: ctx.c.token });
    assert.equal(f2.status, 200); assert.equal(f2.data.requested, true);
    const locked = await request('GET', '/api/users/' + encodeURIComponent(names.b), { token: ctx.c.token });
    assert.equal(locked.status, 200); assert.equal(locked.data.locked, true); assert.equal(locked.data.posts, 0);
    const acc = await request('POST', '/api/users/' + ctx.c.user.id + '/follow/accept', { token: ctx.b.token });
    assert.equal(acc.status, 200); assert.equal(acc.data.accepted, true);
    const unlocked = await request('GET', '/api/users/' + encodeURIComponent(names.b), { token: ctx.c.token });
    assert.equal(unlocked.data.locked, false);
  });

  await step('posts: text 300-char limit, photo, reel 7s–3m and normal video ≤15m', async () => {
    const t = await request('POST', '/api/posts', { token: ctx.a.token, json: { caption: 'hello E2E world' } });
    assert.equal(t.status, 201, JSON.stringify(t.data)); assert.equal(t.data.kind, 'text'); ctx.textPost = t.data;
    const long = await request('POST', '/api/posts', { token: ctx.a.token, json: { caption: ['audit', 'boundary', 'check'].join(' ').repeat(40).slice(0, 301) } });
    assert.equal(long.status, 400); assert.equal(long.data.error, 'text_too_long');
    // Exactly 300 characters of varied natural text (no trailing space after trim).
    let cap300 = 'e2e boundary check ';
    let w = 0;
    while (cap300.length < 300) cap300 += 'word' + (w++) + ' ';
    cap300 = cap300.slice(0, 300);
    if (cap300.endsWith(' ')) cap300 = cap300.slice(0, 299) + 'z';
    assert.equal(cap300.length, 300);
    const ok300 = await request('POST', '/api/posts', { token: ctx.a.token, json: { caption: cap300 } });
    assert.equal(ok300.status, 201, '300 chars must be accepted: ' + JSON.stringify(ok300.data)); ctx.post300 = ok300.data;

    const photo = await request('POST', '/api/posts', { token: ctx.a.token, form: formWith({ caption: 'e2e photo' }, { buf: PNG, type: 'image/png', name: 'e2e.png' }) });
    assert.equal(photo.status, 201, JSON.stringify(photo.data)); assert.equal(photo.data.kind, 'photo'); ctx.photoPost = photo.data;

    const reel = await request('POST', '/api/posts', { token: ctx.a.token, form: formWith({ kind: 'reel', caption: 'e2e reel' }, { buf: mp4OfSeconds(10), type: 'video/mp4', name: 'e2e.mp4' }) });
    assert.equal(reel.status, 201, JSON.stringify(reel.data)); assert.equal(reel.data.kind, 'reel'); ctx.reel = reel.data;
    const shortReel = await request('POST', '/api/posts', { token: ctx.a.token, form: formWith({ kind: 'reel' }, { buf: mp4OfSeconds(5), type: 'video/mp4', name: 'short.mp4' }) });
    assert.equal(shortReel.status, 400); assert.equal(shortReel.data.error, 'reel_duration_invalid');
    const longReel = await request('POST', '/api/posts', { token: ctx.a.token, form: formWith({ kind: 'reel' }, { buf: mp4OfSeconds(181), type: 'video/mp4', name: 'long-reel.mp4' }) });
    assert.equal(longReel.status, 400);

    const video = await request('POST', '/api/posts', { token: ctx.a.token, form: formWith({ kind: 'video', caption: 'e2e video' }, { buf: mp4OfSeconds(12), type: 'video/mp4', name: 'clip.mp4' }) });
    assert.equal(video.status, 201, JSON.stringify(video.data)); assert.equal(video.data.kind, 'video'); ctx.video = video.data;
    const longVideo = await request('POST', '/api/posts', { token: ctx.a.token, form: formWith({ kind: 'video' }, { buf: mp4OfSeconds(16 * 60), type: 'video/mp4', name: 'too-long.mp4' }) });
    assert.equal(longVideo.status, 400); assert.equal(longVideo.data.error, 'video_too_long');

    // Visibility check: the photo (public author, approved) must be in the anonymous public feed,
    // persisted with the same id, and its media must be publicly fetchable.
    const feed = await request('GET', '/api/posts?limit=100');
    assert.equal(feed.status, 200);
    const mine = feed.data.find(p => p.id === photo.data.id);
    assert.ok(mine, 'photo post must appear in the public feed; photo=' + photo.data.id + ' feed=' + JSON.stringify(feed.data.map(p => p.id)));
    assert.equal(mine.kind, 'photo'); assert.equal(mine.user_id, ctx.a.user.id);
    assert.ok(!('original_filename' in mine), 'L1: original_filename must not be returned by the feed');
    assert.ok(!('original_filename' in photo.data), 'L1: original_filename must not be returned by the create response');
    const media = await request('GET', mine.media_path, { binary: true });
    assert.equal(media.status, 200);
    ctx.photoPath = mine.media_path;
    // Cursor pagination must reach the same post (keyset mode), not only the first offset page.
    const cur = await request('GET', '/api/posts?limit=2');
    assert.equal(cur.status, 200);
    const next = cur.headers.get('x-next-cursor');
    assert.ok(next, 'first page with limit=2 must advertise X-Next-Cursor');
    const page2 = await request('GET', '/api/posts?limit=2&cursor=' + encodeURIComponent(next));
    assert.equal(page2.status, 200);
    assert.ok(page2.data.every(p => p.id !== cur.data[0].id), 'second cursor page must not repeat the first page');
    return { text: t.data.id, photo: photo.data.id, reel: reel.data.id, video: video.data.id };
  });

  await step('interactions: like, comment, delete comment, save, delete post', async () => {
    const postId = ctx.textPost.id;
    const like = await request('POST', '/api/posts/' + postId + '/like', { token: ctx.b.token });
    assert.equal(like.status, 200); assert.equal(like.data.liked, true);
    const feed = await request('GET', '/api/posts?limit=100');
    const row = feed.data.find(p => p.id === postId);
    assert.ok(row && row.likes >= 1, 'like count must be reflected');
    const cm = await request('POST', '/api/posts/' + postId + '/comments', { token: ctx.b.token, json: { body: 'nice e2e post' } });
    assert.equal(cm.status, 201, JSON.stringify(cm.data));
    const cid = cm.data.id || (cm.data.comment && cm.data.comment.id);
    assert.ok(cid, 'comment id');
    let list = await request('GET', '/api/posts/' + postId + '/comments');
    assert.equal(list.status, 200);
    const items = Array.isArray(list.data) ? list.data : (list.data.comments || []);
    assert.ok(items.some(c => c.id === cid), 'comment must be listed');
    const delCm = await request('DELETE', '/api/posts/' + postId + '/comments/' + cid, { token: ctx.b.token });
    assert.equal(delCm.status, 200);
    const cm2 = await request('POST', '/api/posts/' + postId + '/comments', { token: ctx.b.token, json: { body: 'second comment' } });
    assert.equal(cm2.status, 201);
    const cid2 = cm2.data.id || (cm2.data.comment && cm2.data.comment.id);
    const delByOwner = await request('DELETE', '/api/posts/' + postId + '/comments/' + cid2, { token: ctx.a.token });
    assert.equal(delByOwner.status, 200);
    const save = await request('POST', '/api/posts/' + postId + '/save', { token: ctx.b.token });
    assert.equal(save.status, 200);
    const saves = await request('GET', '/api/me/saves', { token: ctx.b.token });
    assert.equal(saves.status, 200); assert.ok(saves.data.includes(postId), 'saved post id listed');
    const delPost = await request('DELETE', '/api/posts/' + ctx.photoPost.id, { token: ctx.a.token });
    assert.equal(delPost.status, 200);
    const after = await request('GET', '/api/posts/' + ctx.photoPost.id + '/comments');
    assert.equal(after.status, 404, 'deleted post must not be visible');
  });

  await step('stories: public upload, view, follower-only audience privacy', async () => {
    const st = await request('POST', '/api/stories', { token: ctx.a.token, form: formWith({ audience: 'public' }, { buf: PNG, type: 'image/png', name: 'story.png' }) });
    assert.equal(st.status, 201, JSON.stringify(st.data)); ctx.story = st.data;
    const listB = await request('GET', '/api/stories', { token: ctx.b.token });
    assert.equal(listB.status, 200); assert.ok(listB.data.some(s => s.id === st.data.id), 'story visible to follower');
    const view = await request('POST', '/api/stories/' + st.data.id + '/view', { token: ctx.b.token });
    assert.equal(view.status, 200); assert.ok(view.data.views >= 1);
    // Follower-only story by A: B (accepted follower) sees it; C does not.
    const st2 = await request('POST', '/api/stories', { token: ctx.a.token, form: formWith({ audience: 'followers' }, { buf: PNG, type: 'image/png', name: 'story2.png' }) });
    assert.equal(st2.status, 201, JSON.stringify(st2.data));
    const listC = await request('GET', '/api/stories', { token: ctx.c.token });
    assert.ok(!listC.data.some(s => s.id === st2.data.id), 'follower-only story must not be visible to C');
    const listB2 = await request('GET', '/api/stories', { token: ctx.b.token });
    assert.ok(listB2.data.some(s => s.id === st2.data.id), 'follower-only story visible to B');
  });

  await step('messages: DM, attachment privacy/signature, receipts and group chat', async () => {
    const dm = await request('POST', '/api/messages', { token: ctx.a.token, json: { to_id: ctx.b.user.id, body: 'hi B from e2e' } });
    assert.equal(dm.status, 201, JSON.stringify(dm.data));
    const conv = await request('GET', '/api/messages?with=' + ctx.b.user.id, { token: ctx.a.token });
    assert.equal(conv.status, 200); assert.ok(conv.data.some(m => m.body === 'hi B from e2e'));
    const unread = await request('GET', '/api/messages/unread', { token: ctx.b.token });
    assert.equal(unread.status, 200); assert.ok(unread.data.total >= 1, 'unread count');
    const read = await request('POST', '/api/messages/read', { token: ctx.b.token, json: { with: ctx.a.user.id } });
    assert.equal(read.status, 200); assert.ok(read.data.count >= 1);
    const att = await request('POST', '/api/messages', { token: ctx.a.token, form: formWith({ to_id: ctx.b.user.id, kind_hint: 'image' }, { buf: PNG, type: 'image/png', name: 'chat.png' }) });
    assert.equal(att.status, 201, JSON.stringify(att.data)); assert.equal(att.data.kind, 'image');
    assert.ok(att.data.media_path && att.data.media_path.startsWith('/media/'));
    // Signed URL from the sender response works; the bare private path does not for an outsider.
    const signed = await request('GET', att.data.media_url || att.data.media_path, { binary: true });
    assert.equal(signed.status, 200);
    const bareAsC = await request('GET', att.data.media_path, { token: ctx.c.token });
    assert.equal(bareAsC.status, 404, 'private chat media must be hidden from non-participants');

    const grp = await request('POST', '/api/groups', { token: ctx.a.token, json: { name: 'E2E Group ' + suffix, member_ids: [ctx.b.user.id, ctx.c.user.id] } });
    assert.equal(grp.status, 201, JSON.stringify(grp.data)); ctx.groupId = grp.data.id;
    const gm = await request('POST', '/api/groups/' + ctx.groupId + '/messages', { token: ctx.a.token, json: { body: 'hello group from e2e' } });
    assert.equal(gm.status, 201, JSON.stringify(gm.data));
    const gmsgs = await request('GET', '/api/groups/' + ctx.groupId + '/messages', { token: ctx.b.token });
    assert.equal(gmsgs.status, 200);
    const gitems = Array.isArray(gmsgs.data) ? gmsgs.data : (gmsgs.data.messages || []);
    assert.ok(gitems.some(m => m.body === 'hello group from e2e'), 'group message visible to member B');
    ctx.outsider = await register(`${PREFIX}_o_${suffix}`, PW, 'Outsider');
    const outsider = await request('GET', '/api/groups/' + ctx.groupId + '/messages', { token: ctx.outsider.token });
    assert.equal(outsider.status, 404, 'non-member must not read group messages');
  });

  await step('search, notifications and data export', async () => {
    const s = await request('GET', '/api/search?q=' + encodeURIComponent(names.a));
    assert.equal(s.status, 200); assert.ok(s.data.some(u => u.username === names.a), 'search finds user A');
    const n = await request('GET', '/api/notifications', { token: ctx.a.token });
    assert.equal(n.status, 200); assert.ok(n.data.length >= 1, 'A has notifications (follow/like)');
    const rd = await request('POST', '/api/notifications/read', { token: ctx.a.token, json: {} });
    assert.equal(rd.status, 200);
    const ex = await request('GET', '/api/me/export', { token: ctx.a.token });
    assert.equal(ex.status, 200); assert.equal(typeof ex.data, 'object');
  });

  await step('account: privacy setting, password change revokes old tokens, self-delete', async () => {
    const p = await request('PATCH', '/api/me/settings', { token: ctx.a.token, json: { is_private: true } });
    assert.equal(p.status, 200); assert.equal(p.data.is_private, true);
    const anon = await request('GET', '/api/users/' + encodeURIComponent(names.a));
    assert.equal(anon.status, 200); assert.equal(anon.data.locked, true);
    // Permissions on the feed after the author turns private: anonymous visitors no longer see A's
    // posts or fetch A's post media directly; an accepted follower (B) still sees them.
    const anonFeed = await request('GET', '/api/posts?limit=100');
    assert.equal(anonFeed.status, 200);
    assert.ok(!anonFeed.data.some(x => x.user_id === ctx.a.user.id), 'private author posts must be hidden from anonymous feed');
    const followerFeed = await request('GET', '/api/posts?limit=100', { token: ctx.b.token });
    assert.equal(followerFeed.status, 200);
    assert.ok(followerFeed.data.some(x => x.id === ctx.video.id), 'accepted follower must still see the private author posts');
    // The video's bytes are unique to this post (12s MP4), so its media row belongs to A's post only.
    const aVideo = followerFeed.data.find(x => x.id === ctx.video.id);
    assert.ok(aVideo && aVideo.media_path, 'video media path present for follower');
    const anonMedia = await request('GET', aVideo.media_path, { binary: true });
    assert.equal(anonMedia.status, 404, 'media of a private author post must not be public, got ' + anonMedia.status);
    const followerMedia = await request('GET', aVideo.media_path, { token: ctx.b.token, binary: true });
    assert.equal(followerMedia.status, 200, 'accepted follower must be able to fetch the private post media');
    const ch = await request('PATCH', '/api/me/password', { token: ctx.a.token, json: { current_password: PW, new_password: PW2 } });
    assert.equal(ch.status, 200, JSON.stringify(ch.data)); assert.ok(ch.data.token);
    const old = await request('GET', '/api/me', { token: ctx.a.token });
    assert.equal(old.status, 401, 'old token must be revoked after password change');
    const fresh = await request('GET', '/api/me', { token: ch.data.token });
    assert.equal(fresh.status, 200);
    const li = await login(names.a, PW2);
    assert.ok(li.token);
    ctx.a.token = li.token;
    const del = await request('DELETE', '/api/me', { token: ctx.c.token, json: { password: PW } });
    assert.equal(del.status, 200, JSON.stringify(del.data));
    const dead = await request('GET', '/api/me', { token: ctx.c.token });
    assert.equal(dead.status, 401);
    const liDead = await request('POST', '/api/auth/login', { json: { username: names.c, password: PW } });
    assert.equal(liDead.status, 401);
  });

  await step('admin and self-heal: owner login, stats, system health, monitor, permission boundary', async () => {
    const userOnAdmin = await request('GET', '/api/admin/stats', { token: ctx.b.token });
    assert.ok([401, 403].includes(userOnAdmin.status), 'normal user must not access admin API: ' + userOnAdmin.status);
    if (!IS_LOCAL) {
      // Remote (Staging) run: we must not know or guess the real owner credentials and the owner
      // account is not ours to create. Only the boundary checks are meaningful here.
      const al = await request('POST', '/api/admin/auth/login', { json: { username: OWNER_USER, password: OWNER_PW } });
      assert.equal(al.status, 401, 'unknown admin credentials must be rejected: ' + al.status);
      const noTok = await request('GET', '/api/admin/auth/me');
      assert.equal(noTok.status, 401);
      const hb = await request('POST', '/api/external-monitor/heartbeat', { json: { status: 'ok' } });
      assert.ok([401, 403, 503].includes(hb.status), 'external heartbeat without token must be rejected: ' + hb.status);
      return { remote: true, note: 'owner login / 2FA / self-heal monitor need staging owner secrets: NOT TESTED here' };
    }
    const al = await request('POST', '/api/admin/auth/login', { json: { username: OWNER_USER, password: OWNER_PW } });
    assert.equal(al.status, 200, JSON.stringify(al.data)); assert.ok(al.data.token); ctx.adminToken = al.data.token;
    const me = await request('GET', '/api/admin/auth/me', { token: ctx.adminToken });
    assert.equal(me.status, 200); assert.equal(me.data.admin.role, 'owner');
    const st = await request('GET', '/api/admin/stats', { token: ctx.adminToken });
    assert.equal(st.status, 200);
    const sh = await request('GET', '/api/admin/system-health', { token: ctx.adminToken });
    assert.equal(sh.status, 200, JSON.stringify(sh.data).slice(0, 200));
    assert.ok(sh.data && typeof sh.data === 'object');
    const mon = await request('POST', '/api/admin/system-health/monitor', { token: ctx.adminToken, json: {} });
    assert.equal(mon.status, 200, JSON.stringify(mon.data).slice(0, 200)); assert.equal(mon.data.ok, true);
    const adminOnUser = await request('GET', '/api/me', { token: ctx.adminToken });
    assert.equal(adminOnUser.status, 401, 'admin token must not authenticate on user API');
    const hb = await request('POST', '/api/external-monitor/heartbeat', { json: { status: 'ok' } });
    assert.ok([401, 403, 503].includes(hb.status), 'external heartbeat without token must be rejected: ' + hb.status);
    const badH = await request('GET', '/api/admin/users');
    assert.equal(badH.status, 401);
  });

  await step('realtime: authenticated socket connects and emits ready, bad token rejected', async () => {
    const { io } = require('socket.io-client');
    const connect = (token) => new Promise(resolve => {
      const s = io(base, { path: '/socket.io', reconnection: false, timeout: 15000, transports: ['websocket', 'polling'], auth: token ? { token } : {} });
      const done = (v) => { try { s.close(); } catch (e) {} resolve(v); };
      s.on('ready', () => done({ ok: true }));
      s.on('connect_error', e => done({ ok: false, error: String(e && e.message || e) }));
      setTimeout(() => done({ ok: false, error: 'timeout' }), 16000);
    });
    const good = await connect(ctx.b.token);
    assert.equal(good.ok, true, JSON.stringify(good));
    const bad = await connect('not-a-jwt');
    assert.equal(bad.ok, false); assert.match(bad.error, /unauthorized/i);
  });

  // Cleanup always runs (also after a failed step) and only removes accounts created by this run,
  // each account deleting itself through the same public DELETE /api/me used by the app.
  await step('cleanup: every test account created by this run deletes itself via the API', async () => {
    const targets = [
      { name: names.a, creds: [ctx.a && ctx.a, { password: PW2 }, { password: PW }] },
      { name: names.b, creds: [ctx.b, { password: PW }] },
      { name: names.c, creds: [ctx.c, { password: PW }] },
      { name: `${PREFIX}_o_${suffix}`, creds: [ctx.outsider, { password: PW }] },
    ];
    const out = {};
    for (const tgt of targets) {
      if (!tgt.creds.some(Boolean)) { out[tgt.name] = 'not-created'; continue; }
      // Account A ends the flow with PW2 (password-change step); the others still use PW.
      // Each login attempt is also the verification: 401 on every candidate means the account is gone.
      let state = 'unknown';
      for (const c of tgt.creds) {
        if (!c || !c.password) continue;
        const li = await request('POST', '/api/auth/login', { json: { username: tgt.name, password: c.password } });
        if (li.status === 200 && li.data.token) {
          const d = await request('DELETE', '/api/me', { token: li.data.token, json: { password: c.password } });
          if (d.status === 200) { state = 'deleted'; break; }
          state = 'delete-failed:' + d.status;
          break;
        }
        if (li.status === 429) { state = 'rate-limited'; break; }
        state = 'already-gone';
      }
      out[tgt.name] = state;
      if (state !== 'deleted' && state !== 'already-gone' && state !== 'not-created') {
        throw new Error('cleanup incomplete for ' + tgt.name + ': ' + state);
      }
    }
    return out;
  });
}

(async () => {
  const started = new Date().toISOString();
  let mode = IS_LOCAL ? 'local-write' : (READONLY ? 'staging-readonly' : 'staging-write');
  try {
    if (IS_LOCAL) await bootLocal();
    console.log(`SOCIA E2E [${mode}] -> ${base}`);
    await publicChecks();
    if (IS_LOCAL || (!READONLY && ALLOW_REMOTE_WRITES)) await writeFlow();
  } catch (e) {
    results.push({ name: 'harness', ok: false, error: String(e && e.stack || e).slice(0, 600) });
    console.error('HARNESS ERROR:', e);
  } finally {
    const summary = {
      mode, base, started_at: started, ended_at: new Date().toISOString(),
      total: results.length, passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length,
      steps: results,
    };
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
    console.log(`\nsummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed -> ${OUT}`);
    if (localSrv) await new Promise(r => localSrv.close(r));
    if (localCtx) { try { localCtx.realtime.close(); } catch (e) {} try { await localCtx.pool.end(); } catch (e) {} }
    process.exit(summary.failed ? 1 : 0);
  }
})();
