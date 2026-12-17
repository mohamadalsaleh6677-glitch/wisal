'use strict';
// Final comprehensive audit — regression tests for fixes made during the final review:
//  1) text-only posts: hard 300-character limit (create + edit) and a live UI counter;
//  2) Reels 7s–3min and regular videos up to 15min (MP4 duration enforced server-side; UI picks the kind);
//  3) organic discovery: public posts reach non-followers (and anonymous visitors) without any payment,
//     while private accounts / blocked users stay out; account search works for new accounts;
//  4) identity: welcome/login line + SVG flag exist only on the auth screen, Nocturne tokens are in place.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const SECRET = crypto.randomBytes(24).toString('hex');
const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-final-audit-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_PUBLIC: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';
// Realistic varied text of an exact length (passes the spam/noise rule that rejects repeated letters).
const VOCAB = ['amber','basket','canyon','dolphin','ember','forest','gallery','harbor','island','jungle','kettle','lantern','meadow','nectar','orchard','pebble','quartz','ribbon','saddle','timber','umber','velvet','willow','yonder','zephyr','acorn','bridge','candle','desert','engine','fabric','garnet','hammer','inlet','jasper','kernel','lemon','marble','nutmeg','olive','puzzle','quiver','raven','silver','temple','urchin','vessel','winter','yellow','zircon','anchor','button','cactus','daisy','eagle','falcon','glacier','honey','ivory','jacket','koala','lagoon','magnet','noodle','oyster','planet','radish','sunset','turnip','valley','wizard'];
function variedText(n) {
  const words = []; let i = 0;
  while (words.join(' ').length < n) { words.push(VOCAB[i % VOCAB.length] + (i >= VOCAB.length ? String(i) : '')); i++; }
  const cut = words.join(' ').slice(0, n);
  return /\s$/.test(cut) ? cut.slice(0, n - 1) + 'z' : cut;
}
const { createApp } = require('../src/server');
const { mp4DurationSeconds } = require('../src/storage');

let ctx, srv, base;

// Minimal ISO-BMFF (MP4) with an mvhd box carrying the real duration — enough for detectMediaType + duration checks.
function mp4OfSeconds(seconds) {
  const timescale = 1000, dur = Math.round(seconds * timescale);
  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0); mvhd.write('mvhd', 4, 'ascii');
  mvhd[8] = 0; // version 0, flags 0
  mvhd.writeUInt32BE(timescale, 20); mvhd.writeUInt32BE(dur, 24);
  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0); moov.write('moov', 4, 'ascii'); mvhd.copy(moov, 8);
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0); ftyp.write('ftyp', 4, 'ascii'); ftyp.write('isom', 8, 'ascii'); ftyp.writeUInt32BE(512, 12); ftyp.write('mp41', 16, 'ascii');
  return Buffer.concat([ftyp, moov]);
}

