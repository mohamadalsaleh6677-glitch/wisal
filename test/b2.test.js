'use strict';
// Backblaze B2 direct media (Staging rollout) — synthetic data only, no cloud credentials.
// A local stub speaks the S3 REST subset used here (presigned PUT/GET, HEAD, DELETE) and verifies the
// SigV4 presigned signature + expiry, so the real @aws-sdk presigner/client code path runs offline.
// This does NOT prove live B2 behaviour (bucket CORS, key scope, TLS): that stays for the Staging smoke test.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PW = 'Str0ng-Passw0rd-2026';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const KB = 600;
const KB_BUF = Buffer.concat([PNG, Buffer.alloc(KB - PNG.length, 7)]);
const GB = 1024 ** 3;
const sha256hex = b => crypto.createHash('sha256').update(b).digest('hex');
const b64 = buf => Buffer.from(buf).toString('base64');

// ---- stub bucket credentials (fake, test-only) ----
const KEY_ID = 'testkeyid123';
const APP_KEY = 'testappsecret123';
const BUCKET = 'socia-staging-b2-test';
const REGION = 'us-east-005';
const STUB = { checksumOnHead: false };

const objects = new Map(); // `${bucket}/${key}` -> { body, ct }
const requests = [];
let s3srv, s3Endpoint;

const enc = v => encodeURIComponent(v).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function verifyPresigned(req, u) {
  const q = u.searchParams;
  if (q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return 'bad_algorithm';
  const cred = String(q.get('X-Amz-Credential') || '').split('/');
  const [keyId, date, region, service] = cred;
  if (keyId !== KEY_ID || region !== REGION || service !== 's3') return 'bad_credential';
  const amzDate = String(q.get('X-Amz-Date') || '');
  const expires = Number(q.get('X-Amz-Expires') || 0);
  const t = Date.UTC(+amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8), +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15));
  if (!Number.isFinite(t) || !(expires > 0)) return 'bad_date';
  if (Math.floor(Date.now() / 1000) > Math.floor(t / 1000) + expires) return 'expired';
  const signedHeaders = String(q.get('X-Amz-SignedHeaders') || '').split(';').filter(Boolean);
  const pairs = [];
  for (const [k, v] of u.searchParams.entries()) if (k !== 'X-Amz-Signature') pairs.push([enc(k), enc(v)]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
  const canonQuery = pairs.map(([k, v]) => k + '=' + v).join('&');
  const canonicalHeaders = signedHeaders.map(h => {
    const v = h === 'host' ? req.headers.host : req.headers[h];
    return h + ':' + String(v == null ? '' : v).trim().replace(/\s+/g, ' ') + '\n';
  }).join('');
  const canonicalRequest = [req.method, u.pathname, canonQuery, canonicalHeaders, signedHeaders.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + APP_KEY, date), region), 's3'), 'aws4_request');
  const expected = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return expected === String(q.get('X-Amz-Signature') || '') ? null : 'signature_mismatch';
}

