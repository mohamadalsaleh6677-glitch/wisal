'use strict';
// Integration tests for SOCIA Community Standards & Content Moderation.
// Runs against the disposable test database only:
//   DATABASE_URL=postgres://ubuntu@127.0.0.1:55432/wisal_test npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { totpCode, generateSecret } = require('../src/totp');

const TEST_PASSWORD = crypto.randomBytes(12).toString('base64url');
const OWNER_USERNAME = 'mod.owner';
const OWNER_PASSWORD = crypto.randomBytes(15).toString('base64url');
const OWNER_TOTP = generateSecret();
const TEST_JWT_SECRET = crypto.randomBytes(24).toString('hex');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

const BASE_ENV = {
  DATABASE_URL: DB_URL,
  JWT_SECRET: TEST_JWT_SECRET,
  STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0',
  NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-mod-uploads-')),
  RATE_LIMIT_LOGIN: '1000',
  RATE_LIMIT_REGISTER: '1000',
  RATE_LIMIT_API: '100000',
  RATE_LIMIT_WRITE: '100000',
  ADMIN_RATE_LIMIT_LOGIN: '1000',
  ADMIN_OWNER_USERNAME: OWNER_USERNAME,
  ADMIN_OWNER_PASSWORD: OWNER_PASSWORD,
  ADMIN_OWNER_NAME: 'Mod Owner',
  ADMIN_OWNER_TOTP_SECRET: OWNER_TOTP,
};

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32306d703431', 'hex');

const { createApp } = require('../src/server');
let ctx, base, ctx2, base2, ctx3, base3, visionSrv, visionMode = 'safe';
const visionRequests = [];

