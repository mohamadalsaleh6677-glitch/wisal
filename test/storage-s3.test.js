'use strict';
// A8: S3/R2 storage driver verification. No cloud credentials are used: a local HTTP stub speaks the
// S3 REST subset (PUT/HEAD/GET+Range) so the real @aws-sdk/client-s3 code path is exercised offline.
// Default stays "db"; this does not prove a live R2 bucket (TLS, CORS, real credentials) — see report.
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
const PW = 'Str0ng-Passw0rd-2026';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const { createApp } = require('../src/server');
const { createStorage, S3Storage } = require('../src/storage');

let s3srv, s3Endpoint, bucketStore, requests;
function startStubS3() {
  bucketStore = new Map();
  requests = [];
  s3srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const pathname = new URL(req.url, 'http://stub').pathname;
      requests.push({ method: req.method, pathname, range: req.headers.range || null, ct: req.headers['content-type'] || null });
      const m = /^\/([^/]+)\/(.+)$/.exec(pathname);
      if (!m) { res.writeHead(400); return res.end(); }
      const key = m[1] + '/' + m[2];
      if (req.method === 'PUT') {
        bucketStore.set(key, { body, ct: req.headers['content-type'] || 'application/octet-stream' });
        res.writeHead(200, { ETag: '"stub-etag"' });
        return res.end();
      }
      const it = bucketStore.get(key);
      if (req.method === 'HEAD') {
        if (!it) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': it.ct, 'Content-Length': String(it.body.length) });
        return res.end();
      }
      if (req.method === 'GET') {
        if (!it) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
        const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        if (r) {
          const part = it.body.subarray(Number(r[1]), Number(r[2]) + 1);
          res.writeHead(206, { 'Content-Type': it.ct, 'Content-Length': String(part.length), 'Content-Range': `bytes ${r[1]}-${r[2]}/${it.body.length}` });
          return res.end(part);
        }
        res.writeHead(200, { 'Content-Type': it.ct, 'Content-Length': String(it.body.length) });
        return res.end(it.body);
      }
      res.writeHead(405); res.end();
    });
  });
  return new Promise(resolve => s3srv.listen(0, '127.0.0.1', () => { s3Endpoint = `http://127.0.0.1:${s3srv.address().port}`; resolve(); }));
}
const S3_ENV = () => ({
  STORAGE_DRIVER: 's3', S3_BUCKET: 'socia-test-bucket', S3_REGION: 'us-east-1', S3_ENDPOINT: s3Endpoint,
  S3_FORCE_PATH_STYLE: 'true', S3_ACCESS_KEY_ID: 'test-key', S3_SECRET_ACCESS_KEY: 'test-secret',
});

let ctx, srv, base;
async function R(method, p, { token, json, form, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}
async function makeApp(extraEnv = {}) {
  const c = await createApp({
    DATABASE_URL: DB_URL, JWT_SECRET: SECRET, TRUST_PROXY: '0', NODE_ENV: 'test',
    UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-a8-')),
    RATE_LIMIT_LOGIN: '1000', RATE_LIMIT_REGISTER: '1000', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
    ...S3_ENV(), ...extraEnv,
  });
  const s = http.createServer(c.app);
  await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  return { ctx: c, srv: s, base: `http://127.0.0.1:${s.address().port}` };
}

before(async () => {
  await startStubS3();
  ({ ctx, srv, base } = await makeApp());
  await ctx.pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views,
    messages, media_files, media_access, user_blocks, reports, user_sessions RESTART IDENTITY CASCADE`);
});
after(async () => { if (srv) srv.close(); if (ctx) await ctx.pool.end(); if (s3srv) s3srv.close(); });

test('storage driver selection: db stays the default, s3 needs a bucket and is opt-in', () => {
  assert.equal(createStorage({ pool: {}, env: { DATABASE_URL: 'postgres://x' } }).driver, 'db');
  assert.equal(createStorage({ pool: {}, uploadDir: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-a8-local-')), env: {} }).driver, 'local');
  assert.equal(createStorage({ pool: {}, env: { S3_BUCKET: 'b', ...S3_ENV() } }).driver, 's3');
  assert.throws(() => createStorage({ pool: {}, env: { STORAGE_DRIVER: 's3' } }), /requires S3_BUCKET/);
  assert.throws(() => createStorage({ pool: {}, env: { STORAGE_DRIVER: 'nope' } }), /Unknown STORAGE_DRIVER/);
  assert.equal(createStorage({ pool: {}, env: S3_ENV() }).driver, 's3');
});

test('S3Storage save/stat/readRange work against an S3-compatible endpoint (path-style + Range + 404)', async () => {
  const st = new S3Storage({
    bucket: 'socia-test-bucket', region: 'us-east-1', endpoint: s3Endpoint, forcePathStyle: true,
    accessKeyId: 'test-key', secretAccessKey: 'test-secret',
  });
  const data = Buffer.from('hello-s3-storage-0123456789');
  await st.save('unit_name_1234.bin', data, 'application/octet-stream', 1);
  assert.ok(bucketStore.has('socia-test-bucket/unit_name_1234.bin'), 'object stored under /bucket/key (path-style)');
  const meta = await st.stat('unit_name_1234.bin');
  assert.deepEqual(meta, { contentType: 'application/octet-stream', size: data.length });
  const part = await st.readRange('unit_name_1234.bin', 2, 7);
  assert.equal(part.toString(), 'llo-s3');
  const lastReq = requests.filter(r => r.method === 'GET').pop();
  assert.equal(lastReq.range, 'bytes=2-7', 'readRange sends a Range header');
  // Missing objects map to null (not a thrown 404) so the API can return 404.
  assert.equal(await st.stat('missing_name_1234.bin'), null);
  assert.equal(await st.readRange('missing_name_1234.bin', 0, 3), null);
});

test('uploads go to S3 when STORAGE_DRIVER=s3 and are served back (also with Range) after an app restart', async () => {
  const reg = await R('POST', '/api/auth/register', { json: { username: 'a8_user', password: PW, display_name: 'A8' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const token = reg.data.token;
  const fd = new FormData();
  fd.append('kind', 'photo'); fd.append('caption', 's3 pic');
  fd.append('media', new Blob([PNG], { type: 'image/png' }), 'pic.png');
  const created = await R('POST', '/api/posts', { token, form: fd });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const name = created.data.media_path.replace(/^\/media\//, '');
  assert.ok(bucketStore.has('socia-test-bucket/' + name), 'media object written to the S3 bucket');
  const dbRows = await ctx.pool.query('SELECT 1 FROM media_files WHERE name=$1', [name]);
  assert.equal(dbRows.rowCount, 0, 'media_files table is not used when the S3 driver is active');

  const full = await fetch(base + created.data.media_path);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), PNG);
  const ranged = await fetch(base + created.data.media_path, { headers: { Range: 'bytes=0-7' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-7/${PNG.length}`);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), PNG.subarray(0, 8));

  // New app instance (simulated restart/redeploy) with an empty local uploads folder still serves the file from S3.
  const second = await makeApp();
  try {
    const again = await fetch(second.base + created.data.media_path);
    assert.equal(again.status, 200);
    assert.deepEqual(Buffer.from(await again.arrayBuffer()), PNG);
  } finally { second.srv.close(); await second.ctx.pool.end(); }
});
