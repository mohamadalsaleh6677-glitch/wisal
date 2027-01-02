'use strict';
// Backblaze B2 direct media for the Staging rollout.
// Everything here is OFF unless B2_STORAGE_ENABLED=true (default closed = safe rollback: no routes are
// mounted, nothing is created or migrated, and the legacy media_files + /media/:file path is untouched).
//
// Flow (media bytes never pass through Render):
//   1. POST /api/b2/media            -> validates type/size/sha256 + bucket quota, inserts a `pending` row
//                                       and returns a short-lived presigned PUT URL (Content-Type and
//                                       x-amz-checksum-sha256 are signed headers; the client must send both).
//   2. client PUTs straight to B2    -> B2 rejects a body whose SHA-256 does not match the signed header.
//   3. POST /api/b2/media/:id/finalize -> HEAD the object, verify size + type + SHA-256, mark `ready`
//                                       (mismatch/expiry -> `failed`, object cleaned up best effort).
//   4. GET  /api/b2/media/:id        -> HEAD liveness check, then 302 to a short-lived presigned GET
//                                       (Range is sent by the client to B2 after the redirect).
//   5. DELETE /api/b2/media/:id      -> DeleteObject, confirm with HEAD, mark `deleted`.
// States: pending -> ready | failed ; ready|failed|pending -> deleted.
const express = require('express');
const crypto = require('crypto');
const { EXT_BY_MIME } = require('./storage');

const GB = 1024 ** 3;
const SHA256_RE = /^[0-9a-f]{64}$/;
const STATES = ['pending', 'ready', 'failed', 'deleted'];

function flag(v) { return /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim()); }
function posNum(v, def) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : def; }
function parseId(v) { return /^\d{1,15}$/.test(String(v || '')) ? Number(v) : null; }