function startStub() {
  s3srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://stub');
      const rec = { method: req.method, path: u.pathname, query: u.search, range: req.headers.range || null, ct: req.headers['content-type'] || null, rejected: null };
      requests.push(rec);
      // Native B2 b2_authorize_account (used by /api/b2/diag native_probe): HTTP Basic auth, no bucket.
      if (req.method === 'POST' && u.pathname === '/b2api/v3/b2_authorize_account') {
        // B2 API v3 requires a JSON object body; an empty body yields 400 bad_request (as live B2 does).
        const nct = String(req.headers['content-type'] || '').toLowerCase();
        if (!nct.startsWith('application/json') || !body.toString('utf8').trim().startsWith('{')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ status: 400, code: 'bad_request', message: 'object should start with brace' }));
        }
        let user = '', pass = '';
        const a = String(req.headers.authorization || '');
        if (a.startsWith('Basic ')) { const d = Buffer.from(a.slice(6), 'base64').toString('utf8'); const i = d.indexOf(':'); user = d.slice(0, i); pass = d.slice(i + 1); }
        if (user === KEY_ID && pass === APP_KEY) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ accountId: 'acct-test', authorizationToken: 'tok-test', allowed: { bucketId: 'bid-test', bucketName: BUCKET, capabilities: ['listFiles', 'readFiles', 'writeFiles'] } }));
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 401, code: 'unauthorized', message: 'invalid' }));
      }
      // ListObjectsV2 (used by /api/b2/diag auth probe): GET on the bucket without touching objects.
      if (req.method === 'GET' && (u.pathname === '/' + BUCKET || u.pathname === '/' + BUCKET + '/') && u.searchParams.get('list-type') === '2') {
        const authz = String(req.headers.authorization || '');
        if (!/^AWS4-HMAC-SHA256 /.test(authz)) { res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>AccessDenied</Code></Error>'); }
        const km = /Credential=([^/]+)\//.exec(authz);
        if (km && km[1].startsWith('bad')) { res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>InvalidAccessKeyId</Code><Message>The Access Key Id you provided does not exist in our records.</Message></Error>'); }
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>' + BUCKET + '</Name><KeyCount>0</KeyCount><MaxKeys>0</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>');
      }
      const m = /^\/([^/]+)\/(.+)$/.exec(u.pathname);
      if (!m || m[1] !== BUCKET) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>NoSuchBucket</Code></Error>'); }
      const k = m[1] + '/' + m[2];
      const presigned = u.searchParams.has('X-Amz-Signature');
      if (presigned) {
        const err = verifyPresigned(req, u);
        if (err) { rec.rejected = err; res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>AccessDenied</Code><Message>' + err + '</Message></Error>'); }
      } else if (!/^AWS4-HMAC-SHA256 /.test(String(req.headers.authorization || ''))) {
        rec.rejected = 'unsigned'; res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>AccessDenied</Code></Error>');
      }
      if (req.method === 'PUT') {
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const ck = String(req.headers['x-amz-checksum-sha256'] || '');
        if (!ct || !ck) { rec.rejected = 'missing_signed_header'; res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>AccessDenied</Code><Message>missing signed header</Message></Error>'); }
        if (b64(Buffer.from(sha256hex(body), 'hex')) !== ck) { rec.rejected = 'checksum'; res.writeHead(400, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>XAmzContentChecksumMismatch</Code></Error>'); }
        objects.set(k, { body: Buffer.from(body), ct });
        res.writeHead(200, { ETag: '"stub-etag"', 'x-amz-checksum-sha256': ck }); return res.end();
      }
      const it = objects.get(k);
      if (req.method === 'HEAD') {
        if (!it) { res.writeHead(404); return res.end(); }
        const h = { 'Content-Type': it.ct, 'Content-Length': String(it.body.length), 'Accept-Ranges': 'bytes' };
        if (STUB.checksumOnHead) h['x-amz-checksum-sha256'] = b64(Buffer.from(sha256hex(it.body), 'hex'));
        res.writeHead(200, h); return res.end();
      }
      if (req.method === 'GET') {
        if (!it) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
        const r = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
        if (r) {
          const len = it.body.length, s = Number(r[1]), e = r[2] === '' ? len - 1 : Math.min(Number(r[2]), len - 1);
          if (s >= len || s > e) { res.writeHead(416, { 'Content-Range': 'bytes */' + len }); return res.end(); }
          const part = it.body.subarray(s, e + 1);
          res.writeHead(206, { 'Content-Type': it.ct, 'Content-Length': String(part.length), 'Content-Range': `bytes ${s}-${e}/${len}`, 'Accept-Ranges': 'bytes' });
          return res.end(part);
        }
        res.writeHead(200, { 'Content-Type': it.ct, 'Content-Length': String(it.body.length), 'Accept-Ranges': 'bytes' });
        return res.end(it.body);
      }
      if (req.method === 'DELETE') { objects.delete(k); res.writeHead(204); return res.end(); }
      res.writeHead(405); res.end();
    });
  });
  return new Promise(resolve => s3srv.listen(0, '127.0.0.1', () => { s3Endpoint = `http://127.0.0.1:${s3srv.address().port}`; resolve(); }));
}

const { createApp } = require('../src/server');
const { createB2 } = require('../src/b2');
const { validateCorsConfig } = require('../scripts/b2/apply-cors');

const baseEnv = () => ({
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'test',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-b2-')),
  RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
  B2_BUCKET: BUCKET, B2_REGION: REGION, B2_ENDPOINT: s3Endpoint, B2_API_URL: s3Endpoint, B2_FORCE_PATH_STYLE: 'true',
  B2_KEY_ID: KEY_ID, B2_APP_KEY: APP_KEY, B2_MAX_UPLOAD_MB: '1',
});

async function makeCtx(overrides = {}) {
  const ctx = await createApp({ ...baseEnv(), ...overrides });
  const srv = await new Promise(resolve => { const s = ctx.app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { ctx, srv, base: `http://127.0.0.1:${srv.address().port}` };
}
async function closeCtx(c) { await new Promise(r => c.srv.close(r)); await c.ctx.pool.end(); }

async function R(base, method, p, { token, json, form, headers = {}, redirect = 'follow' } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body, redirect });
  const ct = r.headers.get('content-type') || '';
  let data = null;
  if (redirect !== 'manual') {
    if (ct.includes('json')) data = await r.json();
    else if (ct.startsWith('image/')) data = Buffer.from(await r.arrayBuffer());
    else data = await r.text();
  }
  return { status: r.status, headers: r.headers, data };
}
async function reg(base, username) {
  const r = await R(base, 'POST', '/api/auth/register', { json: { username, password: PW, display_name: username } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.user.id, username };
}
function imgForm() {
  const fd = new FormData();
  fd.append('kind', 'photo'); fd.append('caption', 'legacy');
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'pic.png');
  return fd;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TRUNCATE = `TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
  messages, media_files, media_access, user_blocks, reports, conversation_prefs, b2_media, b2_quota_events RESTART IDENTITY CASCADE`;
async function resetDb(pool) { await pool.query(TRUNCATE); }

let main, owner, other;
const initBody = (over = {}) => ({ content_type: 'image/png', size: PNG.length, sha256: sha256hex(PNG), filename: 'pic.png', ...over });
async function initUpload(base, token, over = {}) {
  const r = await R(base, 'POST', '/api/b2/media', { token, json: initBody(over) });
  return r;
}
async function putPresigned(init, body, headers) {
  const h = { ...init.data.upload.headers, ...(headers || {}) };
  const r = await fetch(init.data.upload.url, { method: 'PUT', headers: h, body });
  return { status: r.status, text: await r.text() };
}
async function uploadReady(base, token, over = {}, body = PNG, ct) {
  const init = await initUpload(base, token, over);
  assert.equal(init.status, 201, JSON.stringify(init.data));
  const h = ct ? { 'Content-Type': ct } : undefined;
  const put = await putPresigned(init, body, h);
  assert.equal(put.status, 200, put.text);
  const fin = await R(base, 'POST', `/api/b2/media/${init.data.id}/finalize`, { token });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  return { init, fin };
}

before(async () => {
  await startStub();
  main = await makeCtx({ B2_STORAGE_ENABLED: 'true' });
});
after(async () => {
  if (main) await closeCtx(main);
  if (s3srv) s3srv.close();
});

// ---------------------------------------------------------------------------
test('1) flag closed (default): /api/b2/* does not exist; legacy media_files + /media/:file keep working', async () => {
  const c = await makeCtx({ B2_STORAGE_ENABLED: 'false' });
  try {
    await resetDb(c.ctx.pool);
    assert.equal(c.ctx.b2.enabled, false);
    const u = await reg(c.base, 'off_user');
    assert.equal((await R(c.base, 'GET', '/api/b2/status', { token: u.token })).status, 404);
    assert.equal((await initUpload(c.base, u.token)).status, 404, 'init route not mounted when flag is off');
    const up = await R(c.base, 'POST', '/api/posts', { token: u.token, form: imgForm() });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const name = up.data.media_path.replace(/^\/media\//, '');
    const row = await c.ctx.pool.query('SELECT 1 FROM media_files WHERE name=$1', [name]);
    assert.equal(row.rowCount, 1, 'legacy upload still stored in media_files');
    const full = await fetch(c.base + up.data.media_path);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), PNG);
    const ranged = await fetch(c.base + up.data.media_path, { headers: { Range: 'bytes=0-7' } });
    assert.equal(ranged.status, 206);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), PNG.subarray(0, 8));
  } finally { await closeCtx(c); }
});

test('2) flag on without credentials: fails closed (503), status reports unconfigured, legacy media untouched', async () => {
  const c = await makeCtx({ B2_STORAGE_ENABLED: 'true', B2_KEY_ID: '', B2_APP_KEY: '' });
  try {
    await resetDb(c.ctx.pool);
    assert.equal(c.ctx.b2.enabled, true);
    assert.equal(c.ctx.b2.configured, false);
    const u = await reg(c.base, 'nocreds_user');
    const st = await R(c.base, 'GET', '/api/b2/status', { token: u.token });
    assert.equal(st.status, 200); assert.equal(st.data.enabled, true); assert.equal(st.data.configured, false);
    const init = await initUpload(c.base, u.token);
    assert.equal(init.status, 503); assert.equal(init.data.error, 'b2_not_configured');
    const up = await R(c.base, 'POST', '/api/posts', { token: u.token, form: imgForm() });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const media = await fetch(c.base + up.data.media_path);
    assert.equal(media.status, 200); assert.deepEqual(Buffer.from(await media.arrayBuffer()), PNG);
  } finally { await closeCtx(c); }
});