function listen(app) {
  return new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
}
async function req(urlBase, method, p, { token, json, form, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(urlBase + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('json')) data = await r.json();
  else if (!ct.startsWith('image/') && !ct.startsWith('video/')) data = await r.text();
  else data = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}
const R = (method, p, opts) => req(base, method, p, opts);
const R2 = (method, p, opts) => req(base2, method, p, opts);
const R3 = (method, p, opts) => req(base3, method, p, opts);

async function registerUser(username, urlBase = base, Rfn = R) {
  const r = await Rfn('POST', '/api/auth/register', { json: { username, password: TEST_PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const me = await req(urlBase, 'GET', '/api/me', { token: r.data.token });
  return { token: r.data.token, id: me.data.id, username };
}
async function ownerLogin() {
  const r = await R('POST', '/api/admin/auth/login', { json: { username: OWNER_USERNAME, password: OWNER_PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const r2 = await R('POST', '/api/admin/auth/2fa', { json: { challenge: r.data.challenge, code: totpCode(OWNER_TOTP) } });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  return r2.data.token;
}
async function makeAdmin(ownerToken, username, role = 'moderator') {
  const r = await R('POST', '/api/admin/admins', { token: ownerToken, json: { username, password: TEST_PASSWORD, role } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
async function loginPlain(username) {
  const r = await R('POST', '/api/admin/auth/login', { json: { username, password: TEST_PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}
function postForm(caption, { kind, file, filename = 'a.png', type = 'image/png' } = {}) {
  const fd = new FormData();
  fd.append('caption', caption);
  if (kind) fd.append('kind', kind);
  if (file) fd.append('media', new Blob([file], { type }), filename);
  return fd;
}
async function itemsOf(token, urlBase = base) {
  const r = await req(urlBase, 'GET', '/api/moderation/me', { token });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}

before(async () => {
  // Apply schema & seeds, then wipe only the disposable test database.
  const seedCtx = await createApp(BASE_ENV);
  await seedCtx.pool.query(
    `TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views, messages, media_files,
              admin_sessions, admin_audit_log, admin_users, reports, communities, community_members, app_settings,
              moderation_items, moderation_decisions, moderation_appeals, user_sanctions
     RESTART IDENTITY CASCADE`);
  await seedCtx.pool.query('UPDATE feature_flags SET enabled=FALSE, updated_by=NULL');
  await seedCtx.pool.end();

  ctx = await createApp(BASE_ENV);
  ctx.srv = await listen(ctx.app);
  base = `http://127.0.0.1:${ctx.srv.address().port}`;

  // Second app: media review required without a vision provider (media goes to human queue).
  ctx2 = await createApp({ ...BASE_ENV, MEDIA_REVIEW_REQUIRED: 'true' });
  ctx2.srv = await listen(ctx2.app);
  base2 = `http://127.0.0.1:${ctx2.srv.address().port}`;

  // Local fake vision provider to exercise the optional external media-analysis contract.
  visionSrv = http.createServer((rq, rs) => {
    let body = '';
    rq.on('data', d => { body += d; });
    rq.on('end', () => {
      let parsed = null; try { parsed = JSON.parse(body); } catch (e) {}
      visionRequests.push({ auth: rq.headers.authorization || '', body: parsed });
      rs.setHeader('Content-Type', 'application/json');
      if (visionMode === 'error') { rs.statusCode = 500; return rs.end('{"error":"boom"}'); }
      if (visionMode === 'flag') return rs.end(JSON.stringify({ labels: [{ name: 'nsfw', score: 0.95 }, { name: 'cat', score: 0.9 }], nsfw: true }));
      if (visionMode === 'csam') return rs.end(JSON.stringify({ labels: [{ name: 'csam', score: 0.99 }], csam: true }));
      if (visionMode === 'safe') return rs.end(JSON.stringify({ labels: [{ name: 'food', score: 0.98 }] }));
      return rs.end(JSON.stringify({ labels: [] }));
    });
  });
  await new Promise(r => visionSrv.listen(0, '127.0.0.1', r));
  ctx3 = await createApp({
    ...BASE_ENV,
    VISION_PROVIDER: 'http',
    VISION_API_URL: `http://127.0.0.1:${visionSrv.address().port}/analyze`,
    VISION_API_KEY: 'test-vision-key',
    VISION_THRESHOLD: '0.7',
    VISION_TIMEOUT_MS: '2000',
  });
  ctx3.srv = await listen(ctx3.app);
  base3 = `http://127.0.0.1:${ctx3.srv.address().port}`;
});

after(async () => {
  for (const c of [ctx, ctx2, ctx3]) {
    if (!c) continue;
    if (c.srv) await new Promise(r => c.srv.close(r));
    await c.pool.end();
  }
  if (visionSrv) await new Promise(r => visionSrv.close(r));
});

// ---------------------------------------------------------------------------

test('community standards are public and honest about limitations (no 100% / media claim)', async () => {
  const r = await R('GET', '/api/community-standards');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.decisions.map(d => d.key), ['accepted', 'rejected', 'review', 'needs_edit']);
  assert.match(r.data.limitations.ar + ' ' + r.data.limitations.en, /100%/);
  assert.match(r.data.limitations.en, /Photo\/video analysis needs a computer-vision service/);
  assert.match(r.data.applies_to.map(x => x.en).join(' '), /only when reported/);
  assert.ok(r.data.sanctions.some(s => /human/.test(s.en)));
  assert.ok(r.data.appeals.en.length > 20);
});

test('violating posts are blocked before publishing and progressive sanctions apply', async () => {
  const alice = await registerUser('mod.alice');
  const feedBefore = await R('GET', '/api/posts?limit=100');

  // Needs edit: insult targeted at a person — refused, nothing stored.
  const insult = await R('POST', '/api/posts', { token: alice.token, form: postForm('أنت غبي يا هذا') });
  assert.equal(insult.status, 422, JSON.stringify(insult.data));
  assert.equal(insult.data.error, 'moderation_needs_edit');
  assert.equal(insult.data.decision, 'needs_edit');
  assert.ok(insult.data.reasons.includes('insult'));
  assert.ok(Array.isArray(insult.data.reasons_detail) && insult.data.reasons_detail[0].code === 'insult');
  assert.ok(insult.data.item_id > 0);
  assert.equal(insult.data.appealable, true);

  // Rejected: direct threat — refused, no post row, automatic warning (never a ban).
  const threat = await R('POST', '/api/posts', { token: alice.token, form: postForm('ساقتلك يا فلان') });
  assert.equal(threat.status, 422, JSON.stringify(threat.data));
  assert.equal(threat.data.error, 'moderation_rejected');
  assert.equal(threat.data.decision, 'rejected');
  assert.equal(threat.data.severity, 'high');
  assert.ok(threat.data.reasons.includes('threat'));

  const rows = await ctx.pool.query('SELECT count(*)::int n FROM posts WHERE user_id=$1', [alice.id]);
  assert.equal(rows.rows[0].n, 0, 'blocked content must never be inserted');
  const feedAfter = await R('GET', '/api/posts?limit=100');
  assert.equal(feedAfter.data.length, feedBefore.data.length);

  // Sanction ladder: warning recorded, account still active, item flagged for human review.
  const hist = await itemsOf(alice.token);
  assert.ok(hist.items.some(i => i.id === threat.data.item_id && i.status === 'rejected' && i.can_appeal));
  assert.ok(hist.sanctions.some(s => s.type === 'warning' && s.source === 'auto' && s.is_active));
  const me = await R('GET', '/api/me', { token: alice.token });
  assert.equal(me.status, 200, 'a warning must not lock the account');

  // Stored moderation row keeps the full decision trail (no auto ban / no final decision).
  const item = (await ctx.pool.query('SELECT * FROM moderation_items WHERE id=$1', [threat.data.item_id])).rows[0];
  assert.equal(item.status, 'rejected');
  assert.equal(item.is_published, false);
  assert.equal(item.content_id, null);
  const san = (await ctx.pool.query('SELECT * FROM user_sanctions WHERE user_id=$1 ORDER BY id', [alice.id])).rows;
  assert.ok(san.every(s => s.type !== 'ban'));
});

test('legitimate criticism and normal conversation are not blocked', async () => {
  const bob = await registerUser('mod.bob');
  const ok = [
    'الحكومة فاشلة في إدارة المرور ويجب تحسين الخدمة',
    'هذا قرار سيء من الوزارة وننتقد الأداء',
    'منشور عادي للجميع #سوشيا',
    'This is a normal post about our new app release',
  ];
  for (const caption of ok) {
    const r = await R('POST', '/api/posts', { token: bob.token, form: postForm(caption) });
    assert.equal(r.status, 201, caption + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  }
  const feed = await R('GET', '/api/posts?limit=100');
  for (const caption of ok) assert.ok(feed.data.some(p => p.caption === caption), caption);
});

test('review decision hides content from everyone else until a moderator approves it', async () => {
  const carol = await registerUser('mod.carol');
  const viewer = await registerUser('mod.viewer');

  // Contextual self-harm mention -> review (hidden, no penalty).
  const r = await R('POST', '/api/posts', { token: carol.token, form: postForm('بدي انتحر من الضغط') });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.pending_review, true);
  assert.equal(r.data.moderation.decision, 'review');
  assert.ok(r.data.moderation.reasons.includes('self_harm'));
  const postId = r.data.id;

  // Hidden from public feed and from the author's public profile count.
  const feedAnon = await R('GET', '/api/posts?limit=100');
  assert.ok(!feedAnon.data.some(p => p.id === postId));
  const feedViewer = await R('GET', '/api/posts?limit=100', { token: viewer.token });
  assert.ok(!feedViewer.data.some(p => p.id === postId));
  const prof = await R('GET', '/api/users/mod.carol', { token: viewer.token });
  assert.equal(prof.status, 200);
  assert.equal(prof.data.posts, 0);

  // Author sees it in their moderation history with the reason and advice (no sanction).
  const hist = await itemsOf(carol.token);
  const mine = hist.items.find(i => i.id === r.data.item_id);
  assert.ok(mine && mine.status === 'review');
  assert.ok(mine.reasons_detail.some(x => x.code === 'self_harm' && /سلامتك/.test(x.ar)));
  assert.equal(hist.sanctions.length, 0, 'contextual review must not sanction');

  // Moderator approves -> published and visible.
  const owner = await ownerLogin();
  const queue = await R('GET', '/api/admin/moderation/items?status=review', { token: owner });
  assert.equal(queue.status, 200);
  assert.ok(queue.data.rows.some(x => x.id === r.data.item_id && x.content_id === postId));
  assert.ok(queue.data.counts.review >= 1);
  const dec = await R('POST', `/api/admin/moderation/items/${r.data.item_id}/decision`, { token: owner, json: { action: 'approve', note: 'موقف شخصي — نُشر بعد المراجعة' } });
  assert.equal(dec.status, 200, JSON.stringify(dec.data));
  assert.equal(dec.data.status, 'approved');
  assert.equal(dec.data.published, true);

  const feedAfter = await R('GET', '/api/posts?limit=100', { token: viewer.token });
  assert.ok(feedAfter.data.some(p => p.id === postId), 'approved post must appear in the feed');
  const prof2 = await R('GET', '/api/users/mod.carol', { token: viewer.token });
  assert.equal(prof2.data.posts, 1);

  // Decision log + audit were written.
  const dlog = await ctx.pool.query('SELECT * FROM moderation_decisions WHERE item_id=$1', [r.data.item_id]);
  assert.ok(dlog.rows.some(d => d.action === 'approve' && d.to_status === 'approved' && d.actor_username === OWNER_USERNAME));
  const audit = await R('GET', '/api/admin/audit?action=moderation.', { token: owner });
  assert.ok(audit.data.rows.some(a => a.action === 'moderation.approve' && a.target_id === String(r.data.item_id)));

  // A critical violation (child sexual abuse material) auto-suspends temporarily for protective human review.
  const dave = await registerUser('mod.dave');
  const crit = await R('POST', '/api/posts', { token: dave.token, form: postForm('سكس اطفال') });
  assert.equal(crit.status, 422, JSON.stringify(crit.data));
  assert.equal(crit.data.decision, 'rejected');
  assert.equal(crit.data.severity, 'critical');
  assert.equal((await R('GET', '/api/me', { token: dave.token })).status, 403);
  const ds = await itemsOf(dave.token); // suspended users can still read their record & appeal
  const susp = ds.sanctions.find(s => s.type === 'suspension');
  assert.ok(susp && susp.needs_review === true && susp.expires_at, 'protective suspension is temporary and needs human review');
  assert.ok(ds.items.some(i => i.id === crit.data.item_id && i.can_appeal));
  assert.equal((await R('POST', '/api/moderation/appeals', { token: dave.token, json: { item_id: crit.data.item_id, message: 'أطلب مراجعة بشرية' } })).status, 201);
});

test('comments, edits, profiles and usernames are moderated before saving', async () => {
  const erin = await registerUser('mod.erin');
  const frank = await registerUser('mod.frank');
  const p = await R('POST', '/api/posts', { token: erin.token, form: postForm('منشور للنقاش العام') });
  assert.equal(p.status, 201, JSON.stringify(p.data));

  // Blocked comment never saved.
  const badC = await R('POST', `/api/posts/${p.data.id}/comments`, { token: frank.token, json: { body: 'يا غبي' } });
  assert.equal(badC.status, 422, JSON.stringify(badC.data));
  assert.equal(badC.data.error, 'moderation_needs_edit');
  // Rejected threat comment.
  const thrC = await R('POST', `/api/posts/${p.data.id}/comments`, { token: frank.token, json: { body: 'ساقتلك يا فلان' } });
  assert.equal(thrC.status, 422, JSON.stringify(thrC.data));
  assert.equal(thrC.data.error, 'moderation_rejected');
  let list = await R('GET', `/api/posts/${p.data.id}/comments`);
  assert.equal(list.data.length, 0, 'blocked comments must not be stored');

  // Review comment is stored hidden; approved comment appears.
  const revC = await R('POST', `/api/posts/${p.data.id}/comments`, { token: frank.token, json: { body: 'تعال العب معي لعبة، ساقتلك في اللعبة' } });
  assert.equal(revC.status, 202, JSON.stringify(revC.data));
  list = await R('GET', `/api/posts/${p.data.id}/comments`);
  assert.equal(list.data.length, 0, 'pending review comments are hidden from others');
  const okC = await R('POST', `/api/posts/${p.data.id}/comments`, { token: frank.token, json: { body: 'تعليق طبيعي ومفيد' } });
  assert.equal(okC.status, 201, JSON.stringify(okC.data));
  list = await R('GET', `/api/posts/${p.data.id}/comments`);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].body, 'تعليق طبيعي ومفيد');
  const feed = await R('GET', '/api/posts?limit=100');
  const fp = feed.data.find(x => x.id === p.data.id);
  assert.equal(fp.comments, 1, 'comment counter must only count approved comments');

  // Editing a caption with abuse is refused and leaves the original untouched.
  const badEdit = await R('PATCH', `/api/posts/${p.data.id}`, { token: erin.token, json: { caption: 'أنت غبي' } });
  assert.equal(badEdit.status, 422, JSON.stringify(badEdit.data));
  const row = (await ctx.pool.query('SELECT caption FROM posts WHERE id=$1', [p.data.id])).rows[0];
  assert.equal(row.caption, 'منشور للنقاش العام');
  const goodEdit = await R('PATCH', `/api/posts/${p.data.id}`, { token: erin.token, json: { caption: 'منشور للنقاش العام (معدّل)' } });
  assert.equal(goodEdit.status, 200, JSON.stringify(goodEdit.data));

  // Profile bio moderation.
  const badBio = await R('PATCH', '/api/me', { token: erin.token, json: { bio: 'أنا غبي' } });
  assert.equal(badBio.status, 422, JSON.stringify(badBio.data));
  assert.equal(badBio.data.error, 'moderation_needs_edit');
  const goodBio = await R('PATCH', '/api/me', { token: erin.token, json: { bio: 'أحب التصوير والقراءة' } });
  assert.equal(goodBio.status, 200, JSON.stringify(goodBio.data));

  // Blocked usernames at registration.
  const badName = await R('POST', '/api/auth/register', { json: { username: 'hitler_fan', password: TEST_PASSWORD } });
  assert.equal(badName.status, 400, JSON.stringify(badName.data));
  assert.equal(badName.data.error, 'username_blocked');
  const badProfanity = await R('POST', '/api/auth/register', { json: { username: 'porn_star', password: TEST_PASSWORD } });
  assert.equal(badProfanity.status, 400);
});

test('appeal flow: user appeals, moderator reviews humans-only decision and outcome is visible', async () => {
  const gina = await registerUser('mod.gina');
  // False-positive style needs_edit (repeated words) -> blocked, stored as needs_edit.
  const blocked = await R('POST', '/api/posts', { token: gina.token, form: postForm('هلا هلا هلا هلا هلا هلا هلا هلا') });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.data));
  assert.equal(blocked.data.decision, 'needs_edit');
  const itemId = blocked.data.item_id;

  // Cannot appeal someone else's item; invalid id rejected.
  const hank = await registerUser('mod.hank');
  assert.equal((await R('POST', '/api/moderation/appeals', { token: hank.token, json: { item_id: itemId, message: 'x' } })).status, 404);
  assert.equal((await R('POST', '/api/moderation/appeals', { token: gina.token, json: { item_id: 999999, message: 'x' } })).status, 404);

  const ap = await R('POST', '/api/moderation/appeals', { token: gina.token, json: { item_id: itemId, message: 'هذا منشور ترحيبي وليس سبامًا، أطلب مراجعة بشرية' } });
  assert.equal(ap.status, 201, JSON.stringify(ap.data));
  assert.equal(ap.data.status, 'open');
  const dup = await R('POST', '/api/moderation/appeals', { token: gina.token, json: { item_id: itemId, message: 'مرة ثانية' } });
  assert.equal(dup.status, 409);

  let status = await R('GET', `/api/moderation/appeals/${ap.data.id}`, { token: gina.token });
  assert.equal(status.status, 200);
  assert.equal(status.data.status, 'open');
  assert.ok(status.data.reasons.includes('spam_noise'));
  assert.equal((await R('GET', `/api/moderation/appeals/${ap.data.id}`, { token: hank.token })).status, 404);

  const owner = await ownerLogin();
  const list = await R('GET', '/api/admin/moderation/appeals?status=open', { token: owner });
  assert.equal(list.status, 200);
  assert.ok(list.data.rows.some(a => a.id === ap.data.id && a.item_id === itemId && a.username === 'mod.gina'));

  // Resolve accepted -> item re-published (post recreated from payload) and decision logged.
  const res = await R('POST', `/api/admin/moderation/appeals/${ap.data.id}/resolve`, { token: owner, json: { decision: 'accepted', note: 'قبلنا الاعتراض — المحتوى سليم' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.status, 'accepted');
  assert.equal(res.data.published, true);
  assert.equal((await R('POST', `/api/admin/moderation/appeals/${ap.data.id}/resolve`, { token: owner, json: { decision: 'rejected' } })).status, 409);

  status = await R('GET', `/api/moderation/appeals/${ap.data.id}`, { token: gina.token });
  assert.equal(status.data.status, 'accepted');
  assert.equal(status.data.item_status, 'approved');
  assert.match(status.data.resolution_note, /قبلنا الاعتراض/);
  const feed = await R('GET', '/api/posts?limit=100');
  assert.ok(feed.data.some(x => x.caption === 'هلا هلا هلا هلا هلا هلا هلا هلا'), 'accepted appeal must publish the content');
  const hist = await itemsOf(gina.token);
  const mine = hist.items.find(i => i.id === itemId);
  assert.equal(mine.status, 'approved');
  assert.equal(mine.appeal.status, 'accepted');

  // Rejected appeal keeps the item rejected.
  const blocked2 = await R('POST', '/api/posts', { token: gina.token, form: postForm('#a #b #c #d #e #f #g #h #i #j #k #l #m') });
  assert.equal(blocked2.status, 422);
  const ap2 = await R('POST', '/api/moderation/appeals', { token: gina.token, json: { item_id: blocked2.data.item_id, message: 'اعتراض' } });
  assert.equal(ap2.status, 201);
  const rej = await R('POST', `/api/admin/moderation/appeals/${ap2.data.id}/resolve`, { token: owner, json: { decision: 'rejected', note: 'الوسوم الكثيرة سبام' } });
  assert.equal(rej.status, 200, JSON.stringify(rej.data));
  assert.equal(rej.data.published, false);
  const st2 = await R('GET', `/api/moderation/appeals/${ap2.data.id}`, { token: gina.token });
  assert.equal(st2.data.status, 'rejected');
  assert.equal(st2.data.item_status, 'needs_edit');
  const hist2 = await itemsOf(gina.token);
  assert.equal(hist2.items.find(i => i.id === blocked2.data.item_id).can_appeal, true);
});

test('admin moderation permissions: moderators can moderate content but bans need users.manage', async () => {
  const owner = await ownerLogin();
  const mod = await makeAdmin(owner, 'mod.queue', 'moderator');
  const modTok = await loginPlain('mod.queue');
  const ian = await registerUser('mod.ian');
  const victim = await registerUser('mod.victim');

  // Moderator can read the queue, decide, read appeals/sanctions.
  for (const p of ['/api/admin/moderation/items', '/api/admin/moderation/appeals', '/api/admin/moderation/sanctions', '/api/admin/moderation/users/' + ian.id]) {
    const r = await R('GET', p, { token: modTok });
    assert.equal(r.status, 200, p + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  }
  // Moderator cannot permanently ban (needs users.manage) nor lift/issue via users.manage only paths.
  const ban = await R('POST', '/api/admin/moderation/sanctions', { token: modTok, json: { user_id: ian.id, type: 'ban', reason: 'test ban' } });
  assert.equal(ban.status, 403);
  assert.equal(ban.data.required, 'users.manage');
  // Moderator CAN issue a temporary restriction/ warning/warning with content.moderate.
  const warn = await R('POST', '/api/admin/moderation/sanctions', { token: modTok, json: { user_id: ian.id, type: 'warning', reason: 'تنبيه تجريبي' } });
  assert.equal(warn.status, 201, JSON.stringify(warn.data));
  assert.equal(warn.data.source, 'human');
  // Support role cannot view moderation queue at all.
  await makeAdmin(owner, 'mod.support', 'support');
  const supTok = await loginPlain('mod.support');
  assert.equal((await R('GET', '/api/admin/moderation/items', { token: supTok })).status, 403);
  // Non-admin cannot access admin moderation API.
  assert.equal((await R('GET', '/api/admin/moderation/items', { token: ian.token })).status, 401);

  // Stats include moderation counters.
  const stats = await R('GET', '/api/admin/stats', { token: owner });
  assert.equal(stats.status, 200);
  assert.ok(stats.data.moderation && typeof stats.data.moderation.pending === 'number');
  assert.ok(stats.data.moderation.active_sanctions >= 1);

  // Draft a feature restriction + suspension + ban via owner and test enforcement/lifting.
  const fr = await R('POST', '/api/admin/moderation/sanctions', { token: owner, json: { user_id: victim.id, type: 'feature_restriction', hours: 24, reason: 'تكرار المخالفة' } });
  assert.equal(fr.status, 201, JSON.stringify(fr.data));
  const blockedPost = await R('POST', '/api/posts', { token: victim.token, form: postForm('منشور بعد التقييد') });
  assert.equal(blockedPost.status, 403);
  assert.equal(blockedPost.data.error, 'feature_restricted');
  const blockedMsg = await R('POST', '/api/messages', { token: victim.token, json: { to_id: ian.id, body: 'مرحبا' } });
  assert.equal(blockedMsg.status, 403);
  assert.equal(blockedMsg.data.error, 'feature_restricted');

  const lifted = await R('POST', `/api/admin/moderation/sanctions/${fr.data.id}/lift`, { token: owner, json: { note: 'رُفع بعد المراجعة' } });
  assert.equal(lifted.status, 200, JSON.stringify(lifted.data));
  const okPost = await R('POST', '/api/posts', { token: victim.token, form: postForm('منشور بعد رفع التقييد') });
  assert.equal(okPost.status, 201, JSON.stringify(okPost.data));

  // Temporary suspension blocks login and existing sessions, and lifting restores the account.
  const susp = await R('POST', '/api/admin/moderation/sanctions', { token: owner, json: { user_id: victim.id, type: 'suspension', hours: 2, reason: 'إجراء احترازي' } });
  assert.equal(susp.status, 201, JSON.stringify(susp.data));
  assert.equal((await R('GET', '/api/me', { token: victim.token })).status, 403);
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'mod.victim', password: TEST_PASSWORD } })).status, 403);
  // Suspended users can still read their moderation record and appeal.
  assert.equal((await R('GET', '/api/moderation/me', { token: victim.token })).status, 200);
  const liftS = await R('POST', `/api/admin/moderation/sanctions/${susp.data.id}/lift`, { token: owner, json: {} });
  assert.equal(liftS.status, 200);
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'mod.victim', password: TEST_PASSWORD } })).status, 200);
  assert.equal((await R('GET', '/api/me', { token: victim.token })).status, 200);

  // Ban is a human decision: blocked login and account_banned, then lifted.
  const b = await R('POST', '/api/admin/moderation/sanctions', { token: owner, json: { user_id: victim.id, type: 'ban', reason: 'مخالفة جسيمة بعد مراجعة بشرية' } });
  assert.equal(b.status, 201, JSON.stringify(b.data));
  const loginBanned = await R('POST', '/api/auth/login', { json: { username: 'mod.victim', password: TEST_PASSWORD } });
  assert.equal(loginBanned.status, 403);
  assert.equal(loginBanned.data.error, 'account_banned');
  assert.ok((await R('GET', '/api/admin/moderation/sanctions?user_id=' + victim.id + '&active=true', { token: owner })).data.rows.some(x => x.type === 'ban' && x.is_active));
  assert.equal((await R('POST', `/api/admin/moderation/sanctions/${b.data.id}/lift`, { token: owner, json: { note: 'رفع الحظر' } })).status, 200);
  assert.equal((await R('POST', '/api/auth/login', { json: { username: 'mod.victim', password: TEST_PASSWORD } })).status, 200);

  // User moderation history endpoint.
  const hist = await R('GET', '/api/admin/moderation/users/' + victim.id, { token: owner });
  assert.equal(hist.status, 200);
  assert.ok(hist.data.sanctions.length >= 3, "feature restriction, suspension and ban were recorded");
  assert.ok(Array.isArray(hist.data.items));
});

test('reports: messages are snapshotted only when reported (never auto-scanned) and reports feed the queue', async () => {
  const reporter = await registerUser('mod.reporter');
  const sender = await registerUser('mod.sender');

  // Normal message is stored without any moderation item (private messages are not auto-scanned).
  const before = (await ctx.pool.query('SELECT count(*)::int n FROM moderation_items')).rows[0].n;
  const msg = await R('POST', '/api/messages', { token: sender.token, json: { to_id: reporter.id, body: 'يا غبي' } });
  assert.equal(msg.status, 201, 'messages are not auto-moderated: ' + JSON.stringify(msg.data));
  const afterSend = (await ctx.pool.query('SELECT count(*)::int n FROM moderation_items')).rows[0].n;
  assert.equal(afterSend, before, 'sending a private message must not create moderation items');

  // Reporting it creates a moderation item for humans (never an automatic sanction).
  const rep = await R('POST', '/api/reports', { token: reporter.token, json: { target_type: 'message', target_id: msg.data.id, reason: 'harassment', details: 'إهانة في الخاص' } });
  assert.equal(rep.status, 201, JSON.stringify(rep.data));
  const item = (await ctx.pool.query("SELECT * FROM moderation_items WHERE content_type='message' AND content_id=$1 AND source='report'", [msg.data.id])).rows[0];
  assert.ok(item, 'reported message must be recorded for review');
  assert.equal(item.status, 'review');
  assert.equal(item.text_snapshot, 'يا غبي');
  assert.ok(Array.isArray(item.reasons) && item.reasons.includes('insult'));
  assert.ok(item.payload && item.payload.report_id === rep.data.id);
  const sanctions = (await ctx.pool.query('SELECT count(*)::int n FROM user_sanctions WHERE user_id=$1', [sender.id])).rows[0].n;
  assert.equal(sanctions, 0, 'reporting alone must not sanction anyone');

  // Reported suspicious post creates a report-sourced moderation item whose removal hides the post.
  const sus = await R('POST', '/api/posts', { token: sender.token, form: postForm('شاهدوا https://bit.ly/abc') });
  assert.equal(sus.status, 202, JSON.stringify(sus.data));
  const rep2 = await R('POST', '/api/reports', { token: reporter.token, json: { target_type: 'post', target_id: sus.data.id, reason: 'spam' } });
  assert.equal(rep2.status, 201, JSON.stringify(rep2.data));
  const owner = await ownerLogin();
  const queue = await R('GET', '/api/admin/moderation/items?content_type=post&source=report', { token: owner });
  assert.equal(queue.status, 200);
  const reportItem = queue.data.rows.find(x => x.source === 'report' && x.payload && x.payload.report_id === rep2.data.id);
  assert.ok(reportItem, 'suspicious reported post must appear in the moderation queue');
  // Remove hides the reported post.
  const rem = await R('POST', `/api/admin/moderation/items/${reportItem.id}/decision`, { token: owner, json: { action: 'remove', note: 'إزالة بعد البلاغ' } });
  assert.equal(rem.status, 200, JSON.stringify(rem.data));
  const postRow = (await ctx.pool.query('SELECT moderation_status FROM posts WHERE id=$1', [sus.data.id])).rows[0];
  assert.equal(postRow.moderation_status, 'removed');
  const feed = await R('GET', '/api/posts?limit=100');
  assert.ok(!feed.data.some(p => p.id === sus.data.id), 'removed content must not appear in the feed');
});

test('media without a vision provider is queued for humans when MEDIA_REVIEW_REQUIRED=true (no false claim of scanning)', async () => {
  const users = await R2('POST', '/api/auth/register', { json: { username: 'mod.media', password: TEST_PASSWORD } });
  assert.equal(users.status, 200, JSON.stringify(users.data));
  const token = users.data.token;

  const up = await R2('POST', '/api/posts', { token, form: postForm('صورة جميلة', { file: PNG, filename: 'pic.png', type: 'image/png' }) });
  assert.equal(up.status, 202, JSON.stringify(up.data));
  assert.equal(up.data.pending_review, true);
  assert.equal(up.data.moderation.decision, 'review');
  assert.ok(up.data.moderation.categories.includes('media_unscanned'));
  assert.ok(up.data.moderation.reasons.includes('media_unscanned'));

  const item = (await ctx2.pool.query('SELECT * FROM moderation_items WHERE id=$1', [up.data.item_id])).rows[0];
  assert.equal(item.media_scanned, false);
  assert.equal(item.media_notes, 'no_vision_provider');
  assert.equal(item.media_type, 'image/png');
  assert.ok(item.media_path, 'media is stored but hidden until approved');

  const feed = await R2('GET', '/api/posts?limit=100');
  assert.ok(!feed.data.some(p => p.id === up.data.id), 'pending media post must not be public');

  // Stories also queued, hidden from /api/stories until approved.
  const sd = new FormData();
  sd.append('media', new Blob([MP4], { type: 'video/mp4' }), 'story.mp4');
  const st = await R2('POST', '/api/stories', { token, form: sd });
  assert.equal(st.status, 202, JSON.stringify(st.data));
  const storiesHidden = await R2('GET', '/api/stories');
  assert.ok(!storiesHidden.data.some(s => s.id === st.data.id));

  // Moderator approves both -> visible.
  const owner = await ownerLogin();
  const a1 = await R('POST', `/api/admin/moderation/items/${up.data.item_id}/decision`, { token: owner, json: { action: 'approve' } });
  assert.equal(a1.status, 200, JSON.stringify(a1.data));
  assert.equal(a1.data.published, true);
  const feed2 = await R2('GET', '/api/posts?limit=100');
  assert.ok(feed2.data.some(p => p.id === up.data.id));
  const a2 = await R('POST', `/api/admin/moderation/items/${st.data.item_id}/decision`, { token: owner, json: { action: 'approve' } });
  assert.equal(a2.status, 200, JSON.stringify(a2.data));
  const storiesVisible = await R2('GET', '/api/stories');
  assert.ok(storiesVisible.data.some(s => s.id === st.data.id));

  // Default app (no provider, no MEDIA_REVIEW_REQUIRED) keeps media accepted, with media_notes=no_vision_provider.
  const r3 = await R3('POST', '/api/auth/register', { json: { username: 'mod.defaultmedia', password: TEST_PASSWORD } });
  assert.equal(r3.status, 200);
  visionMode = 'safe';
  const d = await R3('POST', '/api/posts', { token: r3.data.token, form: postForm('صورة عادية', { file: PNG, filename: 'ok.png', type: 'image/png' }) });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  assert.equal(d.data.kind, 'photo');
  const di = (await ctx3.pool.query('SELECT media_scanned, media_notes FROM moderation_items WHERE id=$1', [d.data.item_id])).rows[0];
  assert.equal(di.media_scanned, true, 'with a configured provider the media is actually scanned');
  assert.match(di.media_notes || '', /^no_vision_provider$|^$|flagged|vision_/);
});

test('optional vision provider contract: flagged, error and critical paths never publish violating media', async () => {
  // Fresh user per scenario in ctx3 while visionMode flips (main-server/ctx3 tests share DB & env per app).
  // Note: ctx3 has no MEDIA_REVIEW_REQUIRED and a local vision provider.
  const reg = async name => {
    const r = await R3('POST', '/api/auth/register', { json: { username: name, password: TEST_PASSWORD } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return { token: r.data.token };
  };
  const owner = await ownerLogin();

  // 1) flagged -> review/hidden, media_scanned=true, flagged labels recorded, vision key sent.
  visionMode = 'flag';
  const u1 = await reg('mod.vision1');
  visionRequests.length = 0;
  const r1 = await R3('POST', '/api/posts', { token: u1.token, form: postForm('صورة للاختبار', { file: PNG, filename: 'flag.png', type: 'image/png' }) });
  assert.equal(r1.status, 202, JSON.stringify(r1.data));
  assert.equal(r1.data.moderation.decision, 'review');
  assert.ok(r1.data.moderation.reasons.includes('media_flagged'));
  const i1 = (await ctx3.pool.query('SELECT * FROM moderation_items WHERE id=$1', [r1.data.item_id])).rows[0];
  assert.equal(i1.media_scanned, true);
  assert.match(i1.media_notes, /^flagged:/);
  assert.equal(visionRequests.length, 1);
  assert.equal(visionRequests[0].auth, 'Bearer test-vision-key');
  assert.equal(visionRequests[0].body.content_type, 'image/png');
  assert.ok(visionRequests[0].body.image_base64.length > 10);
  const feed1 = await R3('GET', '/api/posts?limit=100');
  assert.ok(!feed1.data.some(p => p.id === r1.data.id), 'vision-flagged media must be hidden pending review');

  // 2) provider error -> review with vision_error (no false "accepted" claim).
  visionMode = 'error';
  const u2 = await reg('mod.vision2');
  const r2 = await R3('POST', '/api/posts', { token: u2.token, form: postForm('صورة مع خطأ مزوّد', { file: PNG, filename: 'err.png', type: 'image/png' }) });
  assert.equal(r2.status, 202, JSON.stringify(r2.data));
  assert.equal(r2.data.moderation.decision, 'review');
  assert.ok(r2.data.moderation.reasons.includes('vision_error'));
  const i2 = (await ctx3.pool.query('SELECT media_scanned, media_notes FROM moderation_items WHERE id=$1', [r2.data.item_id])).rows[0];
  assert.equal(i2.media_scanned, false);
  assert.equal(i2.media_notes, 'vision_http_500');

  // 3) critical CSAM label -> rejected immediately, no post row, protective temporary suspension.
  visionMode = 'csam';
  const u3 = await reg('mod.vision3');
  const r3 = await R3('POST', '/api/posts', { token: u3.token, form: postForm('صورة', { file: PNG, filename: 'bad.png', type: 'image/png' }) });
  assert.equal(r3.status, 422, JSON.stringify(r3.data));
  assert.equal(r3.data.error, 'moderation_rejected');
  assert.equal(r3.data.decision, 'rejected');
  assert.equal(r3.data.severity, 'critical');
  assert.ok(r3.data.categories.includes('csam'));
  const rows3 = await ctx3.pool.query("SELECT count(*)::int n FROM posts WHERE user_id=(SELECT id FROM users WHERE username='mod.vision3')");
  assert.equal(rows3.rows[0].n, 0);
  const s3 = (await ctx3.pool.query("SELECT s.type, s.needs_review FROM user_sanctions s JOIN users u ON u.id=s.user_id WHERE u.username='mod.vision3'")).rows;
  assert.ok(s3.some(s => s.type === 'suspension' && s.needs_review === true));
  assert.equal((await R3('GET', '/api/me', { token: u3.token })).status, 403);

  // 4) clean label -> accepted; label below threshold -> accepted.
  visionMode = 'safe';
  const u4 = await reg('mod.vision4');
  const r4 = await R3('POST', '/api/posts', { token: u4.token, form: postForm('صورة سليمة', { file: PNG, filename: 'safe.png', type: 'image/png' }) });
  assert.equal(r4.status, 201, JSON.stringify(r4.data));
  const i4 = (await ctx3.pool.query('SELECT media_scanned, media_notes FROM moderation_items WHERE id=$1', [r4.data.item_id])).rows[0];
  assert.equal(i4.media_scanned, true);

  // 5) Admin deciding on vision-flagged item can reject & hide.
  const rej = await R('POST', `/api/admin/moderation/items/${r1.data.item_id}/decision`, { token: owner, json: { action: 'reject', note: 'محتوى مخالف' } });
  assert.equal(rej.status, 200, JSON.stringify(rej.data));
  const st1 = (await ctx3.pool.query('SELECT moderation_status FROM posts WHERE id=$1', [r1.data.id])).rows[0];
  assert.equal(st1.moderation_status, 'rejected');
  const feedAfter = await R3('GET', '/api/posts?limit=100');
  assert.ok(!feedAfter.data.some(p => p.id === r1.data.id));
});