function createB2({ pool, env = process.env, auth, writeLimiter, logEvent = () => {} }) {
  // Master switch: anything other than an explicit truthy value keeps the whole module dark.
  if (!flag(env.B2_STORAGE_ENABLED)) return { enabled: false, configured: false, router: null };

  const alert1Gb = posNum(env.B2_QUOTA_ALERT_1_GB, 5);
  const alert2Gb = Math.max(alert1Gb, posNum(env.B2_QUOTA_ALERT_2_GB, 7));
  const hardGb = Math.max(alert2Gb, posNum(env.B2_QUOTA_HARD_LIMIT_GB, 8));
  // B2 key IDs and application keys are alphanumeric only. Pasted values sometimes carry
  // whitespace, quotes or invisible characters (bidi controls, zero-width, soft hyphen, BOM,
  // C0/C1 controls, format chars) that make B2 reject the pair. Those are always safe to drop;
  // visible non-alphanumeric characters are NEVER dropped blindly (see the verified repair below).
  function cleanCred(v) {
    const raw = String(v == null ? '' : v);
    const removed = {};
    let total = 0;
    const drop = (k) => { removed[k] = (removed[k] || 0) + 1; total++; };
    let out = '';
    for (const ch of raw) {
      if (/\s/u.test(ch)) { drop('whitespace'); continue; }
      if (ch === '"' || ch === "'" || ch === '`') { drop('quote'); continue; }
      const cp = ch.codePointAt(0);
      if (cp === 0x00AD) { drop('soft_hyphen'); continue; }
      if (cp === 0x200B || cp === 0x200C || cp === 0x200D || cp === 0x2060 || cp === 0xFEFF) { drop('zero_width'); continue; }
      if ((cp >= 0x200E && cp <= 0x200F) || (cp >= 0x202A && cp <= 0x202E) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x061C) { drop('bidi_control'); continue; }
      if (/\p{Cc}|\p{Cf}/u.test(ch)) { drop('control_or_format'); continue; }
      out += ch;
    }
    return { value: out, removed, removedTotal: total };
  }
  const rawKeyId = String(env.B2_KEY_ID || '');
  const rawAppKey = String(env.B2_APP_KEY || '');
  const cleanKeyId = cleanCred(rawKeyId);
  const cleanAppKey = cleanCred(rawAppKey);
  const keyId = cleanKeyId.value;
  const appKey = cleanAppKey.value;
  const cfg = {
    bucket: String(env.B2_BUCKET || '').trim(),
    region: String(env.B2_REGION || 'us-east-005').trim(),
    endpoint: String(env.B2_ENDPOINT || 'https://s3.us-east-005.backblazeb2.com').trim(),
    keyId,
    appKey,
    credentialsNormalized: keyId !== rawKeyId || appKey !== rawAppKey,
    cleaned: { key_id: cleanKeyId, app_key: cleanAppKey },
    forcePathStyle: flag(env.B2_FORCE_PATH_STYLE),
    putTtl: Math.max(1, Math.floor(posNum(env.B2_PRESIGN_PUT_TTL_SECONDS, 300))),
    getTtl: Math.max(1, Math.floor(posNum(env.B2_PRESIGN_GET_TTL_SECONDS, 120))),
    sessionTtl: Math.max(1, Math.floor(posNum(env.B2_UPLOAD_SESSION_TTL_SECONDS, 900))),
    maxUploadBytes: Math.max(1, Math.floor(posNum(env.B2_MAX_UPLOAD_MB, 25) * 1024 * 1024)),
    alert1Bytes: Math.floor(alert1Gb * GB),
    alert2Bytes: Math.floor(alert2Gb * GB),
    hardLimitBytes: Math.floor(hardGb * GB),
    allowedOrigins: String(env.B2_ALLOWED_ORIGINS || 'https://socia-staging-api.onrender.com')
      .split(',').map(s => s.trim()).filter(Boolean),
    // Native B2 API base (only used by the read-only diagnostics probe; never for media traffic).
    apiUrl: String(env.B2_API_URL || 'https://api.backblazeb2.com').trim().replace(/\/+$/, ''),
  };
  const configured = !!(cfg.bucket && cfg.region && cfg.endpoint && cfg.keyId && cfg.appKey);

  let s3 = null;
  function sdk() {
    if (s3) return s3;
    const c = require('@aws-sdk/client-s3');
    const p = require('@aws-sdk/s3-request-presigner');
    const client = new c.S3Client({
      region: cfg.region,
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.keyId, secretAccessKey: cfg.appKey },
      // Only add checksums when an operation requires them; otherwise newer SDK versions add
      // CRC32 headers/query params that B2 does not accept on presigned PUTs.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    s3 = { client, getSignedUrl: p.getSignedUrl, ...c };
    return s3;
  }

  const httpStatus = e => (e && e.$metadata && e.$metadata.httpStatusCode) || 0;
  const isNotFound = e => httpStatus(e) === 404 || (e && (e.name === 'NotFound' || e.name === 'NoSuchKey'));
  const isOk = e => { const s = httpStatus(e); return s >= 200 && s < 300; };
  // Type label for a disallowed code point (never the character itself).
  const charType = ch => {
    const cp = ch.codePointAt(0);
    if (/\s/u.test(ch) || /\p{Z}/u.test(ch)) return 'whitespace';
    if (/\p{Cc}|\p{Cf}/u.test(ch)) return 'invisible_control_or_format';
    if (/\p{M}/u.test(ch)) return 'combining_mark';
    if (cp < 0x80) return 'ascii_symbol';
    if (/\p{L}/u.test(ch)) return 'non_ascii_letter';
    if (/\p{N}/u.test(ch)) return 'non_ascii_digit';
    return 'non_ascii_other';
  };
  // Safe, non-secret description of a credential value: shape + position/type of any stray
  // character only, never the character or the value itself.
  const credShape = v => {
    const chars = Array.from(v);
    const other = [];
    let otherCount = 0;
    for (let i = 0; i < chars.length; i++) {
      if (!/^[A-Za-z0-9]$/.test(chars[i])) {
        otherCount++;
        if (other.length < 20) other.push({ index: i, type: charType(chars[i]) });
      }
    }
    return {
      length: chars.length,
      charset_ok: otherCount === 0,
      other_chars: otherCount,
      other_details: other,
      kind: /^005/.test(v) ? 'bucket_restricted_005' : (/^004/.test(v) ? 'account_004' : 'other'),
    };
  };
  const cleanedView = c => ({
    removed_total: c.removedTotal,
    removed: c.removed,
    length_before: Array.from(c.value).length + c.removedTotal,
    length_after: Array.from(c.value).length,
  });
  const safeErrorCode = e => String((e && (e.Code || e.name || e.code)) || 'Unknown')
    .replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'Unknown';
  const probeHint = code => ({
    OK: 'ok',
    InvalidAccessKeyId: 'key_id_not_known_to_b2',
    SignatureDoesNotMatch: 'app_key_does_not_match_key_id',
    AccessDenied: 'credentials_accepted_but_access_denied',
    NoSuchBucket: 'bucket_not_found_check_bucket_and_endpoint',
    AuthorizationHeaderMalformed: 'check_region_and_endpoint',
    PermanentRedirect: 'check_region_and_endpoint',
  }[code] || 'unparsed_or_other_error');
  // Read-only auth probe using GET (ListObjectsV2, max-keys 0) so B2 returns a parseable XML error
  // body. Unlike HEAD, the error Code is then visible: InvalidAccessKeyId vs SignatureDoesNotMatch
  // vs AccessDenied vs NoSuchBucket. Nothing is created, modified or deleted.
  async function probeAuth() {
    const { client, ListObjectsV2Command } = sdk();
    const opts = {};
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') opts.abortSignal = AbortSignal.timeout(8000);
    try {
      await client.send(new ListObjectsV2Command({ Bucket: cfg.bucket, MaxKeys: 0 }), opts);
      return { ok: true, http_status: 200, code: 'OK', hint: 'ok' };
    } catch (e) {
      const st = httpStatus(e);
      const code = safeErrorCode(e);
      return { ok: false, http_status: st, code, hint: probeHint(code) };
    }
  }

  // Native B2 API call (POST b2_authorize_account with HTTP Basic auth and the JSON body "{}"
  // that B2 API v3 requires). Uses the key pair only and bypasses S3 endpoints/buckets, so it
  // proves whether B2 itself knows the key pair. Only status/code and non-secret key
  // restrictions are returned; auth token, account id and key values are discarded and never
  // logged or exposed.
  async function nativeAuthorize(keyIdArg, appKeyArg) {
    if (typeof fetch !== 'function') return { ok: false, http_status: 0, code: 'fetch_unavailable', hint: 'native_auth_unavailable' };
    const basic = Buffer.from(keyIdArg + ':' + appKeyArg, 'utf8').toString('base64');
    const opts = {
      method: 'POST',
      headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/json' },
      body: '{}',
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') opts.signal = AbortSignal.timeout(8000);
    try {
      const r = await fetch(cfg.apiUrl + '/b2api/v3/b2_authorize_account', opts);
      let j = null;
      try { j = await r.json(); } catch (e) { j = null; }
      if (r.ok) {
        const a = (j && j.allowed) || {};
        const caps = Array.isArray(a.capabilities) ? a.capabilities.filter(x => typeof x === 'string').slice(0, 20) : [];
        return {
          ok: true, http_status: r.status, code: 'OK', hint: 'ok',
          restricted_to_bucket: !!(a.bucketId || a.bucketName),
          bucket_name: typeof a.bucketName === 'string' ? a.bucketName : null,
          bucket_matches: typeof a.bucketName === 'string' ? a.bucketName === cfg.bucket : null,
          capabilities: caps,
        };
      }
      const code = String((j && j.code) || ('http_' + r.status)).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'unknown';
      const hint = code === 'unauthorized' ? 'native_auth_rejected_key_pair' : 'native_auth_other_error';
      return { ok: false, http_status: r.status, code, hint };
    } catch (e) {
      const code = String((e && e.name) || 'network_error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'network_error';
      return { ok: false, http_status: 0, code, hint: 'native_auth_unreachable' };
    }
  }
  // Safe automatic repair: only if B2's native API rejects the pair as "unauthorized" AND a
  // visible non-alphanumeric character remains in the key ID/application key, try stripped
  // candidates (strings must be alphanumeric). A candidate is adopted ONLY when B2 actually
  // authorizes it; otherwise the original values and failure stay untouched.
  const stripNonAlnum = v => String(v).replace(/[^A-Za-z0-9]/g, '');
  const repair = { promise: null, attempted: false, applied: false, removedKeyId: 0, removedAppKey: 0, result: null };
  function repairOnce() {
    if (repair.promise) return repair.promise;
    repair.promise = (async () => {
      const primary = await nativeAuthorize(cfg.keyId, cfg.appKey);
      repair.result = primary;
      if (primary.ok || primary.code !== 'unauthorized') return repair;
      const k = stripNonAlnum(cfg.keyId);
      const a = stripNonAlnum(cfg.appKey);
      const cands = [];
      if (a !== cfg.appKey) cands.push([cfg.keyId, a, 0, Array.from(cfg.appKey).length - Array.from(a).length]);
      if (k !== cfg.keyId) cands.push([k, cfg.appKey, Array.from(cfg.keyId).length - Array.from(k).length, 0]);
      if (k !== cfg.keyId && a !== cfg.appKey) cands.push([k, a, Array.from(cfg.keyId).length - Array.from(k).length, Array.from(cfg.appKey).length - Array.from(a).length]);
      if (!cands.length) return repair;
      repair.attempted = true;
      for (const [kid, akey, rk, ra] of cands) {
        const r = await nativeAuthorize(kid, akey);
        if (r.ok) {
          cfg.keyId = kid;
          cfg.appKey = akey;
          cfg.credentialsNormalized = true;
          s3 = null; // rebuild the S3 client with the repaired pair on next use
          repair.applied = true;
          repair.removedKeyId = rk;
          repair.removedAppKey = ra;
          repair.result = r;
          break;
        }
      }
      return repair;
    })();
    return repair.promise;
  }
  const repairView = () => ({
    checked: !!repair.result,
    attempted: repair.attempted,
    applied: repair.applied,
    removed_key_id_chars: repair.applied ? repair.removedKeyId : 0,
    removed_app_key_chars: repair.applied ? repair.removedAppKey : 0,
  });
  async function probeNative() {
    await repairOnce();
    return { ...repair.result, repair: repairView() };
  }

  async function headObject(key) {
    const { client, HeadObjectCommand } = sdk();
    try {
      const r = await client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: key }));
      return { size: Number(r.ContentLength || 0), contentType: String(r.ContentType || '').split(';')[0].trim().toLowerCase(), sha256: r.ChecksumSHA256 || null };
    } catch (e) { if (isNotFound(e)) return null; throw e; }
  }
  async function deleteObject(key) {
    const { client, DeleteObjectCommand } = sdk();
    await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }));
  }
  // Streams the object through the server only to hash it (never buffered as a whole, never sent to a client).
  async function hashObject(key) {
    const { client, GetObjectCommand } = sdk();
    const r = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
    const h = crypto.createHash('sha256');
    for await (const chunk of r.Body) h.update(chunk);
    return h.digest('hex');
  }
  async function presignPut(key, contentType, sha256Hex) {
    const { client, getSignedUrl, PutObjectCommand } = sdk();
    const cmd = new PutObjectCommand({
      Bucket: cfg.bucket, Key: key, ContentType: contentType,
      ChecksumSHA256: Buffer.from(sha256Hex, 'hex').toString('base64'),
    });
    return getSignedUrl(client, cmd, {
      expiresIn: cfg.putTtl,
      signableHeaders: new Set(['content-type', 'x-amz-checksum-sha256']),
      // Keep the checksum as a required signed header (the presigner otherwise hoists it into the query).
      unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
    });
  }
  async function presignGet(key) {
    const { client, getSignedUrl, GetObjectCommand } = sdk();
    return getSignedUrl(client, new GetObjectCommand({ Bucket: cfg.bucket, Key: key }), { expiresIn: cfg.getTtl });
  }

  // ---- quota / alerts -------------------------------------------------------
  // Usage = bytes of every live reservation: ready objects (verified size) + un-expired pending sessions.
  async function sweepExpired() {
    let rows = [];
    try {
      const r = await pool.query(
        `UPDATE b2_media SET state='failed', error_code='upload_expired', failed_at=now(), updated_at=now()
          WHERE state='pending' AND upload_expires_at < now() RETURNING id, object_key`);
      rows = r.rows;
    } catch (e) { logEvent('warn', 'b2_sweep_failed', { message: String((e && e.message) || e).slice(0, 120) }); return 0; }
    // An upload that landed after its session expired must not linger in the bucket.
    for (const r of rows) { try { await deleteObject(r.object_key); } catch (e) { /* best effort */ } }
    return rows.length;
  }
  async function usage() {
    const { rows } = await pool.query(
      `SELECT coalesce(sum(CASE WHEN state='ready' THEN coalesce(verified_size, expected_size) ELSE expected_size END),0)::bigint AS used,
              coalesce(sum(CASE WHEN state='pending' THEN expected_size ELSE 0 END),0)::bigint AS pending,
              coalesce(sum(CASE WHEN state='ready' THEN coalesce(verified_size, expected_size) ELSE 0 END),0)::bigint AS ready,
              count(*) FILTER (WHERE state='pending')::int AS pending_count,
              count(*) FILTER (WHERE state='ready')::int AS ready_count
         FROM b2_media WHERE state IN ('pending','ready')`);
    const u = rows[0] || {};
    return { used: Number(u.used || 0), pending: Number(u.pending || 0), ready: Number(u.ready || 0), pendingCount: Number(u.pending_count || 0), readyCount: Number(u.ready_count || 0) };
  }
  // One durable alert row per threshold (5GB, 7GB) + a structured log line; nothing secret is logged.
  async function recordQuotaAlerts(usedAfter) {
    const thresholds = [
      { bytes: cfg.alert1Bytes, gb: cfg.alert1Bytes / GB },
      { bytes: cfg.alert2Bytes, gb: cfg.alert2Bytes / GB },
    ];
    for (const t of thresholds) {
      if (usedAfter < t.bytes) continue;
      try {
        const r = await pool.query(
          `INSERT INTO b2_quota_events(threshold_bytes, threshold_label, used_bytes) VALUES($1,$2,$3)
           ON CONFLICT(threshold_bytes) DO NOTHING RETURNING id`,
          [t.bytes, (t.gb >= 1 ? String(Number(t.gb.toFixed(2))) : String(t.gb)) + 'GB', usedAfter]);
        if (r.rowCount) logEvent('warn', 'b2_quota_alert', { threshold_gb: Number(t.gb.toFixed(3)), used_bytes: usedAfter, hard_limit_bytes: cfg.hardLimitBytes });
      } catch (e) { logEvent('warn', 'b2_quota_alert_failed', { message: String((e && e.message) || e).slice(0, 120) }); }
    }
  }

  function publicRow(r) {
    return {
      id: Number(r.id), state: r.state, content_type: r.content_type, visibility: r.visibility,
      expected_size: Number(r.expected_size), expected_sha256: r.expected_sha256,
      verified_size: r.verified_size == null ? null : Number(r.verified_size),
      verified_sha256: r.verified_sha256 || null, verified_type: r.verified_type || null,
      error_code: r.error_code || null,
      created_at: r.created_at, upload_expires_at: r.upload_expires_at || null,
      ready_at: r.ready_at || null, failed_at: r.failed_at || null, deleted_at: r.deleted_at || null,
    };
  }

  async function failPending(row, code, { cleanObject = false } = {}) {
    if (cleanObject) { try { await deleteObject(row.object_key); } catch (e) { /* best effort */ } }
    const r = await pool.query(
      `UPDATE b2_media SET state='failed', error_code=$2, failed_at=now(), updated_at=now()
        WHERE id=$1 AND state='pending' RETURNING *`, [row.id, code]);
    return r.rows[0] || null;
  }

  // ---- router ---------------------------------------------------------------
  const router = express.Router();
  const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('Pragma', 'no-cache'); next(); };

  // Status stays reachable when the flag is on but credentials are not set yet (reports configured:false).
  router.get('/status', noStore, auth, ah(async (req, res) => {
    if (!configured) return res.json({ enabled: true, configured: false, bucket: null });
    await sweepExpired();
    const u = await usage();
    const mine = await pool.query(
      `SELECT count(*) FILTER (WHERE state='pending')::int AS pending, count(*) FILTER (WHERE state='ready')::int AS ready,
              count(*) FILTER (WHERE state='failed')::int AS failed, count(*) FILTER (WHERE state='deleted')::int AS deleted
         FROM b2_media WHERE user_id=$1`, [req.user.id]);
    const ev = await pool.query('SELECT threshold_label, used_bytes, created_at FROM b2_quota_events ORDER BY id ASC');
    return res.json({
      enabled: true, configured: true, bucket: cfg.bucket, region: cfg.region,
      limits: {
        alert_1_bytes: cfg.alert1Bytes, alert_2_bytes: cfg.alert2Bytes, hard_limit_bytes: cfg.hardLimitBytes,
        max_upload_bytes: cfg.maxUploadBytes, put_ttl_seconds: cfg.putTtl, get_ttl_seconds: cfg.getTtl,
      },
      usage: { used_bytes: u.used, pending_bytes: u.pending, ready_bytes: u.ready, pending_count: u.pendingCount, ready_count: u.readyCount },
      my_media: mine.rows[0],
      quota_events: ev.rows.map(r => ({ threshold: r.threshold_label, used_bytes: Number(r.used_bytes), created_at: r.created_at })),
      allowed_origins: cfg.allowedOrigins,
    });
  }));

  // Safe diagnostics: shape of the stored credentials + a live auth probe. Never returns key values.
  router.get('/diag', noStore, auth, ah(async (req, res) => {
    if (!configured) return res.json({ enabled: true, configured: false, bucket: null, region: null, credentials: null, probe: null, native_probe: null });
    // Repair first so the S3 probe also uses any key pair that B2 actually authorized.
    await repairOnce();
    const [probe, native_probe] = await Promise.all([probeAuth(), probeNative()]);
    return res.json({
      enabled: true, configured: true, bucket: cfg.bucket, region: cfg.region, endpoint: cfg.endpoint,
      force_path_style: cfg.forcePathStyle,
      credentials: {
        normalized: cfg.credentialsNormalized,
        repaired: repair.applied,
        cleaned: { key_id: cleanedView(cfg.cleaned.key_id), app_key: cleanedView(cfg.cleaned.app_key) },
        key_id: credShape(cfg.keyId),
        app_key: credShape(cfg.appKey),
        key_id_equals_app_key: cfg.keyId === cfg.appKey,
      },
      probe,
      native_probe,
    });
  }));

  // Flag on but B2 credentials/bucket missing: fail closed without touching legacy media.
  router.use(noStore, ah(async (req, res, next) => {
    if (!configured) return res.status(503).json({ error: 'b2_not_configured' });
    // Only touch the network here when a stray visible character is present; clean alphabetic
    // credentials skip this entirely.
    if (!repair.promise && /[^A-Za-z0-9]/.test(cfg.keyId + cfg.appKey)) await repairOnce();
    next();
  }));

  // 1) Init upload: validate, reserve quota, return presigned PUT.
  router.post('/media', auth, writeLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const contentType = String(b.content_type || '').trim().toLowerCase();
    if (!EXT_BY_MIME[contentType]) return res.status(400).json({ error: 'unsupported_content_type' });
    const size = Number(b.size);
    if (!Number.isInteger(size) || size <= 0) return res.status(400).json({ error: 'invalid_size' });
    if (size > cfg.maxUploadBytes) return res.status(413).json({ error: 'file_too_large', max_bytes: cfg.maxUploadBytes });
    const sha256 = String(b.sha256 || '').trim().toLowerCase();
    if (!SHA256_RE.test(sha256)) return res.status(400).json({ error: 'invalid_sha256' });
    const visibility = b.visibility === 'public' ? 'public' : 'private';
    const originalName = typeof b.filename === 'string'
      ? b.filename.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) || null : null;

    await sweepExpired();
    const u = await usage();
    if (u.used + size > cfg.hardLimitBytes) {
      return res.status(507).json({ error: 'storage_quota_exceeded', used_bytes: u.used, requested_bytes: size, limit_bytes: cfg.hardLimitBytes });
    }
    // Object keys are generated here; the client filename is never used in a bucket path.
    const key = 'b2/' + req.user.id + '/' + crypto.randomBytes(16).toString('hex') + '.' + EXT_BY_MIME[contentType];
    const ins = await pool.query(
      `INSERT INTO b2_media(user_id, object_key, original_name, content_type, expected_size, expected_sha256, state, visibility, upload_expires_at)
       VALUES($1,$2,$3,$4,$5,$6,'pending',$7, now() + ($8 * interval '1 second'))
       RETURNING id, upload_expires_at`,
      [req.user.id, key, originalName, contentType, size, sha256, visibility, cfg.sessionTtl]);

    // Alerts are recorded against the new reserved total, even if the upload never finalizes.
    await recordQuotaAlerts(u.used + size);

    let url;
    try { url = await presignPut(key, contentType, sha256); }
    catch (e) {
      await pool.query("UPDATE b2_media SET state='failed', error_code='presign_failed', failed_at=now(), updated_at=now() WHERE id=$1 AND state='pending'", [ins.rows[0].id]);
      logEvent('error', 'b2_presign_failed', { media_id: Number(ins.rows[0].id) });
      return res.status(502).json({ error: 'b2_unavailable' });
    }
    return res.status(201).json({
      id: Number(ins.rows[0].id), state: 'pending', bucket: cfg.bucket, object_key: key,
      upload_expires_at: ins.rows[0].upload_expires_at,
      upload: {
        method: 'PUT', url, expires_in: cfg.putTtl,
        headers: { 'Content-Type': contentType, 'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64') },
      },
    });
  }));

  // 3) Finalize: HEAD + verify size / type / SHA-256 before the object becomes `ready`.
  router.post('/media/:id/finalize', auth, writeLimiter, ah(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query('SELECT * FROM b2_media WHERE id=$1', [id]);
    const row = rows[0];
    if (!row || Number(row.user_id) !== Number(req.user.id)) return res.status(404).json({ error: 'not_found' });
    if (row.state === 'ready') return res.json(publicRow(row));
    if (row.state === 'deleted') return res.status(410).json({ error: 'deleted', state: 'deleted' });
    if (row.state === 'failed') return res.status(409).json({ error: 'invalid_state', state: 'failed', reason: row.error_code });
    if (row.state !== 'pending') return res.status(409).json({ error: 'invalid_state', state: row.state });

    if (new Date(row.upload_expires_at).getTime() <= Date.now()) {
      await failPending(row, 'upload_expired', { cleanObject: true });
      return res.status(410).json({ error: 'upload_expired', state: 'failed' });
    }
    let head;
    try { head = await headObject(row.object_key); }
    catch (e) { logEvent('warn', 'b2_head_failed', { media_id: id }); return res.status(502).json({ error: 'b2_unavailable' }); }
    if (!head) { await failPending(row, 'upload_missing'); return res.status(409).json({ error: 'upload_missing', state: 'failed' }); }

    if (head.size !== Number(row.expected_size)) {
      await failPending(row, 'size_mismatch', { cleanObject: true });
      return res.status(422).json({ error: 'size_mismatch', state: 'failed', expected_size: Number(row.expected_size), actual_size: head.size });
    }
    if (head.contentType !== row.content_type) {
      await failPending(row, 'type_mismatch', { cleanObject: true });
      return res.status(422).json({ error: 'type_mismatch', state: 'failed', expected_type: row.content_type, actual_type: head.contentType || null });
    }
    let shaOk = false;
    if (head.sha256) {
      const hex = Buffer.from(String(head.sha256), 'base64').toString('hex');
      shaOk = SHA256_RE.test(hex) && hex === row.expected_sha256;
    } else {
      // B2 may not return a whole-object SHA-256 on HEAD: stream-hash the stored object server-side.
      try { shaOk = (await hashObject(row.object_key)) === row.expected_sha256; }
      catch (e) { logEvent('warn', 'b2_hash_failed', { media_id: id }); return res.status(502).json({ error: 'b2_unavailable' }); }
    }
    if (!shaOk) {
      await failPending(row, 'sha256_mismatch', { cleanObject: true });
      return res.status(422).json({ error: 'sha256_mismatch', state: 'failed' });
    }
    const upd = await pool.query(
      `UPDATE b2_media SET state='ready', verified_size=$2, verified_sha256=$3, verified_type=$4,
              ready_at=now(), error_code=NULL, updated_at=now()
        WHERE id=$1 AND state='pending' RETURNING *`,
      [id, head.size, row.expected_sha256, head.contentType]);
    if (!upd.rows[0]) return res.status(409).json({ error: 'invalid_state' });
    logEvent('info', 'b2_media_ready', { media_id: id, size: head.size, content_type: head.contentType });
    return res.json(publicRow(upd.rows[0]));
  }));

  // 4) Playback: HEAD liveness check, then redirect to a short-lived presigned GET.
  router.get('/media/:id', auth, ah(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query('SELECT * FROM b2_media WHERE id=$1', [id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'not_found' });
    const owner = Number(row.user_id) === Number(req.user.id);
    if (!owner && !(row.state === 'ready' && row.visibility === 'public')) return res.status(404).json({ error: 'not_found' });
    if (row.state === 'deleted') return res.status(410).json({ error: 'deleted', state: 'deleted' });
    if (row.state !== 'ready') return res.status(409).json({ error: 'not_ready', state: row.state });

    let head;
    try { head = await headObject(row.object_key); }
    catch (e) { logEvent('warn', 'b2_head_failed', { media_id: id }); return res.status(502).json({ error: 'b2_unavailable' }); }
    if (!head) {
      // Object vanished from the bucket: never sign a read, and release its quota reservation.
      await pool.query("UPDATE b2_media SET state='failed', error_code='object_missing', failed_at=now(), updated_at=now() WHERE id=$1 AND state='ready'", [id]);
      return res.status(404).json({ error: 'object_missing' });
    }
    const expectedSize = Number(row.verified_size == null ? row.expected_size : row.verified_size);
    if (head.size !== expectedSize || head.contentType !== (row.verified_type || row.content_type)) {
      await pool.query("UPDATE b2_media SET state='failed', error_code='object_changed', failed_at=now(), updated_at=now() WHERE id=$1 AND state='ready'", [id]);
      return res.status(409).json({ error: 'object_changed' });
    }
    let url;
    try { url = await presignGet(row.object_key); }
    catch (e) { logEvent('error', 'b2_presign_get_failed', { media_id: id }); return res.status(502).json({ error: 'b2_unavailable' }); }
    const wantsJson = req.query.redirect === '0' || /application\/json/.test(String(req.headers.accept || ''));
    if (wantsJson) return res.json({ id, state: 'ready', method: 'GET', url, expires_in: cfg.getTtl, content_type: row.content_type, size: expectedSize, range_supported: true });
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, url);
  }));

  // 5) Delete: real DeleteObject + HEAD confirmation, then state=deleted (idempotent).
  router.delete('/media/:id', auth, writeLimiter, ah(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query('SELECT * FROM b2_media WHERE id=$1', [id]);
    const row = rows[0];
    if (!row || Number(row.user_id) !== Number(req.user.id)) return res.status(404).json({ error: 'not_found' });
    if (row.state === 'deleted') return res.json({ deleted: true, id, state: 'deleted', deleted_at: row.deleted_at });

    try { await deleteObject(row.object_key); }
    catch (e) {
      if (!isNotFound(e) && !isOk(e)) {
        logEvent('warn', 'b2_delete_failed', { media_id: id });
        return res.status(502).json({ error: 'b2_unavailable' });
      }
    }
    let still = null;
    try { still = await headObject(row.object_key); }
    catch (e) { logEvent('warn', 'b2_delete_verify_failed', { media_id: id }); return res.status(502).json({ error: 'b2_unavailable' }); }
    if (still) return res.status(502).json({ error: 'delete_unverified' });

    const upd = await pool.query(
      `UPDATE b2_media SET state='deleted', error_code=NULL, deleted_at=now(), updated_at=now()
        WHERE id=$1 RETURNING *`, [id]);
    logEvent('info', 'b2_media_deleted', { media_id: id });
    return res.json({ deleted: true, id, state: 'deleted', deleted_at: upd.rows[0].deleted_at });
  }));

  // Unsupported methods under /api/b2 fall through to the app's JSON 404.
  return {
    enabled: true, configured, router, config: cfg, states: STATES,
    sweepExpired, usage, // exposed for tests/ops scripts; no secrets
  };
}

module.exports = { createB2, flag };