test('3) auth, validation and happy path: pending -> direct PUT -> finalize ready -> 302 presigned GET with Range -> HEAD liveness', async () => {
  await resetDb(main.ctx.pool);
  owner = await reg(main.base, 'b2_owner');
  other = await reg(main.base, 'b2_other');

  // --- unauthorized / unauthenticated ---
  assert.equal((await R(main.base, 'GET', '/api/b2/status')).status, 401);
  assert.equal((await R(main.base, 'GET', '/api/b2/diag')).status, 401);
  assert.equal((await R(main.base, 'POST', '/api/b2/media', { json: initBody() })).status, 401);
  // --- safe diagnostics: credential shape + live read-only auth probe, no values exposed ---
  const diag = await R(main.base, 'GET', '/api/b2/diag', { token: owner.token });
  assert.equal(diag.status, 200, JSON.stringify(diag.data));
  assert.equal(diag.data.configured, true);
  assert.equal(diag.data.bucket, BUCKET);
  assert.equal(diag.data.region, REGION);
  assert.equal(diag.data.credentials.normalized, false);
  assert.equal(diag.data.credentials.repaired, false);
  assert.equal(diag.data.credentials.source, 'env');
  assert.equal(diag.data.credentials.cleaned.key_id.removed_total, 0);
  assert.equal(diag.data.credentials.cleaned.app_key.removed_total, 0);
  assert.equal(diag.data.native_probe.repair.applied, false);
  assert.equal(diag.data.credentials.key_id.lowercase_only, true);
  assert.equal(diag.data.credentials.key_id.pattern_ok, false);
  assert.equal(diag.data.credentials.app_key.kind, 'other');
  assert.equal(diag.data.credentials.app_key.pattern_ok, false);
  assert.equal(diag.data.credentials.key_id.length, KEY_ID.length);
  assert.equal(diag.data.credentials.key_id.charset_ok, true);
  assert.equal(diag.data.credentials.app_key.length, APP_KEY.length);
  assert.equal(diag.data.credentials.app_key.charset_ok, true);
  assert.equal(diag.data.credentials.key_id_equals_app_key, false);
  assert.equal(diag.data.probe.ok, true, JSON.stringify(diag.data.probe));
  assert.equal(diag.data.probe.code, 'OK');
  assert.equal(diag.data.probe.hint, 'ok');
  assert.equal(diag.data.native_probe.ok, true, JSON.stringify(diag.data.native_probe));
  assert.equal(diag.data.native_probe.http_status, 200);
  assert.equal(diag.data.native_probe.code, 'OK');
  assert.equal(diag.data.native_probe.restricted_to_bucket, true);
  assert.equal(diag.data.native_probe.bucket_name, BUCKET);
  assert.equal(diag.data.native_probe.bucket_matches, true);
  assert.ok(diag.data.native_probe.capabilities.includes('writeFiles'));
  const diagText = JSON.stringify(diag.data);
  assert.ok(!diagText.includes(KEY_ID) && !diagText.includes(APP_KEY), 'diagnostics must not contain credential values');
  assert.ok(!diagText.includes('tok-test') && !diagText.includes('acct-test'), 'diagnostics must not expose auth token or account id');
  // --- validation ---
  assert.equal((await initUpload(main.base, owner.token, { content_type: 'application/x-msdownload' })).status, 400);
  assert.equal((await initUpload(main.base, owner.token, { sha256: 'abc' })).status, 400);
  assert.equal((await initUpload(main.base, owner.token, { size: 0 })).status, 400);
  const big = await initUpload(main.base, owner.token, { size: 2 * 1024 * 1024 });
  assert.equal(big.status, 413); assert.equal(big.data.error, 'file_too_large');

  // --- init: pending + short-lived presigned PUT with signed content-type + checksum header ---
  const init = await initUpload(main.base, owner.token);
  assert.equal(init.status, 201, JSON.stringify(init.data));
  assert.equal(init.data.state, 'pending');
  const u = new URL(init.data.upload.url);
  assert.equal(u.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '300');
  assert.ok(u.searchParams.get('X-Amz-Signature'));
  const signed = u.searchParams.get('X-Amz-SignedHeaders').split(';');
  assert.ok(signed.includes('content-type'), 'content-type is a signed header');
  assert.ok(signed.includes('x-amz-checksum-sha256') || u.searchParams.get('x-amz-checksum-sha256') === b64(Buffer.from(sha256hex(PNG), 'hex')), 'checksum is bound to the signature (signed header or signed query param)');
  assert.equal(init.data.upload.headers['Content-Type'], 'image/png');
  assert.equal(init.data.upload.headers['x-amz-checksum-sha256'], b64(Buffer.from(sha256hex(PNG), 'hex')));
  assert.ok(!/content-type=/i.test(u.search), 'content-type is never hoisted into the query string');
  const key = init.data.object_key;

  // pending object cannot be read before finalize
  const early = await R(main.base, 'GET', `/api/b2/media/${init.data.id}?redirect=0`, { token: owner.token });
  assert.equal(early.status, 409); assert.equal(early.data.error, 'not_ready');

  // --- direct upload to the bucket (not through Render) ---
  const put = await putPresigned(init, PNG);
  assert.equal(put.status, 200, put.text);
  assert.ok(objects.has(BUCKET + '/' + key), 'object exists in the stub bucket');

  // --- finalize: size + type + sha256 verified ---
  const fin = await R(main.base, 'POST', `/api/b2/media/${init.data.id}/finalize`, { token: owner.token });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  assert.equal(fin.data.state, 'ready');
  assert.equal(fin.data.verified_size, PNG.length);
  assert.equal(fin.data.verified_sha256, sha256hex(PNG));
  assert.equal(fin.data.verified_type, 'image/png');
  // idempotent finalize
  const fin2 = await R(main.base, 'POST', `/api/b2/media/${init.data.id}/finalize`, { token: owner.token });
  assert.equal(fin2.status, 200); assert.equal(fin2.data.state, 'ready');

  // --- ownership: another user cannot read, finalize or delete a private object ---
  assert.equal((await R(main.base, 'GET', `/api/b2/media/${init.data.id}?redirect=0`, { token: other.token })).status, 404);
  assert.equal((await R(main.base, 'POST', `/api/b2/media/${init.data.id}/finalize`, { token: other.token })).status, 404);
  assert.equal((await R(main.base, 'DELETE', `/api/b2/media/${init.data.id}`, { token: other.token })).status, 404);

  // --- playback: HEAD liveness happened before signing, then 302 to a short-lived presigned GET ---
  const before = requests.length;
  const redir = await R(main.base, 'GET', `/api/b2/media/${init.data.id}`, { token: owner.token, redirect: 'manual', headers: { Accept: 'text/html' } });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('cache-control'), 'no-store');
  const loc = new URL(redir.headers.get('location'));
  assert.equal(loc.searchParams.get('X-Amz-Expires'), '120');
  assert.ok(loc.searchParams.get('X-Amz-Signature'));
  assert.ok(requests.slice(before).some(r => r.method === 'HEAD'), 'HEAD liveness check ran before presigning');
  assert.ok(!requests.slice(before).some(r => r.method === 'GET'), 'no media bytes fetched through the API');

  // Range is served directly by the bucket (206 + Content-Range)
  const ranged = await fetch(loc, { headers: { Range: 'bytes=0-7' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-7/${PNG.length}`);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), PNG.subarray(0, 8));
  const full = await fetch(loc);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), PNG);

  // JSON mode for API clients
  const js = await R(main.base, 'GET', `/api/b2/media/${init.data.id}?redirect=0`, { token: owner.token });
  assert.equal(js.status, 200); assert.equal(js.data.method, 'GET'); assert.equal(js.data.expires_in, 120);
  assert.equal(js.data.size, PNG.length); assert.equal(js.data.range_supported, true);

  // public visibility allows another signed-in user; private stays private
  const pub = await uploadReady(main.base, owner.token, { visibility: 'public' });
  const pubGet = await R(main.base, 'GET', `/api/b2/media/${pub.init.data.id}?redirect=0`, { token: other.token });
  assert.equal(pubGet.status, 200);
  assert.equal((await R(main.base, 'GET', `/api/b2/media/${pub.init.data.id}?redirect=0`, { token: owner.token })).status, 200);

  // --- HEAD liveness before signing: vanished object is never signed ---
  objects.delete(BUCKET + '/' + key);
  const gone = await R(main.base, 'GET', `/api/b2/media/${init.data.id}?redirect=0`, { token: owner.token });
  assert.equal(gone.status, 404); assert.equal(gone.data.error, 'object_missing');
  const row = (await main.ctx.pool.query('SELECT state, error_code FROM b2_media WHERE id=$1', [init.data.id])).rows[0];
  assert.equal(row.state, 'failed'); assert.equal(row.error_code, 'object_missing');
  const again = await R(main.base, 'GET', `/api/b2/media/${init.data.id}?redirect=0`, { token: owner.token });
  assert.equal(again.status, 409, 'a failed object is not signed either');
});

test('4) expired presigned URLs (PUT + GET) and expired upload session', async () => {
  const short = await makeCtx({ B2_STORAGE_ENABLED: 'true', B2_PRESIGN_PUT_TTL_SECONDS: '1', B2_PRESIGN_GET_TTL_SECONDS: '1', B2_UPLOAD_SESSION_TTL_SECONDS: '1' });
  try {
    const putInit = await initUpload(short.base, owner.token);
    assert.equal(putInit.status, 201);
    const sessionInit = await initUpload(short.base, owner.token);
    assert.equal(sessionInit.status, 201);
    // a ready object uploaded with the normal TTL (main ctx), read URL requested with 1s TTL
    const ready = await uploadReady(main.base, owner.token);
    const getUrl = new URL((await R(short.base, 'GET', `/api/b2/media/${ready.init.data.id}?redirect=0`, { token: owner.token })).data.url);
    assert.equal(getUrl.searchParams.get('X-Amz-Expires'), '1');
    await sleep(2300);

    const put = await putPresigned(putInit, PNG);
    assert.equal(put.status, 403, 'expired presigned PUT is rejected by the bucket');
    assert.ok(/expired/.test(put.text));
    const get = await fetch(getUrl);
    assert.equal(get.status, 403, 'expired presigned GET is rejected by the bucket');
    assert.ok((await get.text()).includes('expired'));
    const fin = await R(short.base, 'POST', `/api/b2/media/${sessionInit.data.id}/finalize`, { token: owner.token });
    assert.equal(fin.status, 410); assert.equal(fin.data.error, 'upload_expired');
    const row = (await short.ctx.pool.query('SELECT state, error_code FROM b2_media WHERE id=$1', [sessionInit.data.id])).rows[0];
    assert.equal(row.state, 'failed'); assert.equal(row.error_code, 'upload_expired');
    // expired pending sessions are swept and release their quota reservation
    await short.ctx.b2.sweepExpired();
    const u = await short.ctx.b2.usage();
    assert.equal(u.pendingCount, 0);
  } finally { await closeCtx(short); }
});

test('5) wrong size / type / SHA-256: rejected at finalize, marked failed, object cleaned up', async () => {
  // 5a) wrong SHA-256 sent on PUT: the bucket itself rejects the body (signed checksum header)
  const initPut = await initUpload(main.base, owner.token);
  assert.equal(initPut.status, 201);
  const badBody = Buffer.from(PNG); badBody[badBody.length - 1] ^= 0xff;
  const put = await putPresigned(initPut, badBody);
  assert.equal(put.status, 400); assert.ok(put.text.includes('XAmzContentChecksumMismatch'));
  assert.ok(!objects.has(BUCKET + '/' + initPut.data.object_key), 'rejected body is not stored');

  // 5b) size mismatch found at finalize (object stored with an extra byte)
  const iSize = await initUpload(main.base, owner.token);
  objects.set(BUCKET + '/' + iSize.data.object_key, { body: Buffer.concat([PNG, Buffer.from('x')]), ct: 'image/png' });
  const fSize = await R(main.base, 'POST', `/api/b2/media/${iSize.data.id}/finalize`, { token: owner.token });
  assert.equal(fSize.status, 422); assert.equal(fSize.data.error, 'size_mismatch'); assert.equal(fSize.data.state, 'failed');
  assert.ok(!objects.has(BUCKET + '/' + iSize.data.object_key), 'mismatched object deleted from the bucket');
  assert.equal((await R(main.base, 'POST', `/api/b2/media/${iSize.data.id}/finalize`, { token: owner.token })).status, 409);

  // 5c) type mismatch found at finalize
  const iType = await initUpload(main.base, owner.token);
  objects.set(BUCKET + '/' + iType.data.object_key, { body: Buffer.from(PNG), ct: 'image/jpeg' });
  const fType = await R(main.base, 'POST', `/api/b2/media/${iType.data.id}/finalize`, { token: owner.token });
  assert.equal(fType.status, 422); assert.equal(fType.data.error, 'type_mismatch'); assert.equal(fType.data.state, 'failed');
  assert.ok(!objects.has(BUCKET + '/' + iType.data.object_key));

  // 5d) SHA-256 mismatch with matching size + type (same-length different bytes)
  const iSha = await initUpload(main.base, owner.token);
  objects.set(BUCKET + '/' + iSha.data.object_key, { body: Buffer.from(badBody), ct: 'image/png' });
  const fSha = await R(main.base, 'POST', `/api/b2/media/${iSha.data.id}/finalize`, { token: owner.token });
  assert.equal(fSha.status, 422); assert.equal(fSha.data.error, 'sha256_mismatch'); assert.equal(fSha.data.state, 'failed');
  assert.ok(!objects.has(BUCKET + '/' + iSha.data.object_key));

  // 5e) finalize with no object uploaded at all
  const iMissing = await initUpload(main.base, owner.token);
  const fMissing = await R(main.base, 'POST', `/api/b2/media/${iMissing.data.id}/finalize`, { token: owner.token });
  assert.equal(fMissing.status, 409); assert.equal(fMissing.data.error, 'upload_missing'); assert.equal(fMissing.data.state, 'failed');

  // every mismatched object is recorded as failed (never ready) and its reservation is released
  const rows = (await main.ctx.pool.query('SELECT state, error_code FROM b2_media WHERE id = ANY($1::bigint[]) ORDER BY id',
    [[iSize.data.id, iType.data.id, iSha.data.id, iMissing.data.id]])).rows;
  assert.deepEqual(rows.map(r => r.error_code), ['size_mismatch', 'type_mismatch', 'sha256_mismatch', 'upload_missing']);
  assert.ok(rows.every(r => r.state === 'failed'));
});

test('6) delete: real DeleteObject + HEAD confirmation -> deleted; idempotent; no presigned read afterwards', async () => {
  const { init } = await uploadReady(main.base, owner.token);
  const key = init.data.object_key;
  assert.ok(objects.has(BUCKET + '/' + key));
  const del = await R(main.base, 'DELETE', `/api/b2/media/${init.data.id}`, { token: owner.token });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal(del.data.deleted, true); assert.equal(del.data.state, 'deleted');
  assert.ok(!objects.has(BUCKET + '/' + key), 'object really removed from the bucket');
  const row = (await main.ctx.pool.query('SELECT state, deleted_at FROM b2_media WHERE id=$1', [init.data.id])).rows[0];
  assert.equal(row.state, 'deleted'); assert.ok(row.deleted_at);
  // idempotent
  const del2 = await R(main.base, 'DELETE', `/api/b2/media/${init.data.id}`, { token: owner.token });
  assert.equal(del2.status, 200); assert.equal(del2.data.state, 'deleted');
  // read after delete: 410, no signature
  const get = await R(main.base, 'GET', `/api/b2/media/${init.data.id}?redirect=0`, { token: owner.token });
  assert.equal(get.status, 410); assert.equal(get.data.error, 'deleted');
  // another user still gets 404 (not even the deleted state is disclosed)
  assert.equal((await R(main.base, 'DELETE', `/api/b2/media/${init.data.id}`, { token: other.token })).status, 404);
  // deleting a pending upload cleans a possibly-uploaded object too
  const p = await initUpload(main.base, owner.token);
  const pKey = p.data.object_key;
  assert.equal((await putPresigned(p, PNG)).status, 200);
  const delP = await R(main.base, 'DELETE', `/api/b2/media/${p.data.id}`, { token: owner.token });
  assert.equal(delP.status, 200);
  assert.ok(!objects.has(BUCKET + '/' + pKey), 'pending upload object removed by delete');
});

test('7) quota: alerts at 5GB/7GB thresholds, hard stop at 8GB, reservations include pending uploads', async () => {
  const c = await makeCtx({
    B2_STORAGE_ENABLED: 'true', B2_MAX_UPLOAD_MB: '1',
    B2_QUOTA_ALERT_1_GB: String(1000 / GB), B2_QUOTA_ALERT_2_GB: String(2000 / GB), B2_QUOTA_HARD_LIMIT_GB: String(3000 / GB),
  });
  try {
    await c.ctx.pool.query('TRUNCATE b2_media, b2_quota_events RESTART IDENTITY CASCADE');
    const kb = (n = 1) => ({ content_type: 'image/png', size: KB * n, sha256: sha256hex(KB_BUF), filename: 'k.png' });
    // 600B -> below first alert (1000B)
    const a = await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: kb(1) });
    assert.equal(a.status, 201);
    let ev = (await c.ctx.pool.query('SELECT threshold_label FROM b2_quota_events ORDER BY id')).rows.map(r => r.threshold_label);
    assert.deepEqual(ev, []);
    // +600B = 1200B -> first alert fires exactly once
    const b = await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: kb(1) });
    assert.equal(b.status, 201);
    ev = (await c.ctx.pool.query('SELECT threshold_label FROM b2_quota_events ORDER BY id')).rows.map(r => r.threshold_label);
    assert.equal(ev.length, 1);
    // +600B = 1800B -> still only the first alert
    assert.equal((await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: kb(1) })).status, 201);
    ev = (await c.ctx.pool.query('SELECT threshold_label FROM b2_quota_events ORDER BY id')).rows.map(r => r.threshold_label);
    assert.equal(ev.length, 1, 'no duplicate alert for the same threshold');
    // +600B = 2400B -> second alert fires
    assert.equal((await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: kb(1) })).status, 201);
    ev = (await c.ctx.pool.query('SELECT threshold_label FROM b2_quota_events ORDER BY id')).rows.map(r => r.threshold_label);
    assert.equal(ev.length, 2);
    // +600B = 3000B (exactly the hard limit) -> allowed
    assert.equal((await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: kb(1) })).status, 201);
    // +1 byte more -> refused (507) before any object can be uploaded
    const over = await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: { ...kb(1), size: KB + 1 } });
    assert.equal(over.status, 507); assert.equal(over.data.error, 'storage_quota_exceeded');
    assert.equal(over.data.limit_bytes, 3000);
    // a normal init is refused as well while pending reservations fill the bucket
    assert.equal((await R(c.base, 'POST', '/api/b2/media', { token: owner.token, json: kb(1) })).status, 507);
    // status reports thresholds + usage
    const st = await R(c.base, 'GET', '/api/b2/status', { token: owner.token });
    assert.equal(st.status, 200);
    assert.equal(st.data.limits.hard_limit_bytes, 3000);
    assert.equal(st.data.usage.used_bytes, 3000);
    assert.equal(st.data.quota_events.length, 2);
  } finally { await closeCtx(c); }
});

test('8) CORS policy: Staging origin only, no wildcard, limited methods', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'b2', 'cors-staging.json'), 'utf8'));
  assert.deepEqual(validateCorsConfig(cfg), []);
  assert.deepEqual(cfg.CORSRules[0].AllowedOrigins, ['https://socia-staging-api.onrender.com']);
  assert.deepEqual(cfg.CORSRules[0].AllowedMethods, ['PUT', 'GET', 'HEAD']);
  assert.ok(!JSON.stringify(cfg).includes('*'));
  assert.ok(validateCorsConfig({ CORSRules: [{ AllowedOrigins: ['*'], AllowedMethods: ['GET'] }] }).length > 0, 'wildcard refused');
  assert.ok(validateCorsConfig({ CORSRules: [{ AllowedOrigins: ['https://socia.example.com'], AllowedMethods: ['GET'] }] }).length > 0, 'non-staging origin refused');
  assert.ok(validateCorsConfig({ CORSRules: [{ AllowedOrigins: ['https://socia-staging-api.onrender.com'], AllowedMethods: ['DELETE'] }] }).length > 0, 'DELETE not allowed');
});

test('9) flag closure semantics: createB2 is dark unless explicitly enabled, status limits default to 5/7/8GB', async () => {
  for (const v of [undefined, '', '0', 'false', 'off', 'no']) {
    const b = createB2({ pool: null, env: { B2_STORAGE_ENABLED: v }, auth() {}, writeLimiter() {} });
    assert.equal(b.enabled, false, `B2_STORAGE_ENABLED=${v} must stay dark`);
    assert.equal(b.router, null);
  }
  const on = createB2({ pool: {}, env: { B2_STORAGE_ENABLED: 'true', B2_BUCKET: BUCKET, B2_KEY_ID: 'k', B2_APP_KEY: 's' }, auth() {}, writeLimiter() {} });
  assert.equal(on.enabled, true); assert.equal(on.configured, true);
  assert.equal(on.config.alert1Bytes, 5 * GB);
  assert.equal(on.config.alert2Bytes, 7 * GB);
  assert.equal(on.config.hardLimitBytes, 8 * GB);
  assert.equal(on.config.putTtl, 300);
  assert.equal(on.config.getTtl, 120);
  assert.deepEqual(on.config.allowedOrigins, ['https://socia-staging-api.onrender.com']);
  assert.deepEqual(on.states, ['pending', 'ready', 'failed', 'deleted']);
  // real endpoint/bucket defaults documented for Staging
  const stg = createB2({ pool: {}, env: { B2_STORAGE_ENABLED: 'true' }, auth() {}, writeLimiter() {} });
  assert.equal(stg.config.region, 'us-east-005');
  assert.equal(stg.config.endpoint, 'https://s3.us-east-005.backblazeb2.com');
});

test('10) pasted credentials with quotes / zero-width chars are normalized; diag stays value-free', async () => {
  const c = await makeCtx({
    B2_STORAGE_ENABLED: 'true',
    B2_KEY_ID: '  "' + KEY_ID + '"\u200b\n',
    B2_APP_KEY: '\uFEFF' + APP_KEY + '"\n',
  });
  try {
    await resetDb(c.ctx.pool);
    const u = await reg(c.base, 'norm_user');
    const dg = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg.status, 200, JSON.stringify(dg.data));
    assert.equal(dg.data.credentials.normalized, true);
    assert.equal(dg.data.credentials.key_id.length, KEY_ID.length);
    assert.equal(dg.data.credentials.key_id.charset_ok, true);
    assert.equal(dg.data.credentials.app_key.length, APP_KEY.length);
    assert.equal(dg.data.credentials.app_key.charset_ok, true);
    assert.equal(dg.data.probe.ok, true, JSON.stringify(dg.data.probe));
    const dgText = JSON.stringify(dg.data);
    assert.ok(!dgText.includes(KEY_ID) && !dgText.includes(APP_KEY), 'normalized values must never be returned');
    // normalized credentials sign correctly end-to-end against the stub
    const up = await uploadReady(c.base, u.token);
    assert.equal(up.fin.data.state, 'ready');
  } finally { await closeCtx(c); }
});

test('11) diag surfaces the real B2 error code via GET probe for a well-formed unknown key ID', async () => {
  const c = await makeCtx({ B2_STORAGE_ENABLED: 'true', B2_KEY_ID: 'badkeyid123', B2_APP_KEY: APP_KEY + '-' });
  try {
    await resetDb(c.ctx.pool);
    const u = await reg(c.base, 'probe_user');
    const dg = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg.status, 200, JSON.stringify(dg.data));
    assert.equal(dg.data.credentials.key_id.charset_ok, true);
    assert.equal(dg.data.credentials.app_key.charset_ok, false);
    assert.equal(dg.data.credentials.app_key.other_chars, 1);
    assert.deepEqual(dg.data.credentials.app_key.other_details, [{ index: APP_KEY.length, type: 'ascii_symbol' }]);
    assert.equal(dg.data.credentials.repaired, false);
    assert.equal(dg.data.probe.ok, false);
    assert.equal(dg.data.probe.http_status, 403);
    assert.equal(dg.data.probe.code, 'InvalidAccessKeyId');
    assert.equal(dg.data.probe.hint, 'key_id_not_known_to_b2');
    assert.equal(dg.data.native_probe.ok, false);
    assert.equal(dg.data.native_probe.http_status, 401);
    assert.equal(dg.data.native_probe.code, 'unauthorized');
    assert.equal(dg.data.native_probe.hint, 'native_auth_rejected_key_pair');
    assert.equal(dg.data.native_probe.repair.attempted, true);
    assert.equal(dg.data.native_probe.repair.applied, false);
    const t = JSON.stringify(dg.data);
    assert.ok(!t.includes('badkeyid123') && !t.includes(APP_KEY + '-'), 'no credential values in diag');
  } finally { await closeCtx(c); }
});

test('12) invisible Unicode (bidi / soft hyphen / control) is stripped safely; diag reports types only', async () => {
  const c = await makeCtx({
    B2_STORAGE_ENABLED: 'true',
    B2_KEY_ID: KEY_ID.slice(0, 4) + '\u200e' + KEY_ID.slice(4),
    B2_APP_KEY: '\u200f' + APP_KEY.slice(0, 6) + '\u00ad' + APP_KEY.slice(6) + '\u0007',
  });
  try {
    await resetDb(c.ctx.pool);
    const u = await reg(c.base, 'unid_user');
    const dg = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg.status, 200, JSON.stringify(dg.data));
    assert.equal(dg.data.credentials.normalized, true);
    assert.equal(dg.data.credentials.repaired, false);
    assert.equal(dg.data.credentials.key_id.charset_ok, true);
    assert.equal(dg.data.credentials.app_key.charset_ok, true);
    assert.equal(dg.data.credentials.key_id.other_chars, 0);
    assert.equal(dg.data.credentials.app_key.other_chars, 0);
    assert.deepEqual(dg.data.credentials.key_id.other_details, []);
    assert.equal(dg.data.credentials.cleaned.key_id.removed.bidi_control, 1);
    assert.equal(dg.data.credentials.cleaned.key_id.removed_total, 1);
    assert.equal(dg.data.credentials.cleaned.app_key.removed.bidi_control, 1);
    assert.equal(dg.data.credentials.cleaned.app_key.removed.soft_hyphen, 1);
    assert.equal(dg.data.credentials.cleaned.app_key.removed.control_or_format, 1);
    assert.equal(dg.data.credentials.cleaned.app_key.removed_total, 3);
    assert.equal(dg.data.probe.ok, true, JSON.stringify(dg.data.probe));
    assert.equal(dg.data.native_probe.ok, true, JSON.stringify(dg.data.native_probe));
    assert.equal(dg.data.native_probe.repair.attempted, false);
    const dgText = JSON.stringify(dg.data);
    assert.ok(!dgText.includes(KEY_ID) && !dgText.includes(APP_KEY), 'normalized values must never be returned');
    assert.ok(!dgText.includes('\u200e') && !dgText.includes('\u200f') && !dgText.includes('\u00ad'), 'stray characters must not be echoed');
    const up = await uploadReady(c.base, u.token);
    assert.equal(up.fin.data.state, 'ready');
  } finally { await closeCtx(c); }
});

test('13) visible stray symbol is auto-repaired only when B2 actually authorizes the alphanumeric candidate', async () => {
  const brokenKey = APP_KEY.slice(0, 8) + '-' + APP_KEY.slice(8);
  const c = await makeCtx({ B2_STORAGE_ENABLED: 'true', B2_KEY_ID: KEY_ID, B2_APP_KEY: brokenKey });
  try {
    await resetDb(c.ctx.pool);
    const u = await reg(c.base, 'repair_user');
    // No diag call first: the normal upload route must repair lazily before signing.
    const up = await uploadReady(c.base, u.token);
    assert.equal(up.fin.data.state, 'ready');
    const dg = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg.status, 200, JSON.stringify(dg.data));
    assert.equal(dg.data.credentials.repaired, true);
    assert.equal(dg.data.credentials.normalized, true);
    assert.equal(dg.data.credentials.app_key.charset_ok, true);
    assert.equal(dg.data.credentials.app_key.length, APP_KEY.length);
    assert.equal(dg.data.credentials.app_key.other_chars, 0);
    assert.equal(dg.data.probe.ok, true, JSON.stringify(dg.data.probe));
    assert.equal(dg.data.native_probe.ok, true, JSON.stringify(dg.data.native_probe));
    assert.equal(dg.data.native_probe.repair.attempted, true);
    assert.equal(dg.data.native_probe.repair.applied, true);
    assert.equal(dg.data.native_probe.repair.removed_app_key_chars, 1);
    assert.equal(dg.data.native_probe.repair.removed_key_id_chars, 0);
    const dgText = JSON.stringify(dg.data);
    assert.ok(!dgText.includes(KEY_ID) && !dgText.includes(APP_KEY) && !dgText.includes(brokenKey), 'no credential values in diag');
  } finally { await closeCtx(c); }
});

test('14) diag reveals only position/type for a visible non-alphanumeric character, never the character', async () => {
  const brokenKey = APP_KEY.slice(0, 5) + '!' + APP_KEY.slice(5);
  const c = await makeCtx({ B2_STORAGE_ENABLED: 'true', B2_KEY_ID: 'badkeyid123', B2_APP_KEY: brokenKey });
  try {
    await resetDb(c.ctx.pool);
    const u = await reg(c.base, 'shape_user');
    const dg = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg.status, 200, JSON.stringify(dg.data));
    // Repair is attempted but rejected (unknown key ID), so the original value stays and is described safely.
    assert.equal(dg.data.credentials.repaired, false);
    assert.equal(dg.data.native_probe.repair.attempted, true);
    assert.equal(dg.data.native_probe.repair.applied, false);
    assert.equal(dg.data.credentials.app_key.charset_ok, false);
    assert.equal(dg.data.credentials.app_key.other_chars, 1);
    assert.deepEqual(dg.data.credentials.app_key.other_details, [{ index: 5, type: 'ascii_symbol' }]);
    const dgText = JSON.stringify(dg.data);
    assert.ok(!dgText.includes('!'), 'stray character value must not be echoed');
    assert.ok(!dgText.includes(APP_KEY), 'credential value must not be echoed');
  } finally { await closeCtx(c); }
});

test('15) owner-only credential activation: live B2 check, encrypted DB storage, used for signing, delete reverts to env', async () => {
  const c = await makeCtx({
    B2_STORAGE_ENABLED: 'true', B2_KEY_ID: 'badkeyid123', B2_APP_KEY: 'wrongsecret123',
    ADMIN_OWNER_USERNAME: 'owneradmin', ADMIN_OWNER_PASSWORD: 'OwnerAdminPass-2026!',
  });
  try {
    await resetDb(c.ctx.pool);
    await c.ctx.pool.query('DROP TABLE IF EXISTS b2_credentials');
    const u = await reg(c.base, 'cred_user');
    const login = await R(c.base, 'POST', '/api/admin/auth/login', { json: { username: 'owneradmin', password: 'OwnerAdminPass-2026!' } });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    const adminToken = login.data.token;
    assert.ok(adminToken);

    // Before activation: env pair is invalid for the stub.
    const dg0 = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg0.data.credentials.source, 'env');
    assert.equal(dg0.data.probe.code, 'InvalidAccessKeyId');
    assert.equal(dg0.data.native_probe.ok, false);

    // Normal user token cannot activate.
    const noAuth = await R(c.base, 'POST', '/api/b2/credentials', { token: u.token, json: { key_id: KEY_ID, app_key: APP_KEY } });
    assert.equal(noAuth.status, 401);

    // Invalid pair is rejected live and nothing is stored.
    const bad = await R(c.base, 'POST', '/api/b2/credentials', { token: adminToken, json: { key_id: 'badkeyid123', app_key: 'wrongsecret123' } });
    assert.equal(bad.status, 400, JSON.stringify(bad.data));
    assert.equal(bad.data.error, 'b2_rejected');
    assert.equal(bad.data.code, 'unauthorized');
    assert.ok(!JSON.stringify(bad.data).includes('wrongsecret123'), 'rejected response must not echo the secret');
    const noTable = await c.ctx.pool.query("SELECT to_regclass('public.b2_credentials') AS t");
    assert.equal(noTable.rows[0].t, null, 'rejected pair must not create/store credentials');

    // Owner activation: a pasted pair with uppercase key ID + stray '-' is repaired only after a live 200.
    const brokenApp = APP_KEY.slice(0, 8) + '-' + APP_KEY.slice(8);
    const act = await R(c.base, 'POST', '/api/b2/credentials', {
      token: adminToken, json: { key_id: KEY_ID.toUpperCase(), app_key: brokenApp },
    });
    assert.equal(act.status, 200, JSON.stringify(act.data));
    assert.equal(act.data.ok, true);
    assert.equal(act.data.source, 'db');
    assert.equal(act.data.stored, true);
    assert.equal(act.data.applied_candidate, 'lowercase_key_id+strip_app_key');
    assert.equal(act.data.credentials.key_id.charset_ok, true);
    assert.equal(act.data.credentials.app_key.charset_ok, true);
    assert.equal(act.data.native.ok, true);
    const actText = JSON.stringify(act.data);
    assert.ok(!actText.includes(KEY_ID) && !actText.includes(APP_KEY) && !actText.includes(adminToken), 'activation response must not echo secrets');

    // Stored payload is encrypted (no plaintext key ID or secret in the DB row).
    const row = await c.ctx.pool.query('SELECT payload FROM b2_credentials WHERE id=1');
    assert.equal(row.rowCount, 1);
    assert.ok(row.rows[0].payload.startsWith('v1.'));
    assert.ok(!row.rows[0].payload.includes(KEY_ID) && !row.rows[0].payload.includes(APP_KEY), 'DB payload must be encrypted');

    // Diag now reports source db and the S3 upload path signs with the activated pair.
    const dg1 = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg1.data.credentials.source, 'db');
    assert.equal(dg1.data.probe.ok, true, JSON.stringify(dg1.data.probe));
    assert.equal(dg1.data.native_probe.ok, true, JSON.stringify(dg1.data.native_probe));
    const up = await uploadReady(c.base, u.token);
    assert.equal(up.fin.data.state, 'ready');

    // Delete reverts to env credentials immediately.
    const delUser = await R(c.base, 'DELETE', '/api/b2/credentials', { token: u.token });
    assert.equal(delUser.status, 401);
    const del = await R(c.base, 'DELETE', '/api/b2/credentials', { token: adminToken });
    assert.equal(del.status, 200, JSON.stringify(del.data));
    assert.equal(del.data.source, 'env');
    const dg2 = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg2.data.credentials.source, 'env');
    assert.equal(dg2.data.probe.ok, false);
    assert.equal(dg2.data.native_probe.ok, false);
  } finally {
    try { await c.ctx.pool.query('DROP TABLE IF EXISTS b2_credentials'); } catch (e) { /* ignore */ }
    await closeCtx(c);
  }
});

test('16) uppercase key ID is repaired to lowercase only when B2 authorizes it', async () => {
  const c = await makeCtx({ B2_STORAGE_ENABLED: 'true', B2_KEY_ID: KEY_ID.toUpperCase(), B2_APP_KEY: APP_KEY });
  try {
    await resetDb(c.ctx.pool);
    const u = await reg(c.base, 'case_user');
    const up = await uploadReady(c.base, u.token);
    assert.equal(up.fin.data.state, 'ready');
    const dg = await R(c.base, 'GET', '/api/b2/diag', { token: u.token });
    assert.equal(dg.data.credentials.repaired, true);
    assert.equal(dg.data.credentials.key_id.lowercase_only, true);
    assert.equal(dg.data.probe.ok, true, JSON.stringify(dg.data.probe));
    assert.equal(dg.data.native_probe.ok, true, JSON.stringify(dg.data.native_probe));
    assert.equal(dg.data.native_probe.repair.applied_kind, 'lowercase_key_id');
    assert.equal(dg.data.native_probe.repair.removed_key_id_chars, 0);
  } finally { await closeCtx(c); }
});

test('17) owner-only GET /api/b2/credentials: session gate, safe status before/after activation, no secrets', async () => {
  const c = await makeCtx({
    B2_STORAGE_ENABLED: 'true', B2_KEY_ID: 'badkeyid123', B2_APP_KEY: 'wrongsecret123',
    ADMIN_OWNER_USERNAME: 'owneradmin', ADMIN_OWNER_PASSWORD: 'OwnerAdminPass-2026!',
  });
  try {
    await resetDb(c.ctx.pool);
    await c.ctx.pool.query('DROP TABLE IF EXISTS b2_credentials');
    await c.ctx.pool.query("DELETE FROM admin_users WHERE username='staffadmin'");
    const u = await reg(c.base, 'cred_status_user');
    const login = await R(c.base, 'POST', '/api/admin/auth/login', { json: { username: 'owneradmin', password: 'OwnerAdminPass-2026!' } });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    const ownerToken = login.data.token;

    // A non-owner admin (has settings.view but is not the owner) is rejected with 403 owner_only.
    const mk = await R(c.base, 'POST', '/api/admin/admins', {
      token: ownerToken, json: { username: 'staffadmin', password: 'StaffAdminPass-2026!', role: 'admin' },
    });
    assert.equal(mk.status, 201, JSON.stringify(mk.data));
    const staffLogin = await R(c.base, 'POST', '/api/admin/auth/login', { json: { username: 'staffadmin', password: 'StaffAdminPass-2026!' } });
    assert.equal(staffLogin.status, 200, JSON.stringify(staffLogin.data));
    const staffToken = staffLogin.data.token;

    const anon = await R(c.base, 'GET', '/api/b2/credentials');
    assert.equal(anon.status, 401);
    const userTok = await R(c.base, 'GET', '/api/b2/credentials', { token: u.token });
    assert.equal(userTok.status, 401, 'regular user token must not reach the owner endpoint');
    const staffGet = await R(c.base, 'GET', '/api/b2/credentials', { token: staffToken });
    assert.equal(staffGet.status, 403);
    assert.equal(staffGet.data.error, 'owner_only');
    const staffPost = await R(c.base, 'POST', '/api/b2/credentials', { token: staffToken, json: { key_id: KEY_ID, app_key: APP_KEY } });
    assert.equal(staffPost.status, 403);
    const staffDel = await R(c.base, 'DELETE', '/api/b2/credentials', { token: staffToken });
    assert.equal(staffDel.status, 403);

    // Owner before activation: env source, invalid env pair fails both live probes, nothing leaked.
    const g0 = await R(c.base, 'GET', '/api/b2/credentials', { token: ownerToken, headers: { 'Cache-Control': 'no-store' } });
    assert.equal(g0.status, 200, JSON.stringify(g0.data));
    assert.equal(g0.data.ok, true);
    assert.equal(g0.data.configured, true);
    assert.equal(g0.data.credentials.source, 'env');
    assert.equal(g0.data.probe.ok, false);
    assert.equal(g0.data.native_probe.ok, false);
    assert.equal(g0.data.bucket, BUCKET);
    assert.ok(g0.data.service && typeof g0.data.service === 'object');
    const t0 = JSON.stringify(g0.data);
    assert.ok(!t0.includes('badkeyid123') && !t0.includes('wrongsecret123') && !t0.includes(ownerToken) && !t0.includes(staffToken), 'status response must not echo credentials or tokens');
    assert.equal(g0.headers.get('cache-control'), 'no-store');

    // Owner activates a valid pair (with stray '-' in app key, repaired live); GET then reports db + OK.
    const brokenApp = APP_KEY.slice(0, 8) + '-' + APP_KEY.slice(8);
    const act = await R(c.base, 'POST', '/api/b2/credentials', { token: ownerToken, json: { key_id: KEY_ID, app_key: brokenApp } });
    assert.equal(act.status, 200, JSON.stringify(act.data));
    const g1 = await R(c.base, 'GET', '/api/b2/credentials', { token: ownerToken });
    assert.equal(g1.status, 200, JSON.stringify(g1.data));
    assert.equal(g1.data.credentials.source, 'db');
    assert.equal(g1.data.credentials.key_id.charset_ok, true);
    assert.equal(g1.data.credentials.app_key.charset_ok, true);
    assert.equal(g1.data.probe.ok, true, JSON.stringify(g1.data.probe));
    assert.equal(g1.data.native_probe.ok, true, JSON.stringify(g1.data.native_probe));
    const t1 = JSON.stringify(g1.data);
    assert.ok(!t1.includes(KEY_ID) && !t1.includes(APP_KEY) && !t1.includes(ownerToken), 'activated status must not echo secrets');

    // Owner clears the stored key: GET falls back to env.
    const del = await R(c.base, 'DELETE', '/api/b2/credentials', { token: ownerToken });
    assert.equal(del.status, 200, JSON.stringify(del.data));
    const g2 = await R(c.base, 'GET', '/api/b2/credentials', { token: ownerToken });
    assert.equal(g2.status, 200);
    assert.equal(g2.data.credentials.source, 'env');
    assert.equal(g2.data.probe.ok, false);
  } finally {
    try { await c.ctx.pool.query('DROP TABLE IF EXISTS b2_credentials'); } catch (e) { /* ignore */ }
    await closeCtx(c);
  }
});

test('18) admin panel ships an owner-only B2 form wired to /api/b2/credentials (static, no secrets)', async () => {
  const dir = path.join(__dirname, '..', 'public', 'admin');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(dir, 'admin.js'), 'utf8');
  const i18n = fs.readFileSync(path.join(dir, 'admin-i18n.js'), 'utf8');

  assert.ok(html.includes('id="sec-b2"'), 'B2 section present');
  assert.ok(html.includes('id="b2Form"'), 'B2 form present');
  assert.ok(/<input[^>]*id="b2KeyId"[^>]*type="text"[^>]*dir="ltr"/.test(html), 'Key ID text input');
  assert.ok(/<input[^>]*id="b2AppKey"[^>]*type="password"[^>]*dir="ltr"/.test(html), 'Application Key password input');
  assert.ok(html.includes('autocomplete="new-password"'), 'secret input is not autofilled');
  assert.ok(html.includes('id="b2Activate"') && html.includes('id="b2Refresh"') && html.includes('id="b2Clear"') && html.includes('id="b2Result"'));

  assert.ok(js.includes("id: 'b2', perm: 'settings.view', key: 'navB2', ownerOnly: true"), 'B2 nav item is owner-only');
  assert.ok(js.includes('function navAllowed(n)') && js.includes("ME.role === 'owner'"), 'nav gating checks owner role');
  assert.ok(js.includes("fetch('/api/b2' + path"), 'B2 calls use /api/b2 (not /api/admin)');
  assert.ok(js.includes("b2Api('/credentials', 'POST'"), 'form submits POST /api/b2/credentials');
  assert.ok(js.includes("b2Api('/credentials', 'DELETE'"), 'clear button calls DELETE /api/b2/credentials');
  assert.ok(js.includes("$('#b2KeyId').value = ''") && js.includes("$('#b2AppKey').value = ''"), 'fields are cleared after submit');
  assert.ok(!/localStorage[^;]*b2/i.test(js), 'B2 values are never persisted in localStorage');

  for (const k of ['navB2', 'b2Title', 'b2Guard', 'b2KeyId', 'b2AppKey', 'b2Activate', 'b2Refresh', 'b2Clear', 'b2Rejected', 'b2Activated']) {
    const n = (i18n.match(new RegExp('\\b' + k + ':', 'g')) || []).length;
    assert.ok(n >= 2, k + ' must be translated in both Arabic and English');
  }
});
