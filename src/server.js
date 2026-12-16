'use strict';
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Pool } = require('pg');
const { rateLimit } = require('express-rate-limit');
const {
  createStorage, detectMediaType, mimeFromName, isValidMediaName, newMediaName, EXT_BY_MIME,
} = require('./storage');
const { isValidUsername, auditUsernames } = require('./usernames');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

const POST_KINDS = ['photo', 'video', 'reel', 'text'];
const DEFAULT_MAX_UPLOAD_MB = 25;
const AVATAR_RE = /^\/media\/[A-Za-z0-9_-]{8,80}(\.[A-Za-z0-9]{1,8})?$/;

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = v => (typeof v === 'string' ? v : '');
const int = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };

function parseRange(header, size) {
  if (!header || !/^bytes=/.test(header)) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return 'invalid';
  let start, end;
  if (m[1] === '' && m[2] === '') return 'invalid';
  if (m[1] === '') { const suffix = parseInt(m[2], 10); if (!suffix) return 'invalid'; start = Math.max(0, size - suffix); end = size - 1; }
  else { start = parseInt(m[1], 10); end = m[2] === '' ? size - 1 : parseInt(m[2], 10); }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return 'invalid';
  end = Math.min(end, size - 1);
  return { start, end };
}

function resolveMaxUploadMB(env) {
  const raw = env.MAX_UPLOAD_MB;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_MAX_UPLOAD_MB;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_UPLOAD_MB;
  return Math.min(Math.max(n, 0.001), 1024);
}

// Stream a byte range to the response without loading a whole file in memory.
// Local/S3 use native streams; the PostgreSQL driver reads bounded 512KB chunks.
async function streamMediaRange(res, storage, name, start, end) {
  if (typeof storage.openReadStream === 'function') {
    let stream;
    try { stream = await storage.openReadStream(name, start, end); } catch { return false; }
    if (!stream) return false;
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); finish(); });
      res.on('close', () => { if (stream.destroy) stream.destroy(); finish(); });
      stream.on('end', finish);
      stream.pipe(res);
    });
    return true;
  }
  const CHUNK = 512 * 1024;
  let pos = start;
  while (pos <= end) {
    if (res.destroyed) return true;
    const chunkEnd = Math.min(end, pos + CHUNK - 1);
    const buf = await storage.readRange(name, pos, chunkEnd);
    if (!buf || !buf.length) return pos === start ? false : true;
    if (!res.write(buf)) await new Promise(r => res.once('drain', r));
    pos += buf.length;
  }
  res.end();
  return true;
}

function makeLimiter({ windowMs, limit, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs, limit, skipSuccessfulRequests,
    standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      res.status(429).json({ error: 'too_many_requests' });
    },
  });
}

async function migrateLocalUploads({ storage, uploadDir, log = console }) {
  if (storage.driver === 'local' || !uploadDir || !fs.existsSync(uploadDir)) return 0;
  let moved = 0;
  for (const name of await fs.promises.readdir(uploadDir)) {
    if (!isValidMediaName(name)) continue;
    try {
      if (await storage.stat(name)) continue;
      const buf = await fs.promises.readFile(path.join(uploadDir, name));
      const ct = detectMediaType(buf) || mimeFromName(name) || 'application/octet-stream';
      await storage.save(name, buf, ct, null);
      moved++;
    } catch (e) { log.warn && log.warn('[media] could not migrate local file', name, e.message); }
  }
  if (moved) log.log(`[media] migrated ${moved} local file(s) to durable storage`);
  return moved;
}

