'use strict';
// A6: feed keyset pagination (created_at, id), aggregated counts, and configurable statement_timeout.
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
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-feed-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const PW = 'Str0ng-Passw0rd-2026';
const { createApp } = require('../src/server');
let ctx, srv, base;

const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
async function R(method, p, { token, json } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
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
async function makePost(tok, caption) {
  const r = await R('POST', '/api/posts', { token: tok, json: { kind: 'text', caption } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

before(async () => {
  ctx = await createApp(ENV);
  srv = await listen(ctx.app);
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions RESTART IDENTITY CASCADE`);
});
after(async () => { if (srv) srv.close(); if (ctx) await ctx.pool.end(); });

test('keyset cursor pages through the feed without duplicates or gaps, even with equal timestamps', async () => {
  const a = await reg('fd_alice'), b = await reg('fd_bob');
  const made = [];
  for (let i = 0; i < 7; i++) made.push(await makePost(i % 2 ? a.token : b.token, 'post ' + i));
  // Force two posts to share the exact same created_at to exercise the id tie-breaker.
  await ctx.pool.query("UPDATE posts SET created_at='2026-01-01T00:00:00Z' WHERE id = ANY($1)", [[made[1].id, made[2].id]]);

  const all = await R('GET', '/api/posts?limit=100');
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('x-feed-mode'), 'offset');
  assert.equal(all.headers.get('x-next-cursor'), null, 'no cursor when everything fits on one page');
  const expected = all.data.map(p => p.id);
  assert.equal(expected.length, 7);
  // Descending created_at, then descending id for ties.
  for (let i = 1; i < all.data.length; i++) {
    const prev = all.data[i - 1], cur = all.data[i];
    assert.ok(prev.created_at > cur.created_at || (prev.created_at === cur.created_at && prev.id > cur.id), 'feed order must be created_at DESC, id DESC');
  }
  assert.ok(Object.keys(all.data[0]).every(k => !k.startsWith('_')), 'internal fields must not leak');

  // Walk the feed with limit=2 using cursors.
  const seen = [];
  let cursor = null, pages = 0;
  while (true) {
    const url = '/api/posts?limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    const r = await R('GET', url);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // First page is offset mode (offset 0) but still returns X-Next-Cursor; later pages are pure keyset.
    assert.equal(r.headers.get('x-feed-mode'), cursor ? 'keyset' : 'offset');
    assert.ok(r.data.length <= 2);
    seen.push(...r.data.map(p => p.id));
    pages++;
    cursor = r.headers.get('x-next-cursor');
    if (!cursor) break;
    assert.ok(pages < 10, 'pagination must terminate');
  }
  assert.equal(pages, 4, '7 items with limit 2 => 4 pages');
  assert.deepEqual(seen, expected, 'cursor pages must match the full list exactly');

  // Offset still works for older clients and yields the same sequence.
  const off1 = await R('GET', '/api/posts?limit=3&offset=0');
  const off2 = await R('GET', '/api/posts?limit=3&offset=3');
  assert.equal(off1.headers.get('x-feed-mode'), 'offset');
  assert.deepEqual([...off1.data, ...off2.data].map(p => p.id), expected.slice(0, 6));

  // Kind filter + cursor.
  const txt = await R('GET', '/api/posts?kind=text&limit=2');
  assert.equal(txt.status, 200);
  assert.equal(txt.data.length, 2);
  assert.ok(txt.data.every(p => p.kind === 'text'));

  // Invalid cursors are rejected cleanly.
  for (const bad of ['abc', '2026-01-01T00:00:00Z|', 'not-a-date|p1', '2026-01-01T00:00:00Z|bad id!']) {
    const r = await R('GET', '/api/posts?cursor=' + encodeURIComponent(bad));
    assert.equal(r.status, 400, 'bad cursor: ' + bad);
    assert.deepEqual(r.data, { error: 'invalid_cursor' });
  }
});

test('aggregated counts respect moderation, likes, saves and private accounts', async () => {
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions RESTART IDENTITY CASCADE`);
  const a = await reg('fd_c1'), b = await reg('fd_c2'), c = await reg('fd_c3'), priv = await reg('fd_priv');
  const p = await makePost(a.token, 'counted post');

  assert.equal((await R('POST', `/api/posts/${p.id}/like`, { token: b.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${p.id}/like`, { token: a.token })).status, 200);
  assert.equal((await R('POST', `/api/posts/${p.id}/comments`, { token: b.token, json: { body: 'first comment' } })).status, 201);
  const c2 = await R('POST', `/api/posts/${p.id}/comments`, { token: a.token, json: { body: 'second comment' } });
  assert.equal(c2.status, 201);
  // A comment that is not approved must not be counted.
  await ctx.pool.query("UPDATE comments SET moderation_status='review' WHERE id=$1", [c2.data.id]);
  assert.equal((await R('POST', `/api/posts/${p.id}/save`, { token: c.token })).status, 200);

  const anon = await R('GET', '/api/posts?limit=100');
  let row = anon.data.find(x => x.id === p.id);
  assert.equal(row.likes, 2);
  assert.equal(row.comments, 1, 'only approved comments are counted');
  assert.equal(row.liked_by_me, false);
  assert.equal(row.saved_by_me, false);

  const asB = await R('GET', '/api/posts?limit=100', { token: b.token });
  row = asB.data.find(x => x.id === p.id);
  assert.equal(row.liked_by_me, true);
  assert.equal(row.saved_by_me, false);

  const asC = await R('GET', '/api/posts?limit=100', { token: c.token });
  row = asC.data.find(x => x.id === p.id);
  assert.equal(row.liked_by_me, false, 'no likes, saved_by_me must still be true (LEFT JOIN LATERAL)');
  assert.equal(row.saved_by_me, true);

  // Unlike + unsave update the counts.
  assert.equal((await R('DELETE', `/api/posts/${p.id}/like`, { token: b.token })).status, 200);
  assert.equal((await R('DELETE', `/api/posts/${p.id}/save`, { token: c.token })).status, 200);
  const after = await R('GET', '/api/posts?limit=100', { token: c.token });
  row = after.data.find(x => x.id === p.id);
  assert.equal(row.likes, 1);
  assert.equal(row.saved_by_me, false);

  // Private account post: hidden from anonymous, visible (and counted) for the owner.
  await R('PATCH', '/api/me/settings', { token: priv.token, json: { is_private: true } });
  const pp = await makePost(priv.token, 'private post');
  const anon2 = await R('GET', '/api/posts?limit=100');
  assert.ok(!anon2.data.some(x => x.id === pp.id));
  const owner2 = await R('GET', '/api/posts?limit=100', { token: priv.token });
  const pr = owner2.data.find(x => x.id === pp.id);
  assert.ok(pr);
  assert.equal(pr.likes, 0);
  assert.equal(pr.comments, 0);
  assert.equal(pr.liked_by_me, false);
  assert.equal(pr.saved_by_me, false);
});

test('DB_STATEMENT_TIMEOUT_MS cancels runaway queries on the pool', async () => {
  const env2 = { ...ENV, JWT_SECRET: crypto.randomBytes(24).toString('hex'), DB_STATEMENT_TIMEOUT_MS: '80', UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-feed2-')) };
  const c2 = await createApp(env2);
  try {
    await assert.rejects(
      () => c2.pool.query('SELECT pg_sleep(0.3)'),
      e => e && (e.code === '57014' || /statement timeout/i.test(e.message || '')),
      'pg_sleep longer than the configured statement timeout must be cancelled');
    assert.equal((await c2.pool.query('SELECT 1 AS ok')).rows[0].ok, 1, 'pool stays usable after a cancelled statement');
  } finally { await c2.pool.end(); }
});