async function R(method, p, { token, json, form, headers } = {}) {
  const h = Object.assign({}, headers || {});
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, headers: r.headers, data };
}
async function reg(username) {
  const r = await R('POST', '/api/auth/register', { json: { username, password: PW, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
function videoForm(kind, seconds, caption = '') {
  const fd = new FormData();
  fd.append('kind', kind);
  fd.append('caption', caption);
  fd.append('media', new Blob([mp4OfSeconds(seconds)], { type: 'video/mp4' }), 'clip.mp4');
  return fd;
}

before(async () => {
  ctx = await createApp(ENV);
  srv = http.createServer(ctx.app);
  ctx.realtime.attach(srv);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions, conversation_prefs, collections, collection_items,
    close_friends, story_audience, post_views RESTART IDENTITY CASCADE`);
});
after(async () => {
  try { ctx.realtime.close(); } catch (e) {}
  try { await new Promise(r => srv.close(r)); } catch (e) {}
  try { await ctx.pool.end(); } catch (e) {}
});

test('mp4 duration reader handles version-0 mvhd boxes and ignores non-MP4 buffers', () => {
  assert.equal(mp4DurationSeconds(mp4OfSeconds(12)), 12);
  assert.equal(mp4DurationSeconds(mp4OfSeconds(181)), 181);
  assert.equal(mp4DurationSeconds(Buffer.from('not a video at all, just text')), null);
  assert.equal(mp4DurationSeconds(Buffer.alloc(0)), null);
});

test('text-only posts: exactly 300 characters allowed, 301 rejected on create and edit (server), UI counter wired', async () => {
  const u = await reg('fa_text');
  const ok = await R('POST', '/api/posts', { token: u.token, json: { kind: 'text', caption: variedText(300) } });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.kind, 'text'); assert.equal(ok.data.caption.length, 300);

  const tooLong = await R('POST', '/api/posts', { token: u.token, json: { kind: 'text', caption: variedText(301) } });
  assert.equal(tooLong.status, 400); assert.equal(tooLong.data.error, 'text_too_long'); assert.equal(tooLong.data.max, 300);

  // trimming: 300 visible characters + surrounding whitespace is fine; 301 visible characters is not
  const padded = await R('POST', '/api/posts', { token: u.token, json: { caption: '  ' + variedText(300) + '  ' } });
  assert.equal(padded.status, 201, JSON.stringify(padded.data));

  // editing an existing text post obeys the same limit
  const e1 = await R('PATCH', `/api/posts/${ok.data.id}`, { token: u.token, json: { caption: variedText(301) } });
  assert.equal(e1.status, 400); assert.equal(e1.data.error, 'text_too_long');
  const e2 = await R('PATCH', `/api/posts/${ok.data.id}`, { token: u.token, json: { caption: variedText(300) } });
  assert.equal(e2.status, 200); assert.equal(e2.data.caption.length, 300);

  // the stored caption never exceeds 300 for text posts
  const row = (await ctx.pool.query("SELECT max(char_length(caption)) AS m FROM posts WHERE user_id=$1 AND kind='text'", [u.id])).rows[0];
  assert.ok(row.m <= 300, 'stored text post exceeds 300 chars: ' + row.m);

  // UI: textarea + live counter + client guard exist
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(html, /<textarea id="capIn"[^>]*maxlength="300"/);
  assert.match(html, /id="capCount"/);
  assert.match(app, /function updateCapCount\(\)/);
  assert.match(app, /cap\.length > 300/);
  assert.match(app, /ta\.value\.length \+ ' \/ ' \+ lim/);
});

test('reels 7s–3min and regular videos up to 15min: duration enforced server-side, long video not forced into reels', async () => {
  const u = await reg('fa_video');
  const cases = [
    ['reel', 5, 400, 'reel_duration_invalid'],
    ['reel', 6.9, 400, 'reel_duration_invalid'],
    ['reel', 7, 201, null],
    ['reel', 180, 201, null],
    ['reel', 180.5, 400, 'reel_duration_invalid'],
    ['reel', 240, 400, 'reel_duration_invalid'],
    ['video', 240, 201, null],   // a 4-minute regular video is accepted (not a reel)
    ['video', 900, 201, null],
    ['video', 901, 400, 'video_too_long'],
  ];
  for (const [kind, secs, status, error] of cases) {
    const r = await R('POST', '/api/posts', { token: u.token, form: videoForm(kind, secs, 'clip') });
    assert.equal(r.status, status, `${kind} ${secs}s -> ${JSON.stringify(r.data).slice(0, 200)}`);
    if (error) assert.equal(r.data.error, error, `${kind} ${secs}s`);
    if (status === 201) assert.equal(r.data.kind, kind);
  }
  // UI: kind picker + client-side guards + reels screen only lists kind='reel'
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(html, /id="vidKindField"/); assert.match(html, /id="vidReel"/); assert.match(html, /id="vidNormal"/);
  assert.match(app, /vd < 7 \|\| vd > 180/);
  assert.match(app, /vd > 900/);
  assert.match(app, /function isReel\(p\) \{ return p && p\.kind === 'reel'; \}/);
});

test('organic discovery: a public post by a non-followed account is reachable by others and by anonymous visitors; private/blocked are not', async () => {
  const a = await reg('fa_disc_a'), b = await reg('fa_disc_b'), c = await reg('fa_disc_c');
  const made = await R('POST', '/api/posts', { token: a.token, json: { caption: 'discover-me-organically-7788' } });
  assert.equal(made.status, 201, JSON.stringify(made.data));

  // B does not follow A → still sees A's public post in the latest feed (no payment / no follow needed)
  const feedB = await R('GET', '/api/posts?limit=100', { token: b.token });
  assert.equal(feedB.status, 200);
  assert.ok(feedB.data.some(p => p.id === made.data.id), 'public post reachable by a non-follower');
  // anonymous visitors (Explore without an account) also get it
  const anon = await R('GET', '/api/posts?limit=100');
  assert.ok(anon.data.some(p => p.id === made.data.id), 'public post reachable anonymously');
  // account search finds A's profile
  const s = await R('GET', '/api/search?q=fa_disc_a', { token: b.token });
  assert.ok(Array.isArray(s.data) && s.data.some(u => u.username === 'fa_disc_a'));

  // A switches to private: B and anonymous no longer see the post; an accepted follower does
  const priv = await R('PATCH', '/api/me/settings', { token: a.token, json: { is_private: true } });
  assert.equal(priv.status, 200, JSON.stringify(priv.data));
  assert.ok(!(await R('GET', '/api/posts?limit=100', { token: b.token })).data.some(p => p.id === made.data.id), 'private post hidden from non-follower');
  assert.ok(!(await R('GET', '/api/posts?limit=100')).data.some(p => p.id === made.data.id), 'private post hidden from anonymous');
  const req = await R('POST', `/api/users/${a.id}/follow`, { token: b.token });
  assert.equal(req.status, 200);
  assert.ok(!(await R('GET', '/api/posts?limit=100', { token: b.token })).data.some(p => p.id === made.data.id), 'pending request grants nothing');
  const acc = await R('POST', `/api/users/${b.id}/follow/accept`, { token: a.token });
  assert.equal(acc.status, 200, JSON.stringify(acc.data));
  assert.ok((await R('GET', '/api/posts?limit=100', { token: b.token })).data.some(p => p.id === made.data.id), 'accepted follower sees it');

  // C blocks A → A's posts disappear for C even if public again
  await R('PATCH', '/api/me/settings', { token: a.token, json: { is_private: false } });
  const blk = await R('POST', '/api/users/fa_disc_a/block', { token: c.token });
  assert.ok([200, 201].includes(blk.status), JSON.stringify(blk.data));
  assert.ok(!(await R('GET', '/api/posts?limit=100', { token: c.token })).data.some(p => p.id === made.data.id), 'blocked author hidden');
  assert.ok(!(await R('GET', '/api/search?q=fa_disc_a', { token: c.token })).data.some(u => u.username === 'fa_disc_a'), 'blocked account hidden from search');
});

test('identity: welcome/login origin line + new Syrian flag SVG stay on the auth screen only, Nocturne palette has no violet leftovers', () => {
  const root = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');
  const chatCss = fs.readFileSync(path.join(root, 'chat-v2.css'), 'utf8');
  const iconCss = fs.readFileSync(path.join(root, 'chat-icon.css'), 'utf8');
  const svg = fs.readFileSync(path.join(root, 'flag-sy.svg'), 'utf8');

  // the line lives only inside #originStrip on the auth panel (before the app shell): aria-label + visible text
  // carry the same string, and the flag is the SVG file with no emoji character anywhere in the strip markup.
  const strip = html.match(/<div class="origin-strip" id="originStrip"[\s\S]*?<\/div>/);
  assert.ok(strip, 'origin strip exists');
  const outside = html.replace(strip[0], '');
  assert.equal((outside.match(/Syrian \| Al-Hasakah|Al-Hasakah|Hasakah/g) || []).length, 0, 'origin line must not appear outside the auth strip');
  assert.equal((strip[0].match(/Syrian \| Al-Hasakah/g) || []).length, 2);
  assert.ok(!/[\u{1F1E6}-\u{1F1FF}]/u.test(strip[0]), 'no emoji flag in the origin strip');
  const idx = html.indexOf('id="originStrip"');
  assert.ok(idx > 0 && idx < html.indexOf('id="app"'), 'origin strip sits inside the auth panel, before the app shell');
  assert.match(html, /id="originStrip"[\s\S]{0,360}<img class="origin-flag" src="\/flag-sy\.svg"/);
  // flag: green/white/black stripes + red three stars (one polygon path repeated 3x via transform, star drawn with 10 points)
  assert.match(svg, /fill="#1F8A4C"/); assert.match(svg, /fill="#FFFFFF"/); assert.match(svg, /fill="#000000"/); assert.match(svg, /fill="#CE1126"/);
  assert.ok(svg.includes('points='), 'star polygon present');

  // Nocturne tokens
  assert.match(css, /--bg:#050405/); assert.match(css, /--violet:#8E2148/); assert.match(css, /--violet-3:#5A1230/); assert.match(css, /--violet-4:#300A19/);
  // chat bubbles default to wine
  assert.match(css, /--bub-me-bg:linear-gradient\(150deg,#7E1D3C 0%,#5A1230 55%,#2E0A18 100%\)/);
  // legacy old-violet hex codes and lavender text are gone
  for (const [name, text] of [['styles.css', css], ['chat-v2.css', chatCss], ['chat-icon.css', iconCss]]) {
    assert.ok(!/#(8b5cf6|a78bfa|7c3aed|6d28d9|ede7ff|ded7ec|2b2440|141020|cfc7e6)/i.test(text), 'old violet leftover in ' + name);
  }
});