async function createApp(env = process.env) {
  const IS_PROD = (env.NODE_ENV || 'development') === 'production';
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const SECRET = env.JWT_SECRET || '';
  if (!SECRET || (IS_PROD && SECRET === 'dev-only-change-me')) {
    if (IS_PROD) throw new Error('JWT_SECRET must be set to a strong secret in production');
  }
  const JWT_SECRET = SECRET || 'dev-only-change-me';
  const uploadDir = path.resolve(env.UPLOAD_DIR || 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const pool = new Pool({ connectionString: env.DATABASE_URL });
  pool.on('error', e => console.error('[db] idle client error', e.message));
  await pool.query(SCHEMA_SQL);

  // Read-only audit: report legacy username conflicts without renaming anything.
  try {
    const { rows: existingUsers } = await pool.query('SELECT id, username FROM users');
    const audit = auditUsernames(existingUsers);
    if (audit.duplicates.length) {
      console.warn('[usernames] case-insensitive duplicates detected (no names were changed):', JSON.stringify(audit.duplicates));
    }
    if (audit.invalid.length) {
      console.warn(`[usernames] ${audit.invalid.length} legacy username(s) do not match new registration rules; kept unchanged and still able to log in`);
    }
  } catch (e) { console.warn('[usernames] audit skipped:', e.message); }

  const storage = createStorage({ pool, uploadDir, env });
  await migrateLocalUploads({ storage, uploadDir });

  const maxUploadMB = resolveMaxUploadMB(env);
  const maxUploadBytes = Math.max(1, Math.floor(maxUploadMB * 1024 * 1024));
  // Files are received in a temporary folder on disk (never fully buffered in RAM),
  // validated by magic bytes, streamed to durable storage, then deleted.
  const tmpUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisal-upload-'));
  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, tmpUploadDir),
      filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex')),
    }),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 10, fieldSize: 64 * 1024, parts: 12 },
  });
  const removeTempUpload = file => {
    if (file && file.path) fs.promises.unlink(file.path).catch(() => {});
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY === undefined ? 1 : Number(env.TRUST_PROXY));

  // ---- security headers ----
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        ...(IS_PROD ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: IS_PROD ? { maxAge: 15552000, includeSubDomains: true } : false,
  }));

  // ---- CORS: same-origin always allowed, cross-origin only for configured origins ----
  const allowedOrigins = String(env.APP_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  app.use('/api', cors({
    origin(origin, cb) { cb(null, !origin || allowedOrigins.includes(origin)); },
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  }));

  app.use(express.json({ limit: '1mb' }));

  // ---- rate limits ----
  const apiLimiter = makeLimiter({ windowMs: 5 * 60 * 1000, limit: Number(env.RATE_LIMIT_API || 600) });
  const loginLimiter = makeLimiter({
    windowMs: Number(env.RATE_LIMIT_AUTH_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(env.RATE_LIMIT_LOGIN || 10), skipSuccessfulRequests: true,
  });
  const registerLimiter = makeLimiter({
    windowMs: Number(env.RATE_LIMIT_AUTH_WINDOW_MS || 60 * 60 * 1000),
    limit: Number(env.RATE_LIMIT_REGISTER || 10),
  });
  const writeLimiter = makeLimiter({ windowMs: 60 * 1000, limit: Number(env.RATE_LIMIT_WRITE || 60) });
  app.use('/api', apiLimiter);

  // ---- auth helpers ----
  // Token version (tv) is checked against users.token_version on every request so
  // logout / password change invalidate issued tokens immediately.
  const sign = u => jwt.sign(
    { id: u.id, username: u.username, tv: Number(u.token_version || 0) },
    JWT_SECRET, { algorithm: 'HS256', expiresIn: env.JWT_EXPIRES_IN || '30d' });
  const bearer = req => str(req.headers.authorization).replace(/^Bearer\s+/i, '');
  const userFromReq = req => { try { return jwt.verify(bearer(req), JWT_SECRET, { algorithms: ['HS256'] }); } catch { return null; } };
  const auth = ah(async (req, res, next) => {
    const payload = userFromReq(req);
    if (!payload || !payload.id) return res.status(401).json({ error: 'unauthorized' });
    const { rows } = await pool.query(
      'SELECT id, username, display_name, avatar_url, bio, is_founder, is_private, token_version FROM users WHERE id=$1',
      [payload.id]);
    const u = rows[0];
    if (!u || Number(payload.tv || 0) !== Number(u.token_version || 0)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.user = { id: u.id, username: u.username, is_private: u.is_private === true, token_version: Number(u.token_version || 0) };
    next();
  });
  async function optionalUser(req) {
    const payload = userFromReq(req);
    if (!payload || !payload.id) return null;
    const { rows } = await pool.query(
      'SELECT id, username, display_name, avatar_url, bio, is_founder, is_private, token_version FROM users WHERE id=$1',
      [payload.id]);
    const u = rows[0];
    if (!u || Number(payload.tv || 0) !== Number(u.token_version || 0)) return null;
    return u;
  }
  const pub = u => ({
    id: u.id, username: u.username, display_name: u.display_name, avatar_url: u.avatar_url,
    bio: u.bio, is_founder: u.is_founder === true, is_private: u.is_private === true,
  });

  // ---- privacy + signed media URLs ----
  // A private account's content is visible only to the owner and accepted followers.
  async function canViewUser(viewerId, ownerId) {
    if (!ownerId) return false;
    const { rows } = await pool.query(
      `SELECT u.is_private,
              ($1::int IS NOT NULL AND $1::int = u.id) AS is_self,
              ($1::int IS NOT NULL AND EXISTS(
                 SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=u.id)) AS follows
       FROM users u WHERE u.id=$2`, [viewerId || null, ownerId]);
    const r = rows[0];
    if (!r) return false;
    if (r.is_private !== true) return true;
    return !!r.is_self || !!r.follows;
  }
  async function canViewUsers(viewerId, ownerIds) {
    if (!viewerId) return false;
    for (const id of new Set(ownerIds)) {
      if (!(await canViewUser(viewerId, id))) return false;
    }
    return true;
  }
  const MEDIA_URL_TTL = Math.min(Math.max(int(env.MEDIA_URL_TTL_SEC, 3600), 30), 86400);
  const mediaSig = (name, viewerId, exp) =>
    crypto.createHmac('sha256', JWT_SECRET).update(`media:${name}:${viewerId}:${exp}`).digest('base64url');
  function signedMediaUrl(mediaPath, viewerId, ttl = MEDIA_URL_TTL) {
    if (!mediaPath || !viewerId) return mediaPath;
    const name = mediaPath.replace(/^\/media\//, '');
    const exp = Math.floor(Date.now() / 1000) + ttl;
    return `/media/${name}?v=${viewerId}&exp=${exp}&sig=${mediaSig(name, viewerId, exp)}`;
  }
  function verifyMediaSignature(name, query) {
    const viewerId = int(query.v, -1);
    const exp = int(query.exp, 0);
    const sig = str(query.sig);
    if (viewerId <= 0 || !exp || !sig || exp < Math.floor(Date.now() / 1000)) return null;
    const expected = mediaSig(name, viewerId, exp);
    const a = Buffer.from(sig), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return viewerId;
  }

  async function readHead(filePath, n = 16) {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fh.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead);
    } finally { await fh.close().catch(() => {}); }
  }
  async function saveUploadedMedia(file, userId, { imagesOnly = false } = {}) {
    if (!file || !file.path) throw new HttpError(400, 'media_required');
    try {
      const head = await readHead(file.path, 16);
      const ct = detectMediaType(head);
      if (!ct || (imagesOnly && !ct.startsWith('image/'))) throw new HttpError(415, 'unsupported_media_type');
      const name = newMediaName();
      await storage.saveFile(name, file.path, ct, userId);
      return { name, contentType: ct, path: '/media/' + name, ext: EXT_BY_MIME[ct] || 'bin' };
    } finally {
      await fs.promises.unlink(file.path).catch(() => {});
    }
  }
  const cleanOriginal = s => str(s).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);

  // ---- health ----
  app.get('/health', ah(async (req, res) => {
    try { await pool.query('select 1'); res.json({ ok: true, service: 'wisal-backend' }); }
    catch { res.status(500).json({ ok: false }); }
  }));

  // ---- auth ----
  app.post('/api/auth/register', registerLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const username = str(b.username).trim();
    const password = str(b.password);
    const display_name = str(b.display_name).trim().slice(0, 60) || username;
    if (!isValidUsername(username)) return res.status(400).json({ error: 'invalid username' });
    if (password.length < 6 || password.length > 72) return res.status(400).json({ error: 'username/password required' });
    // Case-insensitive duplicate check works even before the unique lower(username) index exists.
    const taken = await pool.query('SELECT 1 FROM users WHERE lower(username)=lower($1) LIMIT 1', [username]);
    if (taken.rows[0]) return res.status(409).json({ error: 'username taken' });
    const hash = await bcrypt.hash(password, 12);
    try {
      const { rows } = await pool.query(
        'INSERT INTO users(username,display_name,password_hash) VALUES($1,$2,$3) RETURNING *',
        [username, display_name, hash]);
      res.json({ token: sign(rows[0]), user: pub(rows[0]) });
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'username taken' });
      throw e;
    }
  }));

  const DUMMY_HASH = bcrypt.hashSync('wisal-dummy-password', 10);
  app.post('/api/auth/login', loginLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const username = str(b.username).trim();
    const password = str(b.password);
    if (!username || !password) return res.status(401).json({ error: 'invalid login' });
    // Case-insensitive lookup so existing accounts keep working regardless of how the
    // name is typed; an exact match wins if legacy duplicate casings exist.
    const { rows } = await pool.query(
      `SELECT * FROM users WHERE username=$1 OR lower(username)=lower($1)
       ORDER BY (username=$1) DESC, id ASC LIMIT 1`, [username]);
    const ok = await bcrypt.compare(password, rows[0] ? rows[0].password_hash : DUMMY_HASH);
    if (!rows[0] || !ok) return res.status(401).json({ error: 'invalid login' });
    res.json({ token: sign(rows[0]), user: pub(rows[0]) });
  }));

  // Logout invalidates every token issued for this account (all devices).
  app.post('/api/auth/logout', auth, ah(async (req, res) => {
    await pool.query('UPDATE users SET token_version=token_version+1 WHERE id=$1', [req.user.id]);
    res.json({ ok: true });
  }));
  // NOTE: the legacy password-less /api/auth/founder endpoint was removed on purpose (security fix).

  // ---- me ----
  app.get('/api/me', auth, ah(async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    if (!rows[0]) return res.status(401).json({ error: 'unauthorized' });
    res.json(pub(rows[0]));
  }));

  app.patch('/api/me', auth, ah(async (req, res) => {
    const b = req.body || {};
    let display_name = null, bio = null, avatar_url = null;
    if (b.display_name !== undefined) {
      display_name = str(b.display_name).trim().slice(0, 60);
      if (!display_name) return res.status(400).json({ error: 'invalid display_name' });
    }
    if (b.bio !== undefined) {
      bio = str(b.bio).slice(0, 300);
    }
    if (b.avatar_url !== undefined) {
      if (b.avatar_url === null) avatar_url = null;
      else if (typeof b.avatar_url === 'string' && AVATAR_RE.test(b.avatar_url)) avatar_url = b.avatar_url;
      else return res.status(400).json({ error: 'invalid avatar_url' });
    }
    const { rows } = await pool.query(
      `UPDATE users SET display_name=COALESCE($2,display_name), bio=COALESCE($3,bio), avatar_url=COALESCE($4,avatar_url)
       WHERE id=$1 RETURNING *`, [req.user.id, display_name, bio, avatar_url]);
    if (!rows[0]) return res.status(401).json({ error: 'unauthorized' });
    res.json(pub(rows[0]));
  }));

  app.post('/api/me/avatar', auth, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const media = await saveUploadedMedia(req.file, req.user.id, { imagesOnly: true });
    const { rows } = await pool.query('UPDATE users SET avatar_url=$2 WHERE id=$1 RETURNING *', [req.user.id, media.path]);
    res.json(pub(rows[0]));
  }));

  app.get('/api/me/saves', auth, ah(async (req, res) => {
    const { rows } = await pool.query('SELECT post_id FROM saves WHERE user_id=$1', [req.user.id]);
    res.json(rows.map(r => r.post_id));
  }));

  app.patch('/api/me/settings', auth, ah(async (req, res) => {
    if (typeof (req.body || {}).is_private !== 'boolean') return res.status(400).json({ error: 'invalid settings' });
    const { rows } = await pool.query('UPDATE users SET is_private=$2 WHERE id=$1 RETURNING *', [req.user.id, req.body.is_private]);
    res.json(pub(rows[0]));
  }));

  // Change password: requires the current password, and invalidates all existing sessions.
  app.post('/api/me/password', auth, writeLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const current = str(b.current_password);
    const next = str(b.new_password);
    if (!current) return res.status(400).json({ error: 'current_password_required' });
    if (next.length < 6 || next.length > 72) return res.status(400).json({ error: 'invalid_password' });
    const { rows } = await pool.query('SELECT id, password_hash FROM users WHERE id=$1', [req.user.id]);
    if (!rows[0] || !(await bcrypt.compare(current, rows[0].password_hash))) {
      return res.status(401).json({ error: 'wrong_password' });
    }
    const hash = await bcrypt.hash(next, 12);
    const upd = await pool.query(
      'UPDATE users SET password_hash=$2, token_version=token_version+1 WHERE id=$1 RETURNING *',
      [req.user.id, hash]);
    res.json({ token: sign(upd.rows[0]), user: pub(upd.rows[0]) });
  }));

  // Pending follow requests for the signed-in user's private account.
  app.get('/api/me/follow-requests', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT r.requester_id AS id, u.username, u.display_name, u.avatar_url, r.created_at
       FROM follow_requests r JOIN users u ON u.id=r.requester_id
       WHERE r.target_id=$1 ORDER BY r.created_at DESC LIMIT 100`, [req.user.id]);
    res.json(rows);
  }));

  async function decideFollowRequest(req, res, accept) {
    const requester = int(req.params.id, -1);
    if (requester <= 0) return res.status(404).json({ error: 'not_found' });
    const del = await pool.query(
      'DELETE FROM follow_requests WHERE requester_id=$1 AND target_id=$2 RETURNING requester_id',
      [requester, req.user.id]);
    if (!del.rows[0]) return res.status(404).json({ error: 'not_found' });
    await pool.query(
      "DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type='follow_request'",
      [req.user.id, requester]);
    if (accept) {
      const ins = await pool.query(
        'INSERT INTO follows(follower_id,following_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING following_id',
        [requester, req.user.id]);
      if (ins.rowCount) await notify(requester, req.user.id, 'follow_accept');
      return res.json({ following: true, accepted: true });
    }
    res.json({ following: false, accepted: false });
  }
  app.post('/api/me/follow-requests/:id/accept', auth, writeLimiter, ah((req, res) => decideFollowRequest(req, res, true)));
  app.post('/api/me/follow-requests/:id/reject', auth, writeLimiter, ah((req, res) => decideFollowRequest(req, res, false)));

  app.get('/api/users/:username', ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT * FROM users WHERE username=$1 OR lower(username)=lower($1)
       ORDER BY (username=$1) DESC, id ASC LIMIT 1`, [req.params.username]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const u = rows[0];
    const viewer = await optionalUser(req);
    const viewerId = viewer ? viewer.id : null;
    const can_view = await canViewUser(viewerId, u.id);
    const n = async q => +(await pool.query(q, [u.id])).rows[0].n;
    let is_following = false, follow_requested = false;
    if (viewerId && viewerId !== u.id) {
      is_following = (await pool.query(
        'SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2', [viewerId, u.id])).rowCount > 0;
      if (!is_following && u.is_private === true) {
        follow_requested = (await pool.query(
          'SELECT 1 FROM follow_requests WHERE requester_id=$1 AND target_id=$2', [viewerId, u.id])).rowCount > 0;
      }
    }
    res.json({
      ...pub(u),
      posts: can_view ? await n('SELECT count(*) n FROM posts WHERE user_id=$1') : 0,
      followers: await n('SELECT count(*) n FROM follows WHERE following_id=$1'),
      following: await n('SELECT count(*) n FROM follows WHERE follower_id=$1'),
      can_view,
      is_self: viewerId === u.id,
      is_following,
      follow_requested,
    });
  }));

  // ---- media serving (durable storage, supports Range for video seeking) ----
  async function mediaMeta(name) {
    const meta = await storage.stat(name);
    if (meta) return meta;
    // Legacy rows reference /media/<file> that may not be stored; derive content type from DB/extension.
    const { rows } = await pool.query(
      `SELECT original_filename FROM posts WHERE media_path=$1 LIMIT 1`, ['/media/' + name]);
    const ct = mimeFromName(name) || mimeFromName(rows[0] ? rows[0].original_filename : '');
    return ct ? { contentType: ct, size: null } : null;
  }

  app.get('/media/:file', ah(async (req, res) => {
    const name = req.params.file;
    if (!isValidMediaName(name)) return res.status(404).json({ error: 'not_found' });
    const meta = await mediaMeta(name);
    if (!meta || meta.size === null) return res.status(404).json({ error: 'not_found' });
    // Media that belongs to a private account is only served to the owner or accepted
    // followers. Access is re-checked on every request, so unfollowing revokes it at once.
    const pathRef = '/media/' + name;
    const ownersQ = await pool.query(
      `SELECT DISTINCT media.user_id FROM (
         SELECT user_id FROM posts WHERE media_path=$1
         UNION ALL SELECT user_id FROM stories WHERE media_path=$1
       ) media JOIN users u ON u.id=media.user_id WHERE u.is_private IS TRUE`, [pathRef]);
    const restrictedOwners = ownersQ.rows.map(r => r.user_id);
    const restricted = restrictedOwners.length > 0;
    if (restricted) {
      let viewerId = null;
      const viewer = await optionalUser(req);
      if (viewer) viewerId = viewer.id;
      if (!viewerId) {
        const signedViewer = verifyMediaSignature(name, req.query);
        if (signedViewer) viewerId = signedViewer;
      }
      const allowed = viewerId ? await canViewUsers(viewerId, restrictedOwners) : false;
      if (!allowed) return res.status(404).json({ error: 'not_found' });
    }
    res.set('Content-Type', meta.contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'");
    res.set('Cross-Origin-Resource-Policy', 'same-origin');
    res.set('Cache-Control', restricted ? 'private, no-store' : 'public, max-age=31536000, immutable');
    res.set('Accept-Ranges', 'bytes');
    const range = parseRange(req.headers.range, meta.size);
    if (range === 'invalid') { res.set('Content-Range', `bytes */${meta.size}`); return res.status(416).end(); }
    const start = range ? range.start : 0;
    const end = range ? range.end : meta.size - 1;
    if (range) {
      res.status(206);
      res.set('Content-Range', `bytes ${start}-${end}/${meta.size}`);
    }
    res.set('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return res.end();
    const ok = await streamMediaRange(res, storage, name, start, end);
    if (!ok && !res.headersSent) return res.status(404).json({ error: 'not_found' });
  }));

  // ---- posts ----
  app.get('/api/posts', ah(async (req, res) => {
    const kind = POST_KINDS.includes(req.query.kind) ? req.query.kind : null;
    const limit = Math.min(Math.max(int(req.query.limit, 30), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const me = await optionalUser(req);
    const meId = me ? me.id : null;
    const { rows } = await pool.query(
      `SELECT p.id,p.user_id,p.kind,p.caption,p.media_path,p.original_filename,p.duration_seconds,p.created_at,
              u.username,u.display_name,u.avatar_url,u.is_private,
              (SELECT count(*)::int FROM likes l WHERE l.post_id=p.id) AS likes,
              (SELECT count(*)::int FROM comments c WHERE c.post_id=p.id) AS comments,
              ($4::int IS NOT NULL AND EXISTS(SELECT 1 FROM likes l WHERE l.post_id=p.id AND l.user_id=$4)) AS liked_by_me,
              ($4::int IS NOT NULL AND EXISTS(SELECT 1 FROM saves s WHERE s.post_id=p.id AND s.user_id=$4)) AS saved_by_me
       FROM posts p JOIN users u ON u.id=p.user_id
       WHERE ($1::text IS NULL OR p.kind=$1)
         AND (u.is_private IS NOT TRUE OR u.id=$4 OR EXISTS(
              SELECT 1 FROM follows f WHERE f.follower_id=$4 AND f.following_id=u.id))
       ORDER BY p.created_at DESC LIMIT $2 OFFSET $3`, [kind, limit, off, meId]);
    res.json(rows.map(r => ({
      ...r,
      is_private: r.is_private === true,
      media_path: r.is_private === true && r.media_path ? signedMediaUrl(r.media_path, meId) : r.media_path,
    })));
  }));

  app.post('/api/posts', auth, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const b = req.body || {};
    const caption = str(b.caption).slice(0, 2000);
    let id = str(b.id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) id = 'p' + Date.now() + Math.random().toString(36).slice(2, 6);
    let kind, mediaPath = null, original = null;
    if (req.file) {
      const media = await saveUploadedMedia(req.file, req.user.id);
      mediaPath = media.path;
      original = cleanOriginal(req.file.originalname);
      kind = media.contentType.startsWith('image/') ? 'photo' : (b.kind === 'reel' ? 'reel' : 'video');
    } else {
      if (!caption.trim()) return res.status(400).json({ error: 'caption or media required' });
      kind = 'text';
    }
    const { rows } = await pool.query(
      `INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [id, req.user.id, kind, caption, mediaPath, original]);
    const out = { ...rows[0], username: req.user.username };
    if (req.user.is_private && out.media_path) out.media_path = signedMediaUrl(out.media_path, req.user.id);
    res.status(201).json(out);
  }));

  const postOwner = async postId => {
    const { rows } = await pool.query(
      `SELECT p.user_id, p.media_path, u.is_private FROM posts p JOIN users u ON u.id=p.user_id WHERE p.id=$1`,
      [postId]);
    return rows[0] || null;
  };
  const notify = (userId, actorId, type, postId = null) => {
    if (!userId || userId === actorId) return Promise.resolve();
    return pool.query('INSERT INTO notifications(user_id,actor_id,type,post_id) VALUES($1,$2,$3,$4)', [userId, actorId, type, postId]);
  };

  app.post('/api/posts/:id/like', auth, writeLimiter, ah(async (req, res) => {
    const post = await postOwner(req.params.id);
    if (!post || !(await canViewUser(req.user.id, post.user_id))) return res.status(404).json({ error: 'not_found' });
    const r = await pool.query('INSERT INTO likes(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING post_id', [req.user.id, req.params.id]);
    if (r.rowCount) await notify(post.user_id, req.user.id, 'like', req.params.id);
    res.json({ liked: true });
  }));
  app.delete('/api/posts/:id/like', auth, writeLimiter, ah(async (req, res) => {
    const post = await postOwner(req.params.id);
    await pool.query('DELETE FROM likes WHERE user_id=$1 AND post_id=$2', [req.user.id, req.params.id]);
    if (post) {
      await pool.query("DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type='like' AND post_id=$3",
        [post.user_id, req.user.id, req.params.id]);
    }
    res.json({ liked: false });
  }));

  app.post('/api/posts/:id/save', auth, writeLimiter, ah(async (req, res) => {
    const post = await postOwner(req.params.id);
    if (!post || !(await canViewUser(req.user.id, post.user_id))) return res.status(404).json({ error: 'not_found' });
    await pool.query('INSERT INTO saves(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, req.params.id]);
    res.json({ saved: true });
  }));
  app.delete('/api/posts/:id/save', auth, writeLimiter, ah(async (req, res) => {
    await pool.query('DELETE FROM saves WHERE user_id=$1 AND post_id=$2', [req.user.id, req.params.id]);
    res.json({ saved: false });
  }));

  app.get('/api/posts/:id/comments', ah(async (req, res) => {
    const post = await postOwner(req.params.id);
    if (!post) return res.status(404).json({ error: 'not_found' });
    const viewer = await optionalUser(req);
    if (!(await canViewUser(viewer ? viewer.id : null, post.user_id))) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query(
      `SELECT c.id,c.body,c.parent_id,c.created_at,c.user_id,u.username,u.display_name,u.avatar_url
       FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=$1 ORDER BY c.created_at ASC LIMIT 200`,
      [req.params.id]);
    res.json(rows);
  }));
  app.post('/api/posts/:id/comments', auth, writeLimiter, ah(async (req, res) => {
    const body = str((req.body || {}).body).trim();
    if (!body || body.length > 1000) return res.status(400).json({ error: 'invalid comment' });
    const post = await postOwner(req.params.id);
    if (!post || !(await canViewUser(req.user.id, post.user_id))) return res.status(404).json({ error: 'not_found' });
    let parentId = null;
    if (req.body.parent_id !== undefined && req.body.parent_id !== null) {
      const pid = int(req.body.parent_id, -1);
      const p = await pool.query('SELECT id FROM comments WHERE id=$1 AND post_id=$2', [pid, req.params.id]);
      if (!p.rows[0]) return res.status(400).json({ error: 'invalid parent_id' });
      parentId = pid;
    }
    const { rows } = await pool.query(
      'INSERT INTO comments(user_id,post_id,body,parent_id) VALUES($1,$2,$3,$4) RETURNING *',
      [req.user.id, req.params.id, body, parentId]);
    await notify(post.user_id, req.user.id, 'comment', req.params.id);
    res.status(201).json({ ...rows[0], username: req.user.username });
  }));

  app.patch('/api/posts/:id', auth, ah(async (req, res) => {
    const caption = str((req.body || {}).caption).slice(0, 2000);
    const { rows } = await pool.query(
      'UPDATE posts SET caption=$3 WHERE id=$1 AND user_id=$2 RETURNING *', [req.params.id, req.user.id, caption]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json(rows[0]);
  }));
  app.delete('/api/posts/:id', auth, ah(async (req, res) => {
    const { rows } = await pool.query('DELETE FROM posts WHERE id=$1 AND user_id=$2 RETURNING media_path', [req.params.id, req.user.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    if (rows[0].media_path && storage.driver === 'db') {
      await pool.query(
        `DELETE FROM media_files WHERE name=$1
         AND NOT EXISTS(SELECT 1 FROM posts WHERE media_path=$2)
         AND NOT EXISTS(SELECT 1 FROM stories WHERE media_path=$2)`,
        [rows[0].media_path.replace(/^\/media\//, ''), rows[0].media_path]);
    }
    res.json({ deleted: true });
  }));

  // ---- follows (public accounts follow immediately; private accounts require approval) ----
  app.post('/api/users/:id/follow', auth, writeLimiter, ah(async (req, res) => {
    const target = int(req.params.id, -1);
    if (target <= 0) return res.status(404).json({ error: 'not_found' });
    if (target === req.user.id) return res.status(400).json({ error: 'cannot follow yourself' });
    const t = await pool.query('SELECT id, is_private FROM users WHERE id=$1', [target]);
    if (!t.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (t.rows[0].is_private === true) {
      const existing = await pool.query(
        'SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2', [req.user.id, target]);
      if (existing.rows[0]) return res.json({ following: true, requested: false });
      const r = await pool.query(
        'INSERT INTO follow_requests(requester_id,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING requester_id',
        [req.user.id, target]);
      if (r.rowCount) await notify(target, req.user.id, 'follow_request');
      return res.json({ following: false, requested: true });
    }
    await pool.query('DELETE FROM follow_requests WHERE requester_id=$1 AND target_id=$2', [req.user.id, target]);
    const r = await pool.query(
      'INSERT INTO follows(follower_id,following_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING following_id',
      [req.user.id, target]);
    if (r.rowCount) await notify(target, req.user.id, 'follow');
    res.json({ following: true, requested: false });
  }));
  app.delete('/api/users/:id/follow', auth, writeLimiter, ah(async (req, res) => {
    const target = int(req.params.id, -1);
    await pool.query('DELETE FROM follows WHERE follower_id=$1 AND following_id=$2', [req.user.id, target]);
    await pool.query('DELETE FROM follow_requests WHERE requester_id=$1 AND target_id=$2', [req.user.id, target]);
    await pool.query(
      "DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type IN ('follow','follow_request')",
      [target, req.user.id]);
    res.json({ following: false, requested: false });
  }));

  // ---- search ----
  app.get('/api/search', ah(async (req, res) => {
    const q = str(req.query.q).trim().slice(0, 50).replace(/[\\%_]/g, '\\$&');
    const viewer = await optionalUser(req);
    const viewerId = viewer ? viewer.id : null;
    const { rows } = await pool.query(
      `SELECT u.id,u.username,u.display_name,u.avatar_url,u.is_founder,u.is_private,
              ($2::int IS NOT NULL AND EXISTS(
                 SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id)) AS is_following,
              ($2::int IS NOT NULL AND EXISTS(
                 SELECT 1 FROM follow_requests r WHERE r.requester_id=$2 AND r.target_id=u.id)) AS follow_requested
       FROM users u
       WHERE u.username ILIKE $1 OR u.display_name ILIKE $1 ORDER BY u.id LIMIT 30`, ['%' + q + '%', viewerId]);
    res.json(rows.map(r => ({ ...r, is_private: r.is_private === true })));
  }));

  // ---- notifications ----
  app.get('/api/notifications', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT n.id,n.type,n.post_id,n.is_read,n.created_at,
              u.username AS actor_username, u.display_name AS actor_name, u.avatar_url
       FROM notifications n LEFT JOIN users u ON u.id=n.actor_id
       WHERE n.user_id=$1 ORDER BY n.created_at DESC LIMIT 50`, [req.user.id]);
    res.json(rows);
  }));

  // ---- stories ----
  app.get('/api/stories', ah(async (req, res) => {
    const me = await optionalUser(req);
    const meId = me ? me.id : null;
    const { rows } = await pool.query(
      `SELECT s.id,s.user_id,s.media_path,s.content_type,s.created_at,
              u.username,u.display_name,u.avatar_url,u.is_private,
              (CASE WHEN $1::int IS NULL THEN FALSE ELSE EXISTS(
                 SELECT 1 FROM story_views v WHERE v.story_id=s.id AND v.user_id=$1) END) AS viewed_by_me,
              (SELECT count(*)::int FROM story_views v WHERE v.story_id=s.id) AS views
       FROM stories s JOIN users u ON u.id=s.user_id
       WHERE s.created_at > now() - interval '24 hours'
         AND (u.is_private IS NOT TRUE OR u.id=$1 OR EXISTS(
              SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=u.id))
       ORDER BY s.created_at DESC LIMIT 100`, [meId]);
    res.json(rows.map(r => ({
      ...r,
      is_private: r.is_private === true,
      media_path: r.is_private === true && r.media_path ? signedMediaUrl(r.media_path, meId) : r.media_path,
    })));
  }));
  app.post('/api/stories', auth, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const media = await saveUploadedMedia(req.file, req.user.id);
    const id = 's' + Date.now() + Math.random().toString(36).slice(2, 5);
    const { rows } = await pool.query(
      'INSERT INTO stories(id,user_id,media_path,content_type) VALUES($1,$2,$3,$4) RETURNING *',
      [id, req.user.id, media.path, media.contentType]);
    const out = { ...rows[0], username: req.user.username };
    if (req.user.is_private && out.media_path) out.media_path = signedMediaUrl(out.media_path, req.user.id);
    res.status(201).json(out);
  }));
  app.post('/api/stories/:id/view', auth, ah(async (req, res) => {
    const st = await pool.query(
      "SELECT s.id, s.user_id FROM stories s WHERE s.id=$1 AND s.created_at > now() - interval '24 hours'", [req.params.id]);
    if (!st.rows[0] || !(await canViewUser(req.user.id, st.rows[0].user_id))) {
      return res.status(404).json({ error: 'not_found' });
    }
    await pool.query('INSERT INTO story_views(story_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.id, req.user.id]);
    const { rows } = await pool.query('SELECT count(*)::int AS views FROM story_views WHERE story_id=$1', [req.params.id]);
    res.json({ ok: true, views: rows[0].views });
  }));

  // ---- messages ----
  app.get('/api/messages', auth, ah(async (req, res) => {
    if (req.query.with !== undefined) {
      const other = int(req.query.with, -1);
      if (other <= 0) return res.status(400).json({ error: 'invalid with' });
      const { rows } = await pool.query(
        `SELECT m.id,m.from_id,m.to_id,m.body,m.created_at,u.username
         FROM messages m JOIN users u ON u.id=m.from_id
         WHERE (m.from_id=$1 AND m.to_id=$2) OR (m.from_id=$2 AND m.to_id=$1)
         ORDER BY m.created_at ASC LIMIT 200`, [req.user.id, other]);
      return res.json(rows);
    }
    const { rows } = await pool.query(
      `SELECT m.id,m.from_id,m.to_id,m.body,m.created_at,u.username
       FROM messages m JOIN users u ON u.id=m.from_id
       WHERE m.from_id=$1 OR m.to_id=$1 ORDER BY m.created_at DESC LIMIT 100`, [req.user.id]);
    res.json(rows);
  }));
  app.get('/api/messages/threads', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `WITH mine AS (
         SELECT m.*, CASE WHEN m.from_id=$1 THEN m.to_id ELSE m.from_id END AS other_id
         FROM messages m WHERE m.from_id=$1 OR m.to_id=$1
       ), latest AS (
         SELECT DISTINCT ON (other_id) other_id, body, created_at, from_id FROM mine
         ORDER BY other_id, created_at DESC
       )
       SELECT u.id,u.username,u.display_name,u.avatar_url,
              l.body AS last_body, l.created_at AS last_at, (l.from_id=$1) AS last_from_me
       FROM latest l JOIN users u ON u.id=l.other_id
       ORDER BY l.created_at DESC LIMIT 100`, [req.user.id]);
    res.json(rows);
  }));
  app.post('/api/messages', auth, writeLimiter, upload.none(), ah(async (req, res) => {
    const b = req.body || {};
    const toId = int(b.to_id, -1);
    const body = str(b.body).trim();
    if (toId <= 0) return res.status(400).json({ error: 'invalid to_id' });
    if (!body || body.length > 2000) return res.status(400).json({ error: 'invalid message' });
    const t = await pool.query('SELECT id FROM users WHERE id=$1', [toId]);
    if (!t.rows[0]) return res.status(404).json({ error: 'not_found' });
    const id = 'm' + Date.now() + Math.random().toString(36).slice(2, 5);
    const { rows } = await pool.query(
      'INSERT INTO messages(id,from_id,to_id,body) VALUES($1,$2,$3,$4) RETURNING *', [id, req.user.id, toId, body]);
    await notify(toId, req.user.id, 'message');
    res.status(201).json(rows[0]);
  }));

  // ---- static frontend ----
  app.use(express.static(PUBLIC_DIR, { etag: true, maxAge: 0 }));

  // ---- 404 ----
  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/media/')) return res.status(404).json({ error: 'not_found' });
    res.status(404).type('text/plain').send('Not Found');
  });

  // ---- central error handler: never leak stack traces or filesystem paths ----
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    removeTempUpload(req.file);
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    if (err && err.name === 'MulterError') {
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
        .json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'upload_error' });
    }
    if (err && err.status && err.status < 500 && err.expose) return res.status(err.status).json({ error: 'bad_request' });
    console.error('[error]', req.method, req.path, err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'internal_error' });
  });

  return { app, pool, storage, config: { maxUploadMB, maxUploadBytes, mediaTtlSec: MEDIA_URL_TTL, tmpUploadDir } };
}

async function main() {
  const ctx = await createApp(process.env);
  const port = Number(process.env.PORT || 3000);
  ctx.app.listen(port, () => console.log('Wisal backend on', port, '| storage:', ctx.storage.driver));
}
if (require.main === module) main().catch(e => { console.error('fatal:', e.message); process.exit(1); });

module.exports = { createApp, migrateLocalUploads, parseRange, resolveMaxUploadMB };
