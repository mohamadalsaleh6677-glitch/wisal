'use strict';
// Per-user conversation icon: each side of a conversation stores and sees only its own choice.
// Requires a disposable PostgreSQL database (DATABASE_URL=...). Two separate accounts are used.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const TEST_PASSWORD = crypto.randomBytes(12).toString('base64url');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32306d703431', 'hex');

const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: crypto.randomBytes(24).toString('hex'), STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0', NODE_ENV: 'test', APP_ORIGINS: 'https://app.example',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-chaticon-')),
  RATE_LIMIT_LOGIN: '500', RATE_LIMIT_REGISTER: '500', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
};
const { createApp } = require('../src/server');
let ctx, base;
const R = async (method, p, { token, json, form } = {}) => {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('json')) data = await r.json();
  else if (!ct.startsWith('image/')) data = await r.text();
  else data = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
};
const register = async username => {
  const r = await R('POST', '/api/auth/register', { json: { username, password: TEST_PASSWORD, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const imgForm = withId => { const f = new FormData(); f.append('with', String(withId)); f.append('media', new Blob([PNG], { type: 'image/png' }), 'icon.png'); return f; };

before(async () => {
  ctx = await createApp(ENV);
  await new Promise(res => { ctx.srv = ctx.app.listen(0, '127.0.0.1', res); });
  base = `http://127.0.0.1:${ctx.srv.address().port}`;
  await ctx.pool.query('TRUNCATE conversation_prefs, users RESTART IDENTITY CASCADE');
});
after(async () => { if (ctx) { ctx.srv.close(); await ctx.pool.end(); } });

test('conversation icon: each side keeps its own choice (two separate accounts)', async () => {
  const A = await register('icon_ahmad'), B = await register('icon_bayan'), C = await register('icon_sara');
  const a = { token: A.token, id: A.user.id }, b = { token: B.token, id: B.user.id };

  // Default before any choice
  let r = await R('GET', `/api/messages/icon?with=${b.id}`, { token: a.token });
  assert.equal(r.status, 200); assert.equal(r.data.default, true); assert.equal(r.data.icon_key, null);

  // A picks the "coffee" preset for the conversation with B
  r = await R('PUT', '/api/messages/icon', { token: a.token, json: { with: b.id, icon_key: 'coffee' } });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.icon_key, 'coffee'); assert.equal(r.data.default, false);
  // A sees it; B still sees the default (A's choice never leaks to B)
  r = await R('GET', `/api/messages/icon?with=${b.id}`, { token: a.token }); assert.equal(r.data.icon_key, 'coffee');
  r = await R('GET', `/api/messages/icon?with=${a.id}`, { token: b.token }); assert.equal(r.data.default, true); assert.equal(r.data.icon_key, null);

  // B picks a different preset ("moon"); A's choice stays "coffee"
  r = await R('PUT', '/api/messages/icon', { token: b.token, json: { with: a.id, icon_key: 'moon' } });
  assert.equal(r.status, 200); assert.equal(r.data.icon_key, 'moon');
  r = await R('GET', `/api/messages/icon?with=${b.id}`, { token: a.token }); assert.equal(r.data.icon_key, 'coffee');
  r = await R('GET', `/api/messages/icon?with=${a.id}`, { token: b.token }); assert.equal(r.data.icon_key, 'moon');

  // B replaces with a photo from the device (image only); A is still unaffected
  r = await R('POST', '/api/messages/icon', { token: b.token, form: imgForm(a.id) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.ok(/^\/media\/[a-f0-9]+$/.test(r.data.icon_url), r.data.icon_url); assert.equal(r.data.icon_key, null);
  const bPhoto = r.data.icon_url;
  r = await R('GET', `/api/messages/icon?with=${a.id}`, { token: b.token }); assert.equal(r.data.icon_url, bPhoto); assert.equal(r.data.icon_key, null);
  r = await R('GET', `/api/messages/icon?with=${b.id}`, { token: a.token }); assert.equal(r.data.icon_key, 'coffee'); assert.equal(r.data.icon_url, null);
  // the uploaded icon is a real stored media file for B only
  const media = await fetch(base + bPhoto); assert.equal(media.status, 200); assert.equal(media.headers.get('content-type'), 'image/png');

  // /all returns only my own icons, keyed by the other participant
  r = await R('GET', '/api/messages/icon/all', { token: a.token });
  assert.deepEqual(r.data.icons, { [b.id]: { key: 'coffee', url: null } });
  r = await R('GET', '/api/messages/icon/all', { token: b.token });
  assert.deepEqual(r.data.icons, { [a.id]: { key: null, url: bPhoto } });
  // a third account sees nothing of either conversation
  r = await R('GET', '/api/messages/icon/all', { token: C.token }); assert.deepEqual(r.data.icons, {});

  // exactly two rows exist, one per (user, peer) direction
  const rows = (await ctx.pool.query('SELECT user_id, peer_id FROM conversation_prefs ORDER BY user_id')).rows;
  assert.deepEqual(rows, [{ user_id: a.id, peer_id: b.id }, { user_id: b.id, peer_id: a.id }]);

  // A resets to default; B keeps the personal photo
  r = await R('DELETE', `/api/messages/icon?with=${b.id}`, { token: a.token }); assert.equal(r.status, 200); assert.equal(r.data.default, true);
  r = await R('GET', `/api/messages/icon?with=${b.id}`, { token: a.token }); assert.equal(r.data.default, true);
  r = await R('GET', `/api/messages/icon?with=${a.id}`, { token: b.token }); assert.equal(r.data.icon_url, bPhoto);
});

test('conversation icon: validation, auth and image-only upload', async () => {
  const A = await register('icon_omar'), B = await register('icon_lina');
  const a = { token: A.token, id: A.user.id }, b = { token: B.token, id: B.user.id };

  assert.equal((await R('GET', `/api/messages/icon?with=${b.id}`)).status, 401);
  assert.equal((await R('PUT', '/api/messages/icon', { json: { with: b.id, icon_key: 'coffee' } })).status, 401);
  // invalid preset key
  let r = await R('PUT', '/api/messages/icon', { token: a.token, json: { with: b.id, icon_key: 'not_a_preset' } });
  assert.equal(r.status, 400); assert.equal(r.data.error, 'invalid_icon');
  // missing / unknown / self peer
  assert.equal((await R('GET', '/api/messages/icon', { token: a.token })).status, 400);
  assert.equal((await R('PUT', '/api/messages/icon', { token: a.token, json: { with: 999999, icon_key: 'book' } })).status, 404);
  assert.equal((await R('PUT', '/api/messages/icon', { token: a.token, json: { with: a.id, icon_key: 'book' } })).status, 404);
  // non-image upload is refused and nothing is stored
  const bad = new FormData(); bad.append('with', String(b.id)); bad.append('media', new Blob([MP4], { type: 'video/mp4' }), 'clip.mp4');
  r = await R('POST', '/api/messages/icon', { token: a.token, form: bad });
  assert.equal(r.status, 415);
  const n = (await ctx.pool.query('SELECT count(*)::int n FROM conversation_prefs WHERE user_id=$1', [a.id])).rows[0].n;
  assert.equal(n, 0);
  // upload without a file is rejected
  const empty = new FormData(); empty.append('with', String(b.id));
  r = await R('POST', '/api/messages/icon', { token: a.token, form: empty });
  assert.equal(r.status, 400);
});
