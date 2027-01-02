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
const zlib = require('zlib');
const { Pool } = require('pg');
const { rateLimit } = require('express-rate-limit');
const {
  createStorage, detectMediaType, mp4DurationSeconds, mimeFromName, isValidMediaName, newMediaName, EXT_BY_MIME,
} = require('./storage');
const { createAdmin, loadSettings } = require('./admin');
const { createModeration } = require('./moderation-service');
const { createChatPrefs } = require('./chat-prefs');
const { createImportHub } = require('./import-hub');
const { createRealtime } = require('./realtime');
const mediaAccess = require('./media-access');
const { createB2 } = require('./b2');
const { logEvent, safeError, createLogger } = require('./logging');
const { createChatV2 } = require('./chat-v2');
const { createSocialExtras, parseStoryAudience, saveStoryAudience } = require('./social-extras');
const http = require('http');
const { createSelfHeal } = require('./selfheal');
const { createTranslator, cleanupCache } = require('./translate');
const { createCoordination } = require('./coordination');
const crypto = require('crypto');
const modEngine = require('./moderation');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
// Build identity used to version static assets and the service worker. A deployment never mixes old and new
// front-end files: HTML is network-first and every asset URL carries this value.
function computeBuildVersion(env) {
  const explicit = env.APP_VERSION || env.RENDER_GIT_COMMIT || env.GIT_COMMIT;
  if (explicit) return String(explicit).trim().slice(0, 16).replace(/[^A-Za-z0-9_.-]/g, '') || 'dev';
  const h = crypto.createHash('sha256');
  for (const f of ['index.html', 'styles.css', 'i18n.js', 'app.js', 'sw.js', 'admin/index.html', 'admin/admin.css', 'admin/admin.js', 'admin/admin-i18n.js']) {
    try { h.update(fs.readFileSync(path.join(PUBLIC_DIR, f))); } catch (e) { /* optional file */ }
  }
  return h.digest('hex').slice(0, 10);
}

const USERNAME_RE = /^[A-Za-z0-9_.\u0600-\u06FF ]{3,30}$/;
const POST_KINDS = ['photo', 'video', 'reel', 'text'];
const TEXT_POST_MAX = 300; // hard limit for text-only posts (enforced in API + UI counter)
const REEL_MIN_SECONDS = 7, REEL_MAX_SECONDS = 180, VIDEO_MAX_SECONDS = 900; // Reels 7s–3min · regular videos up to 15min
const AVATAR_RE = /^\/media\/[A-Za-z0-9_-]{8,80}(\.[A-Za-z0-9]{1,8})?$/;

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = v => (typeof v === 'string' ? v : '');
// Usernames are matched case-insensitively and tolerate common mobile-keyboard variants:
// Arabic-Indic/Persian digits, invisible bidi/zero-width marks and compatibility forms.
// Passwords are NEVER normalized — they are compared exactly as typed.
const USERNAME_DIGITS = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
const USERNAME_INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const normalizeUsername = v => str(v).normalize('NFKC')
  .replace(/[٠-٩۰-۹]/g, ch => String(USERNAME_DIGITS.indexOf(ch) % 10))
  .replace(USERNAME_INVISIBLE_RE, '')
  .trim();
// SQL expression used for the case-insensitive fallback; translate() handles legacy rows that stored
// Arabic-Indic/Persian digits before registration normalized them.
const USERNAME_DIGITS_SQL = `translate(username, '${USERNAME_DIGITS}', '01234567890123456789')`;
const USERNAME_CI_MATCH_SQL = `(lower(username)=$1 OR lower(${USERNAME_DIGITS_SQL})=$1)`;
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

function makeLimiter({ windowMs, limit, skipSuccessfulRequests = false, store }) {
  return rateLimit({
    windowMs, limit, skipSuccessfulRequests,
    // S2: store is only supplied when shared state is enabled (SHARED_STATE_DRIVER=pg). Otherwise
    // express-rate-limit keeps its built-in per-process MemoryStore (unchanged behaviour).
    ...(store ? { store } : {}),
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
  // Media URLs: public media stays open; private media gets short-lived HMAC signatures.
  const MEDIA_SIGN_SECRET = env.MEDIA_SIGN_SECRET || JWT_SECRET;
  const MEDIA_URL_TTL = Math.max(1, Number(env.MEDIA_URL_TTL_SEC || 900));
  const signMediaPath = p => mediaAccess.signedMediaPath(p, { secret: MEDIA_SIGN_SECRET, ttlSec: MEDIA_URL_TTL });
  // Public media (CDN) base URL (A7): optional, applied to public media URLs only. Private/signed media
  // URLs always stay on the API origin (and never go through a shared CDN cache).
  const MEDIA_PUBLIC_BASE = String(env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const mediaUrlFor = (p, isPrivate = false) => {
    if (!p) return null;
    if (isPrivate) return signMediaPath(p);
    if (MEDIA_PUBLIC_BASE && String(p).startsWith('/media/')) return MEDIA_PUBLIC_BASE + p;
    return p;
  };
  const uploadDir = path.resolve(env.UPLOAD_DIR || 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  // Pool tuning (A9): every app instance opens up to DB_POOL_MAX connections, so with N instances the
  // total (N x DB_POOL_MAX) must stay under the database plan's connection limit. DB_POOL_MIN keeps a few
  // warm connections so the first requests after idle do not pay the connect cost.
  const envNum = (v, dflt, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(Math.max(Math.floor(n), min), max) : dflt; };
  // Wave4: a stuck query must not hold a pool client forever — safe default 15s, still overridable
  // (0 disables, as before). The local bench cluster sets 5000 explicitly. An empty/whitespace value
  // ("DB_STATEMENT_TIMEOUT_MS=" with nothing after it) is treated as unset, not as 0 (disabled).
  const stmtRaw = env.DB_STATEMENT_TIMEOUT_MS;
  const stmtTimeoutMs = (stmtRaw === undefined || stmtRaw === null || String(stmtRaw).trim() === '')
    ? 15000 : envNum(stmtRaw, 15000, 0, 600000);
  // Wave1: optional application_name so pg_stat_activity can attribute connections to an instance
  // (DB_APP_NAME=socia-a / socia-b). Sanitised to a safe identifier.
  const dbAppName = String(env.DB_APP_NAME || '').trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60);
  const pgOptions = [];
  if (dbAppName) pgOptions.push('-c application_name=' + dbAppName);
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: envNum(env.DB_POOL_MAX, 10, 1, 200),
    min: envNum(env.DB_POOL_MIN, 0, 0, 50),
    idleTimeoutMillis: envNum(env.DB_IDLE_TIMEOUT_MS, 30000, 1000, 600000),
    connectionTimeoutMillis: envNum(env.DB_CONNECT_TIMEOUT_MS, 5000, 500, 60000),
    ...(pgOptions.length ? { options: pgOptions.join(' ') } : {}),
    // Neon pooled endpoints (PgBouncer) reject statement_timeout as a
    // startup parameter, so never pass it through Pool options. Apply
    // it with SET in onConnect instead, which pg-pool awaits before
    // handing the new client to any query. A failed SET only logs:
    // it must not stop the app booting on a pooled endpoint.
    ...(stmtTimeoutMs > 0 ? {
      onConnect: async client => {
        try { await client.query('SET statement_timeout = ' + stmtTimeoutMs); }
        catch (e) { logEvent('warn', 'db_statement_timeout_set_failed', { err: safeError(e) }); }
      },
    } : {}),
  });
  pool.on('error', e => logEvent('error', 'db_idle_client_error', { err: safeError(e) }));
  // Boot schema DDL is maintenance, not a request query: run it without the per-statement timeout so a
  // slow CREATE INDEX on a large existing database cannot fail startup, then restore the timeout on
  // the same client before returning it to the pool.
  if (stmtTimeoutMs > 0) {
    const c = await pool.connect();
    let resetErr = null;
    try {
      await c.query('SET statement_timeout = 0');
      await c.query(SCHEMA_SQL);
    } catch (e) { resetErr = e; throw e; }
    finally {
      if (!resetErr) { try { await c.query('SET statement_timeout = ' + stmtTimeoutMs); } catch (e) { resetErr = e; } }
      c.release(resetErr || undefined); // a client that could not restore the timeout is discarded, not pooled
    }
  } else {
    await pool.query(SCHEMA_SQL);
  }
  // S2: optional shared coordination (rate-limit store + leader locks) over the existing pg pool.
  // Defaults to SHARED_STATE_DRIVER=memory (nothing shared); a failing adapter falls back locally.
  const coordination = createCoordination({ pool, env, log: console });
  const moderation = createModeration({ pool, env, log: console });
  const admin = createAdmin({ pool, env, jwtSecret: JWT_SECRET, log: console, moderation });
  await admin.bootstrapOwner();

  const storage = createStorage({ pool, uploadDir, env });
  await migrateLocalUploads({ storage, uploadDir });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Number(env.MAX_UPLOAD_MB || 200) * 1024 * 1024, files: 1, fields: 10 },
  });

  const APP_VERSION = computeBuildVersion(env);
  const startedAt = Date.now();
  const renderTemplate = rel => {
    try { return fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8').replace(/__ASSET_V__/g, APP_VERSION); }
    catch (e) { return null; }
  };
  const HTML_TPL = { app: renderTemplate('index.html'), admin: renderTemplate('admin/index.html'), sw: renderTemplate('sw.js') };
  // Self-healing & autonomous monitoring engine (metrics, incidents, guarded repairs, alerts).
  const selfheal = createSelfHeal({
    pool, env, log: console, version: APP_VERSION,
    leader: coordination.leader('selfheal', { ttlMs: env.SELFHEAL_LEADER_TTL_MS ? Math.max(1000, Number(env.SELFHEAL_LEADER_TTL_MS) || 30000) : Math.max(3 * Number(env.SELFHEAL_INTERVAL_MS || 15000), 30000) }),
  });

  const app = express();
  app.disable('x-powered-by');
  app.locals.selfheal = selfheal;
  app.use(selfheal.middleware());
  app.set('trust proxy', env.TRUST_PROXY === undefined ? 1 : Number(env.TRUST_PROXY));

  // ---- response compression (brotli/gzip, built-in zlib — no extra dependency) ----
  // Streams pass through untouched (video/range requests); only compressible text-like bodies >= 1KB are buffered.
  app.use((req, res, next) => {
    const ae = String(req.headers['accept-encoding'] || '');
    const useBr = /\bbr\b/.test(ae); const useGzip = /\bgzip\b/.test(ae);
    if (req.method === 'HEAD' || (!useBr && !useGzip)) return next();
    const origWrite = res.write.bind(res); const origEnd = res.end.bind(res);
    let mode = 'undecided'; const chunks = [];
    const compressible = () => {
      const ct = String(res.getHeader('Content-Type') || '');
      if (!/^(text\/|application\/(json|javascript|manifest\+json|xml)|image\/svg)/i.test(ct)) return false;
      if (String(res.getHeader('Cache-Control') || '').includes('no-transform')) return false;
      if (res.getHeader('Content-Encoding')) return false;
      return true;
    };
    const passthrough = () => { res.write = origWrite; res.end = origEnd; };
    res.write = function (chunk, enc, cb) {
      if (mode === 'undecided') {
        if (!compressible()) { passthrough(); return origWrite(chunk, enc, cb); }
        mode = 'buffer';
      }
      if (mode === 'buffer') {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8'));
        if (typeof enc === 'function') enc(); else if (typeof cb === 'function') cb();
        return true;
      }
      return origWrite(chunk, enc, cb);
    };
    res.end = function (chunk, enc, cb) {
      if (typeof chunk === 'function') { cb = chunk; chunk = undefined; }
      if (mode === 'undecided') {
        if (!compressible()) { passthrough(); return origEnd(chunk, enc, cb); }
        mode = 'buffer';
      }
      if (mode !== 'buffer') return origEnd(chunk, enc, cb);
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8'));
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      const status = res.statusCode;
      if (status < 200 || status === 204 || status === 304 || buf.length < 1024) {
        passthrough(); if (typeof cb === 'function') res.once('finish', cb);
        return origEnd(buf);
      }
      let out;
      try {
        out = useBr
          ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } })
          : zlib.gzipSync(buf, { level: 6 });
      } catch (e) { passthrough(); return origEnd(buf); }
      res.setHeader('Content-Encoding', useBr ? 'br' : 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.removeHeader('Content-Length');
      res.setHeader('Content-Length', String(out.length));
      passthrough(); if (typeof cb === 'function') res.once('finish', cb);
      return origEnd(out);
    };
    next();
  });

  // ---- security headers ----
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        // Scripts are external files only: no inline scripts and no inline event handlers.
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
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
  // L4: the app only needs camera/microphone for same-origin calls and voice notes.
  app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=()');
    next();
  });

  // ---- CORS: same-origin always allowed, cross-origin only for configured origins ----
  const allowedOrigins = String(env.APP_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  app.use('/api', cors({
    origin(origin, cb) { cb(null, !origin || allowedOrigins.includes(origin)); },
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  }));

  // API responses (sessions, private messages, notifications) must never be cached by browsers or proxies.
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('Pragma', 'no-cache'); next(); });
  // The admin panel is not linked anywhere in the public app and must not be indexed by search engines.
  app.use('/admin', (req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow, noarchive'); next(); });

  app.use(express.json({ limit: '1mb' }));

  // ---- rate limits ----
  // Baseline API limit (all /api routes), then stricter limits on public read routes and auth/write routes.
  const apiWinMs = Number(env.RATE_LIMIT_API_WINDOW_MS || 5 * 60 * 1000);
  const publicWinMs = Number(env.RATE_LIMIT_PUBLIC_WINDOW_MS || 60 * 1000);
  const loginWinMs = Number(env.RATE_LIMIT_AUTH_WINDOW_MS || 15 * 60 * 1000);
  const registerWinMs = Number(env.RATE_LIMIT_AUTH_WINDOW_MS || 60 * 60 * 1000);
  const writeWinMs = 60 * 1000;
  const apiLimiter = makeLimiter({ windowMs: apiWinMs, limit: Number(env.RATE_LIMIT_API || 600), store: coordination.rateLimitStore('api', apiWinMs) });
  // Public (anonymous-friendly) read routes: feed, stories, search, profiles, comments list.
  // Per-IP, so it also throttles scraping/enumeration without affecting signed-in writes.
  const publicLimiter = makeLimiter({ windowMs: publicWinMs, limit: Number(env.RATE_LIMIT_PUBLIC || 240), store: coordination.rateLimitStore('public', publicWinMs) });
  const loginLimiter = makeLimiter({
    windowMs: loginWinMs,
    limit: Number(env.RATE_LIMIT_LOGIN || 10), skipSuccessfulRequests: true, store: coordination.rateLimitStore('login', loginWinMs),
  });
  const registerLimiter = makeLimiter({
    windowMs: registerWinMs,
    limit: Number(env.RATE_LIMIT_REGISTER || 10), store: coordination.rateLimitStore('register', registerWinMs),
  });
  const writeLimiter = makeLimiter({ windowMs: writeWinMs, limit: Number(env.RATE_LIMIT_WRITE || 60), store: coordination.rateLimitStore('write', writeWinMs) });
  // On-demand translation: a separate budget so translating a few comments never eats the write quota.
  const translateLimiter = makeLimiter({ windowMs: 60 * 1000, limit: Number(env.RATE_LIMIT_TRANSLATE || 30), store: coordination.rateLimitStore('translate', 60 * 1000) });
  app.use('/api', apiLimiter);

  // ---- auth helpers ----
  const sha256hex = v => crypto.createHash('sha256').update(String(v)).digest('hex');
  const JWT_EXPIRES_IN = env.JWT_EXPIRES_IN || '7d';
  const JWT_TTL_SEC = (() => {
    const v = JWT_EXPIRES_IN;
    if (typeof v === 'number') return Math.max(60, v);
    const m = /^(\d+)\s*([smhd])?$/.exec(String(v).trim());
    if (!m) return 7 * 24 * 3600;
    return Math.max(60, Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[m[2] || 's'] || 1));
  })();
  const signToken = (u, sid) => jwt.sign({ id: u.id, username: u.username, tv: Number(u.token_version || 0), sid }, JWT_SECRET, { algorithm: 'HS256', expiresIn: JWT_EXPIRES_IN });
  // Every login creates a server-side session row; the raw session id lives only in the JWT, the DB stores its hash.
  const createSession = async (u, req) => {
    const sid = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + JWT_TTL_SEC * 1000);
    await pool.query('INSERT INTO user_sessions(id,user_id,expires_at,user_agent,ip) VALUES($1,$2,$3,$4,$5)',
      [sha256hex(sid), u.id, expiresAt, str(req && req.headers && req.headers['user-agent']).slice(0, 300) || null, str(req && req.ip).slice(0, 64) || null]);
    return signToken(u, sid);
  };
  const sign = createSession;
  const bearer = req => str(req.headers.authorization).replace(/^Bearer\s+/i, '');
  const userFromReq = req => { try { return jwt.verify(bearer(req), JWT_SECRET, { algorithms: ['HS256'] }); } catch { return null; } };
  const loadSessionUser = async u => {
    if (!u || !u.id || !u.sid) return null;
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.moderation_status, u.suspended_until, u.token_version, u.is_private,
              s.id AS session_id, s.revoked_at, s.expires_at
         FROM users u LEFT JOIN user_sessions s ON s.id=$2 AND s.user_id=u.id
        WHERE u.id=$1`, [u.id, sha256hex(u.sid)]);
    return rows[0] || null;
  };
  const sessionActive = (u, row) => !!(u && row && u.sid && row.session_id && !row.revoked_at
    && new Date(row.expires_at) > new Date() && Number(u.tv || 0) === Number(row.token_version || 0));
  // Optional-auth helper for read routes: a logged-out / revoked token is treated as anonymous.
  const viewerFromReq = async req => {
    const u = userFromReq(req);
    if (!u || !u.id || !u.sid) return null;
    const row = await loadSessionUser(u);
    if (!sessionActive(u, row)) return null;
    if (row.moderation_status !== 'active') {
      const expiredSuspension = row.moderation_status === 'disabled' && row.suspended_until && new Date(row.suspended_until) <= new Date();
      if (!expiredSuspension) return null;
    }
    return { id: u.id, username: u.username };
  };
  const auth = (req, res, next) => {
    const u = userFromReq(req);
    if (!u || !u.id) return res.status(401).json({ error: 'unauthorized' });
    // Tokens from before server-side sessions (no sid) are never accepted on authenticated routes.
    if (!u.sid) return res.status(401).json({ error: 'session_revoked' });
    loadSessionUser(u).then(async row => {
      if (!row) return res.status(401).json({ error: 'unauthorized' });
      // Tokens issued before a password change / account deletion carry an older version and stop working.
      if (Number(u.tv || 0) !== Number(row.token_version || 0)) return res.status(401).json({ error: 'session_expired' });
      // Server-side logout revokes the session row immediately (and tokens without a session are rejected).
      if (!u.sid || !row.session_id || row.revoked_at || new Date(row.expires_at) <= new Date()) {
        return res.status(401).json({ error: 'session_revoked' });
      }
      req.user = { id: u.id, username: u.username, tv: u.tv, sid: u.sid };
      if (row.moderation_status !== 'active') {
        // Temporary suspensions expire on their own; bans never do.
        if (row.moderation_status === 'disabled' && row.suspended_until && new Date(row.suspended_until) <= new Date()) {
          await pool.query("UPDATE users SET moderation_status='active', moderation_reason=NULL, suspended_until=NULL WHERE id=$1 AND moderation_status='disabled' AND suspended_until IS NOT NULL AND suspended_until <= now()", [u.id]);
          await pool.query("UPDATE user_sanctions SET is_active=FALSE WHERE user_id=$1 AND type='suspension' AND is_active=TRUE AND expires_at IS NOT NULL AND expires_at <= now()", [u.id]);
          return next();
        }
        return res.status(403).json({ error: row.moderation_status === 'banned' ? 'account_banned' : 'account_disabled' });
      }
      next();
    }).catch(next);
  };
  // Signed-in users who are suspended/banned may still read their own moderation record and appeal.
  const authSoft = (req, res, next) => {
    const u = userFromReq(req);
    if (!u || !u.id) return res.status(401).json({ error: 'unauthorized' });
    if (!u.sid) return res.status(401).json({ error: 'session_revoked' });
    loadSessionUser(u).then(row => {
      if (!row) return res.status(401).json({ error: 'unauthorized' });
      if (Number(u.tv || 0) !== Number(row.token_version || 0)) return res.status(401).json({ error: 'session_expired' });
      if (!u.sid || !row.session_id || row.revoked_at || new Date(row.expires_at) <= new Date()) {
        return res.status(401).json({ error: 'session_revoked' });
      }
      req.user = { ...u, username: row.username, moderation_status: row.moderation_status };
      next();
    }).catch(next);
  };
  const featureGate = ah(async (req, res, next) => {
    const { rows } = await pool.query('SELECT restricted_until, restriction_reason FROM users WHERE id=$1', [req.user.id]);
    const r = rows[0];
    if (r && r.restricted_until && new Date(r.restricted_until) > new Date()) {
      return res.status(403).json({ error: 'feature_restricted', restricted_until: r.restricted_until, reason: r.restriction_reason || null });
    }
    next();
  });
  const reasonDetails = codes => (codes || []).map(code => ({ code, ...(modEngine.REASONS[code] || {}) }));
  const blockedBody = (result, extra = {}) => ({
    error: result.decision === 'rejected' ? 'moderation_rejected' : (result.decision === 'needs_edit' ? 'moderation_needs_edit' : 'moderation_review'),
    decision: result.decision, severity: result.severity, categories: result.categories,
    reasons: result.reasons, reasons_detail: reasonDetails(result.reasons),
    matched: (result.matched || []).map(m => ({ cat: m.cat, sev: m.sev, count: m.count })), ...extra,
  });
  const moderationView = result => ({
    decision: result.decision, severity: result.severity, categories: result.categories,
    reasons: result.reasons, reasons_detail: reasonDetails(result.reasons),
  });
  const pub = u => ({
    id: u.id, username: u.username, display_name: u.display_name, avatar_url: u.avatar_url,
    cover_url: u.cover_url || null,
    bio: u.bio, is_founder: u.is_founder, is_private: u.is_private,
  });
  // NOTE: users have no email/phone columns at all, and password_hash / token_version are never included in API output.
  const isBlockedBetween = async (a, b) => {
    if (!a || !b || a === b) return false;
    const r = await pool.query(
      'SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1) LIMIT 1', [a, b]);
    return !!r.rows[0];
  };

  async function saveUploadedMedia(file, userId, { imagesOnly = false, context = 'post' } = {}) {
    if (!file || !file.buffer) throw new HttpError(400, 'media_required');
    const ct = detectMediaType(file.buffer);
    if (!ct || (imagesOnly && !ct.startsWith('image/'))) throw new HttpError(415, 'unsupported_media_type');
    const name = newMediaName();
    await storage.save(name, file.buffer, ct, userId);
    await pool.query(
      `INSERT INTO media_access(name, owner_id, context) VALUES($1,$2,$3)
       ON CONFLICT(name) DO UPDATE SET owner_id=EXCLUDED.owner_id, context=EXCLUDED.context`,
      [name, userId || null, context]);
    return { name, contentType: ct, path: '/media/' + name, ext: EXT_BY_MIME[ct] || 'bin' };
  }
  const saveImage = async (file, userId, opts = {}) => {
    if (opts.maxBytes && file && file.buffer && file.buffer.length > opts.maxBytes) throw new HttpError(413, 'file_too_large');
    return saveUploadedMedia(file, userId, { imagesOnly: opts.imagesOnly !== false, context: opts.context || 'icon' });
  };
  // Chat attachments: image / video / audio (incl. MediaRecorder webm) / generic file. Magic bytes decide the
  // real type; generic files are stored as application/octet-stream so they can never run in the browser.
  const CHAT_MEDIA_MAX = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024, audio: 15 * 1024 * 1024, file: 25 * 1024 * 1024 };
  const saveChatMedia = async (file, userId, { kindHint = '', duration = 0, name = '' } = {}) => {
    if (!file || !file.buffer) throw new HttpError(400, 'media_required');
    const buf = file.buffer;
    const det = detectMediaType(buf);
    const declaredMime = String(file.mimetype || '').toLowerCase();
    const hint = String(kindHint || '').toLowerCase();
    let kind = null, mime = null;
    if (det && det.startsWith('image/')) { kind = 'image'; mime = det; }
    else if (det && det.startsWith('video/')) {
      if (hint === 'audio' || /^audio\//.test(declaredMime)) {
        kind = 'audio';
        mime = /^audio\/(webm|ogg|mp4|mpeg)$/.test(declaredMime) ? declaredMime : 'audio/webm';
      } else { kind = 'video'; mime = det; }
    } else if (det && det.startsWith('audio/')) { kind = 'audio'; mime = det; }
    else if (hint === 'audio' && /^audio\/(webm|ogg|mp4|mpeg|wav)$/.test(declaredMime) && declaredMime !== 'audio/mp4' ) { kind = 'audio'; mime = declaredMime; }
    else {
      if (hint === 'image' || hint === 'video' || hint === 'audio' || /^(image|audio)\//.test(declaredMime) || (hint !== 'file' && /^video\//.test(declaredMime))) throw new HttpError(415, 'unsupported_media_type');
      kind = 'file'; mime = 'application/octet-stream';
    }
    if (buf.length > CHAT_MEDIA_MAX[kind]) throw new HttpError(413, 'file_too_large');
    const clean = cleanOriginal(name || file.originalname || '').trim().slice(0, 180) || (kind + '.' + (EXT_BY_MIME[mime] || 'bin'));
    const mediaName = newMediaName();
    await storage.save(mediaName, buf, mime, userId);
    await pool.query(
      `INSERT INTO media_access(name, owner_id, context) VALUES($1,$2,'chat')
       ON CONFLICT(name) DO UPDATE SET owner_id=EXCLUDED.owner_id, context=EXCLUDED.context`,
      [mediaName, userId || null]);
    return {
      kind, media_path: '/media/' + mediaName, media_mime: mime, media_name: clean, media_size: buf.length,
      duration_seconds: Math.max(0, Math.min(3600, Math.round(Number(duration) || 0))),
    };
  };
  const cleanOriginal = s => str(s).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);
  const maskMsg = r => {
    if (!r) return r;
    if (r.deleted_at) {
      return { ...r, body: '', media_path: null, media_url: null, media_mime: null, media_name: null, media_size: null, duration_seconds: null, kind: 'deleted' };
    }
    if (r.media_path) return { ...r, media_url: signMediaPath(r.media_path) };
    return r;
  };

  // ---- external monitor heartbeat (token-protected; independent 24/7 probe) ----
  app.post('/api/external-monitor/heartbeat', async (req, res) => {
    const engine = app.locals.selfheal;
    if (!engine) return res.status(503).json({ ok: false, error: 'monitoring_unavailable' });
    const token = req.get('x-monitor-token') || '';
    try {
      const out = await engine.ingestExternalHeartbeat(token, req.body || {});
      if (!out.ok) return res.status(out.status || 403).json({ ok: false, error: out.error });
      res.json({ ok: true, received_at: out.received_at });
    } catch (e) { res.status(500).json({ ok: false, error: 'heartbeat_failed' }); }
  });

  // ---- health ----
  app.get('/health', ah(async (req, res) => {
    try {
      await pool.query('select 1');
      res.set('Cache-Control', 'no-store');
      // Wave4: cheap local metrics for diagnosis (no new dependency, no timer): pool saturation and
      // resident memory. Event-loop lag / GC still need a dedicated probe (see the capacity report).
      res.json({
        ok: true, service: 'socia-backend', version: APP_VERSION, uptime_s: Math.round((Date.now() - startedAt) / 1000),
        db_pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
        rss_mb: Math.round(process.memoryUsage().rss / 1048576),
      });
    } catch { res.status(500).json({ ok: false }); }
  }));

  // ---- auth ----
  app.post('/api/auth/register', registerLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const username = normalizeUsername(b.username);
    const password = str(b.password);
    const display_name = str(b.display_name).trim().slice(0, 60) || username;
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'invalid username' });
    if (password.length < 6 || password.length > 72) return res.status(400).json({ error: 'username/password required' });
    const unameCheck = modEngine.checkUsername(username);
    if (!unameCheck.ok) return res.status(400).json({ error: 'username_blocked', reason: unameCheck.reason, reasons: ['username_blocked'] });
    if (modEngine.evaluateText(display_name, { context: 'profile' }).decision !== 'accepted' && display_name !== username) {
      return res.status(422).json({ error: 'moderation_needs_edit', decision: 'needs_edit', reasons: ['profile_abuse'], reasons_detail: reasonDetails(['profile_abuse']) });
    }
    const settings = await loadSettings(pool);
    if (!settings.registration_open) return res.status(403).json({ error: 'registration_closed' });
    const hash = await bcrypt.hash(password, 12);
    const usernameKey = username.toLowerCase();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Serialize registrations that differ only by letter casing so one username maps to one account.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['username:' + usernameKey]);
      const dup = await client.query(`SELECT 1 FROM users WHERE ${USERNAME_CI_MATCH_SQL} LIMIT 1`, [usernameKey]);
      if (dup.rows[0]) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'username taken' }); }
      const { rows } = await client.query(
        'INSERT INTO users(username,display_name,password_hash,is_private) VALUES($1,$2,$3,$4) RETURNING *',
        [username, display_name, hash, !!settings.default_is_private]);
      await client.query('COMMIT');
      res.json({ token: await sign(rows[0], req), user: pub(rows[0]) });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* connection already closed */ }
      if (e.code === '23505') return res.status(409).json({ error: 'username taken' });
      throw e;
    } finally {
      client.release();
    }
  }));

  const DUMMY_HASH = bcrypt.hashSync('socia-dummy-password', 10);
  app.post('/api/auth/login', loginLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const username = normalizeUsername(b.username);
    const password = str(b.password); // exact bytes, never trimmed/lowercased
    // 1) Prefer an exact username match (keeps legacy accounts that differ only by case deterministic).
    let { rows: candidates } = await pool.query('SELECT * FROM users WHERE username=$1', [username]);
    // 2) Fall back to a case-insensitive match, also normalizing digits stored by older registrations.
    if (!candidates.length && username) {
      ({ rows: candidates } = await pool.query(
        `SELECT * FROM users WHERE ${USERNAME_CI_MATCH_SQL} ORDER BY id ASC`, [username.toLowerCase()]));
    }
    let user = null;
    if (candidates.length) {
      // If legacy data contains two usernames differing only by case, the password identifies the account.
      for (const c of candidates) {
        if (await bcrypt.compare(password, c.password_hash)) { user = c; break; }
      }
    } else {
      await bcrypt.compare(password, DUMMY_HASH); // constant-ish timing for unknown usernames
    }
    if (!user || user.is_system) return res.status(401).json({ error: 'invalid login' });
    if (user.moderation_status && user.moderation_status !== 'active') {
      return res.status(403).json({ error: user.moderation_status === 'banned' ? 'account_banned' : 'account_disabled' });
    }
    res.json({ token: await sign(user, req), user: pub(user) });
  }));
  // NOTE: the legacy password-less /api/auth/founder endpoint was removed on purpose (security fix).

  // Server-side logout: revokes the current session (or every session with all=true) immediately.
  app.post('/api/auth/logout', auth, ah(async (req, res) => {
    const b = req.body || {};
    const all = b.all === true || b.all === 'true' || b.all === 1 || b.all === '1' || req.query.all === 'true' || req.query.all === '1';
    let revoked;
    if (all) {
      const r = await pool.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [req.user.id]);
      revoked = r.rowCount;
    } else {
      const r = await pool.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL',
        [sha256hex(req.user.sid), req.user.id]);
      revoked = r.rowCount;
    }
    if (realtime) realtime.kickSession(req.user.id, all ? null : sha256hex(req.user.sid));
    res.json({ ok: true, revoked, all });
  }));

  // Sliding session refresh: extends the current session and returns a fresh token (same session id).
  app.post('/api/auth/refresh', auth, ah(async (req, res) => {
    const expiresAt = new Date(Date.now() + JWT_TTL_SEC * 1000);
    await pool.query('UPDATE user_sessions SET expires_at=$2, last_seen_at=now() WHERE id=$1 AND user_id=$3 AND revoked_at IS NULL',
      [sha256hex(req.user.sid), expiresAt, req.user.id]);
    const { rows } = await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    if (!rows[0]) return res.status(401).json({ error: 'unauthorized' });
    res.json({ ok: true, token: signToken(rows[0], req.user.sid), expires_at: expiresAt.toISOString() });
  }));

  // ---- me ----
  app.get('/api/me', auth, ah(async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    if (!rows[0]) return res.status(401).json({ error: 'unauthorized' });
    res.json(pub(rows[0]));
  }));

  app.patch('/api/me', auth, ah(async (req, res) => {
    const b = req.body || {};
    let display_name = null, bio = null, avatar_url = null, avatarUrlSet = false;
    if (b.display_name !== undefined) {
      display_name = str(b.display_name).trim().slice(0, 60);
      if (!display_name) return res.status(400).json({ error: 'invalid display_name' });
    }
    if (b.bio !== undefined) {
      bio = str(b.bio).slice(0, 300);
    }
    if (b.avatar_url !== undefined) {
      avatarUrlSet = true;
      if (b.avatar_url === null) avatar_url = null;
      else if (typeof b.avatar_url === 'string' && AVATAR_RE.test(b.avatar_url)) avatar_url = b.avatar_url;
      else return res.status(400).json({ error: 'invalid avatar_url' });
    }
    const profileText = [display_name || '', bio || ''].filter(Boolean).join('\n');
    if (profileText.trim()) {
      const pres = await moderation.evaluate({ text: profileText, context: 'profile' });
      if (pres.decision !== 'accepted') {
        const pitem = await moderation.recordItem({ contentType: 'profile', userId: req.user.id, username: req.user.username, text: profileText, payload: { display_name, bio }, result: pres, status: moderation.statusOf(pres.decision) });
        return res.status(422).json(blockedBody(pres, { item_id: pitem.id, appealable: pres.decision === 'rejected' || pres.decision === 'needs_edit' }));
      }
    }
    const { rows } = await pool.query(
      `UPDATE users SET display_name=COALESCE($2,display_name), bio=COALESCE($3,bio),
              avatar_url=CASE WHEN $5 THEN $4::text ELSE avatar_url END
       WHERE id=$1 RETURNING *`, [req.user.id, display_name, bio, avatar_url, avatarUrlSet]);
    if (!rows[0]) return res.status(401).json({ error: 'unauthorized' });
    res.json(pub(rows[0]));
  }));

  app.post('/api/me/avatar', auth, featureGate, writeLimiter, upload.single('media'), ah(async (req, res) => {
    if (!req.file || !req.file.buffer) throw new HttpError(400, 'media_required');
    const ct = detectMediaType(req.file.buffer);
    if (!ct || !ct.startsWith('image/')) throw new HttpError(415, 'unsupported_media_type');
    const mres = await moderation.evaluate({ text: '', context: 'profile', media: { buffer: req.file.buffer, contentType: ct } });
    if (mres.decision === 'rejected' || (mres.vision && mres.vision.scanned && mres.vision.flagged)) {
      const item = await moderation.recordItem({ contentType: 'profile', userId: req.user.id, username: req.user.username, mediaType: ct, result: mres, status: 'rejected' });
      return res.status(422).json(blockedBody({ ...mres, decision: 'rejected' }, { item_id: item.id, appealable: true }));
    }
    const media = await saveUploadedMedia(req.file, req.user.id, { imagesOnly: true, context: 'avatar' });
    const { rows } = await pool.query('UPDATE users SET avatar_url=$2 WHERE id=$1 RETURNING *', [req.user.id, media.path]);
    res.json(pub(rows[0]));
  }));

  app.get('/api/me/saves', auth, ah(async (req, res) => {
    // Saved-post ids are filtered with the same visibility rules as the feed: when an author goes
    // private (and the viewer is not an accepted follower) or blocks the viewer, the saved post
    // disappears from this list instead of leaking its existence/id.
    const { rows } = await pool.query(
      `SELECT s.post_id FROM saves s JOIN posts p ON p.id=s.post_id JOIN users u ON u.id=p.user_id
       WHERE s.user_id=$1 AND p.moderation_status='approved' AND u.moderation_status='active'
         AND (NOT u.is_private OR u.id=$1 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=u.id AND f.status='accepted'))
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))`, [req.user.id]);
    res.json(rows.map(r => r.post_id));
  }));

  app.patch('/api/me/settings', auth, ah(async (req, res) => {
    if (typeof (req.body || {}).is_private !== 'boolean') return res.status(400).json({ error: 'invalid settings' });
    const { rows } = await pool.query('UPDATE users SET is_private=$2 WHERE id=$1 RETURNING *', [req.user.id, req.body.is_private]);
    res.json(pub(rows[0]));
  }));

  // Change password: requires the current password, and revokes every other session (token_version bump).
  // The caller receives a fresh token so the current device stays signed in.
  app.patch('/api/me/password', auth, writeLimiter, ah(async (req, res) => {
    const cur = str((req.body || {}).current_password), next = str((req.body || {}).new_password);
    if (!cur || next.length < 8 || next.length > 72) return res.status(400).json({ error: 'invalid password' });
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
    if (!rows[0] || !(await bcrypt.compare(cur, rows[0].password_hash))) return res.status(403).json({ error: 'invalid_password' });
    const hash = await bcrypt.hash(next, 12);
    const upd = await pool.query('UPDATE users SET password_hash=$2, token_version=token_version+1 WHERE id=$1 RETURNING *', [req.user.id, hash]);
    await pool.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [req.user.id]);
    if (realtime) realtime.kickSession(req.user.id);
    res.json({ ok: true, token: await createSession(upd.rows[0], req) });
  }));

  // Self-service account deletion: password confirmation required. Removes the account, its posts, stories,
  // comments, likes, saves, follows, blocks, notifications, private messages and uploaded media.
  // Moderation records are kept for safety/audit but are detached from the account (user_id -> NULL).
  app.delete('/api/me', auth, writeLimiter, ah(async (req, res) => {
    const password = str((req.body || {}).password);
    if (!password) return res.status(400).json({ error: 'password_required' });
    const u = (await pool.query('SELECT id, username, password_hash FROM users WHERE id=$1', [req.user.id])).rows[0];
    if (!u) return res.status(401).json({ error: 'unauthorized' });
    if (!(await bcrypt.compare(password, u.password_hash))) return res.status(403).json({ error: 'invalid_password' });
    const media = (await pool.query(
      `SELECT media_path AS p FROM posts WHERE user_id=$1 AND media_path IS NOT NULL
       UNION SELECT avatar_url FROM users WHERE id=$1 AND avatar_url IS NOT NULL
       UNION SELECT media_path FROM stories WHERE user_id=$1 AND media_path IS NOT NULL`, [u.id]))
      .rows.map(r => String(r.p || '').replace(/^\/media\//, '')).filter(Boolean);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM stories WHERE user_id=$1', [u.id]);
      await client.query('DELETE FROM messages WHERE from_id=$1 OR to_id=$1', [u.id]);
      await client.query('DELETE FROM user_blocks WHERE blocker_id=$1 OR blocked_id=$1', [u.id]);
      await client.query("DELETE FROM follows WHERE follower_id=$1 OR following_id=$1", [u.id]);
      await client.query('DELETE FROM reports WHERE reporter_id=$1', [u.id]);
      await client.query('DELETE FROM saves WHERE user_id=$1', [u.id]);
      await client.query('DELETE FROM likes WHERE user_id=$1', [u.id]);
      await client.query('DELETE FROM users WHERE id=$1', [u.id]);
      if (media.length) {
        await client.query(
          `DELETE FROM media_files WHERE name = ANY($1::text[])
             AND NOT EXISTS(SELECT 1 FROM posts p WHERE p.media_path = '/media/' || media_files.name)
             AND NOT EXISTS(SELECT 1 FROM stories st WHERE st.media_path = '/media/' || media_files.name)`, [media]);
        await client.query('DELETE FROM media_access WHERE name = ANY($1::text[])', [media]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    if (realtime) realtime.kickSession(u.id);
    res.json({ deleted: true });
  }));

  app.get('/api/users/:username', publicLimiter, ah(async (req, res) => {
    const viewer = await viewerFromReq(req);
    const viewerId = viewer && viewer.id ? viewer.id : null;
    // One round-trip for the profile: row + block check (either direction hides the profile, no hint
    // which side blocked) + follow relation + privacy-gated counts and pinned ids. Private accounts
    // stay locked unless the viewer is the owner or an accepted follower.
    const { rows } = await pool.query(
      `WITH u AS (
         SELECT * FROM users WHERE username=$1 AND moderation_status='active'
       ), rel AS (
         SELECT
           EXISTS(SELECT 1 FROM follows f, u WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='accepted') AS is_following,
           EXISTS(SELECT 1 FROM follows f, u WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='pending') AS follow_pending,
           EXISTS(SELECT 1 FROM user_blocks b, u WHERE $2::int IS NOT NULL AND ((b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2))) AS blocked
       ), vis AS (
         SELECT rel.*, (NOT COALESCE(u.is_private, FALSE) OR ($2::int IS NOT NULL AND ($2::int = u.id OR rel.is_following))) AS can_see
         FROM u, rel
       )
       SELECT u.*, v.blocked, v.is_following, v.follow_pending, v.can_see,
              CASE WHEN v.can_see THEN (SELECT count(*)::int FROM posts p WHERE p.user_id=u.id AND p.moderation_status='approved') ELSE 0 END AS posts_count,
              (SELECT count(*)::int FROM follows f WHERE f.following_id=u.id AND f.status='accepted') AS followers_count,
              (SELECT count(*)::int FROM follows f WHERE f.follower_id=u.id AND f.status='accepted') AS following_count,
              CASE WHEN v.can_see THEN COALESCE((SELECT array_agg(x.id ORDER BY x.pinned_at DESC) FROM (
                  SELECT p.id, p.pinned_at FROM posts p WHERE p.user_id=u.id AND p.moderation_status='approved' AND p.pinned_at IS NOT NULL
                  ORDER BY p.pinned_at DESC LIMIT 3) x), ARRAY[]::text[]) ELSE ARRAY[]::text[] END AS pinned_ids
       FROM u, vis v`, [req.params.username, viewerId]);
    const u = rows[0];
    if (!u || u.blocked) return res.status(404).json({ error: 'not_found' });
    const locked = !!u.is_private && !u.can_see;
    res.json({
      ...pub(u),
      locked,
      is_following: !!u.is_following,
      follow_pending: !!u.follow_pending,
      posts: locked ? 0 : u.posts_count,
      followers: u.followers_count,
      following: u.following_count,
      // Pinned posts (max 3 by API): only approved ones, never leaked for a locked profile.
      pinned: locked ? [] : (u.pinned_ids || []),
    });
  }));
  // Followers / following lists (accepted follows only). Private accounts show the list only to the
  // owner and accepted followers, mirroring the profile lock. Blocks hide people in both directions.
  async function socialList(req, res, kind) {
    const uname = str(req.params.username).trim();
    const urow = (await pool.query("SELECT id, is_private FROM users WHERE username=$1 AND moderation_status='active'", [uname])).rows[0];
    if (!urow) return res.status(404).json({ error: 'not_found' });
    const viewer = await viewerFromReq(req);
    const viewerId = viewer && viewer.id ? viewer.id : null;
    if (viewerId && await isBlockedBetween(viewerId, urow.id)) return res.status(404).json({ error: 'not_found' });
    const accepted = viewerId && viewerId !== urow.id &&
      (await pool.query("SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2 AND status='accepted'", [viewerId, urow.id])).rowCount > 0;
    if (urow.is_private && !(viewerId === urow.id || accepted)) return res.json([]);
    const col = kind === 'followers' ? 'follower_id' : 'following_id';
    const match = kind === 'followers' ? 'f.following_id' : 'f.follower_id';
    const { rows } = await pool.query(
      `SELECT u.id,u.username,u.display_name,u.avatar_url,u.is_founder,u.is_private
       FROM follows f JOIN users u ON u.id=${col}
       WHERE ${match}=$1 AND f.status='accepted' AND u.moderation_status='active'
         AND ($2::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2)))
       ORDER BY u.id ASC LIMIT 100`, [urow.id, viewerId]);
    res.json(rows);
  }
  app.get('/api/users/:username/followers', publicLimiter, ah((req, res) => socialList(req, res, 'followers')));
  app.get('/api/users/:username/following', publicLimiter, ah((req, res) => socialList(req, res, 'following')));

  // State the client needs to paint Follow buttons correctly after a reload: every account the viewer
  // follows (accepted) plus outgoing requests still pending approval on private accounts.
  app.get('/api/me/following', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url, u.is_founder, u.is_private, f.status
       FROM follows f JOIN users u ON u.id=f.following_id
       WHERE f.follower_id=$1 AND f.status IN ('accepted','pending') AND u.moderation_status='active'
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
       ORDER BY u.id ASC LIMIT 500`, [req.user.id]);
    res.json(rows);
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

  // Resolve the signed-in user for media requests: valid JWT, matching token_version and active account.
  async function mediaViewerId(req) {
    const u = userFromReq(req);
    if (!u || !u.id || !u.sid) return null;
    const row = await loadSessionUser(u);
    if (!sessionActive(u, row)) return null;
    if (row.moderation_status !== 'active') {
      const expiredSuspension = row.moderation_status === 'disabled' && row.suspended_until && new Date(row.suspended_until) <= new Date();
      if (!expiredSuspension) return null;
    }
    return u.id;
  }

  app.get('/media/:file', ah(async (req, res) => {
    const name = req.params.file;
    if (!isValidMediaName(name)) return res.status(404).json({ error: 'not_found' });
    const meta = await mediaMeta(name);
    if (!meta || meta.size === null) return res.status(404).json({ error: 'not_found' });
    // Public media is served openly; private media needs a valid HMAC signature or an authorized session.
    const access = await mediaAccess.resolveMediaAccess(pool, name);
    const isPrivate = access.scope !== 'public';
    if (isPrivate) {
      let allowed = mediaAccess.verifyMediaSignature(name, req.query.e, req.query.s, { secret: MEDIA_SIGN_SECRET });
      if (!allowed) {
        const viewerId = await mediaViewerId(req);
        if (viewerId) allowed = await mediaAccess.canUserAccessMedia(pool, access, viewerId);
      }
      if (!allowed) return res.status(404).json({ error: 'not_found' });
    }
    res.set('Content-Type', meta.contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'");
    res.set('Cross-Origin-Resource-Policy', 'same-origin');
    if (isPrivate) {
      res.set('Cache-Control', 'private, max-age=120');
      res.set('Vary', 'Authorization');
    } else {
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    res.set('Accept-Ranges', 'bytes');
    const range = parseRange(req.headers.range, meta.size);
    if (range === 'invalid') { res.set('Content-Range', `bytes */${meta.size}`); return res.status(416).end(); }
    if (range) {
      const buf = await storage.readRange(name, range.start, range.end);
      if (!buf) return res.status(404).json({ error: 'not_found' });
      res.status(206);
      res.set('Content-Range', `bytes ${range.start}-${range.end}/${meta.size}`);
      res.set('Content-Length', String(buf.length));
      return res.end(buf);
    }
    const buf = await storage.readRange(name, 0, meta.size - 1);
    if (!buf) return res.status(404).json({ error: 'not_found' });
    res.set('Content-Length', String(buf.length));
    res.end(buf);
  }));

  // ---- posts ----
  // Feed: keyset pagination (created_at, id) with one round of aggregated counts per page.
  // `offset` is still accepted for older clients; `cursor` (opaque, returned in X-Next-Cursor) is preferred.
  app.get('/api/posts', publicLimiter, ah(async (req, res) => {
    const kind = POST_KINDS.includes(req.query.kind) ? req.query.kind : null;
    const limit = Math.min(Math.max(int(req.query.limit, 30), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const me = await viewerFromReq(req);
    const meId = me && me.id ? me.id : null;
    let curTs = null, curId = null, cursorMode = false;
    const rawCursor = str(req.query.cursor);
    if (rawCursor) {
      const i = rawCursor.lastIndexOf('|');
      const ts = i > 0 ? rawCursor.slice(0, i) : '', id = i > 0 ? rawCursor.slice(i + 1) : '';
      if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(ts) || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || isNaN(new Date(ts).getTime())) {
        return res.status(400).json({ error: 'invalid_cursor' });
      }
      curTs = ts; curId = id; cursorMode = true;
    }
    const probe = cursorMode || off === 0;
    const fetchLimit = probe ? limit + 1 : limit;
    const { rows } = await pool.query(
      `WITH page AS (
         SELECT p.id,p.user_id,p.kind,p.caption,p.media_path,p.original_filename,p.duration_seconds,p.created_at,
                p.view_count,p.pinned_at,
                to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_ts,
                p.source_name,p.source_author,p.source_url,p.embed_url,p.source_license,p.embed_only,p.category,
                u.username,u.display_name,u.avatar_url,u.is_system,u.is_private AS _author_private
         FROM posts p JOIN users u ON u.id=p.user_id
         WHERE ($1::text IS NULL OR p.kind=$1) AND p.moderation_status='approved' AND u.moderation_status='active'
           AND (NOT u.is_private OR ($4::int IS NOT NULL AND (u.id=$4 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$4 AND f.following_id=u.id AND f.status='accepted'))))
           AND ($4::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$4 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$4)))
           AND ($5::timestamptz IS NULL OR (p.created_at, p.id) < ($5::timestamptz, $6::text))
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT $2 OFFSET $3
       )
       SELECT pg.*,
              COALESCE(lk.n, 0)::int AS likes,
              COALESCE(cm.n, 0)::int AS comments,
              ($4::int IS NOT NULL AND lk.me IS TRUE) AS liked_by_me,
              ($4::int IS NOT NULL AND sv.present IS TRUE) AS saved_by_me
       FROM page pg
       CROSS JOIN LATERAL (SELECT count(*) AS n, bool_or(l.user_id = $4) AS me FROM likes l WHERE l.post_id = pg.id) lk
       CROSS JOIN LATERAL (SELECT count(*) AS n FROM comments c WHERE c.post_id = pg.id AND c.moderation_status = 'approved') cm
       LEFT JOIN LATERAL (SELECT true AS present FROM saves s WHERE s.post_id = pg.id AND s.user_id = $4 LIMIT 1) sv ON true
       ORDER BY pg.created_at DESC, pg.id DESC`,
      [kind, fetchLimit, off, meId, curTs, curId]);
    const hasMore = probe && rows.length > limit;
    const out = hasMore ? rows.slice(0, limit) : rows;
    if (hasMore) {
      const last = out[out.length - 1];
      res.set('X-Next-Cursor', `${last._cursor_ts}|${last.id}`);
    }
    res.set('X-Feed-Mode', cursorMode ? 'keyset' : 'offset');
    res.json(out.map(r => {
      const priv = !!r._author_private; delete r._author_private; delete r._cursor_ts;
      // L1: the uploader's original filename can contain personal data; it is only needed internally
      // (MIME fallback / admin view) and is not part of the public feed representation.
      delete r.original_filename;
      r.media_url = mediaUrlFor(r.media_path, priv);
      return r;
    }));
  }));

  app.post('/api/posts', auth, featureGate, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const b = req.body || {};
    // Text-only posts are capped at exactly 300 characters (images/videos keep the longer caption limit).
    const rawCaption = str(b.caption);
    if (!req.file && rawCaption.trim().length > TEXT_POST_MAX) return res.status(400).json({ error: 'text_too_long', max: TEXT_POST_MAX });
    let caption = rawCaption.slice(0, 2000);
    let id = str(b.id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) id = 'p' + Date.now() + Math.random().toString(36).slice(2, 6);
    let kind, original = null, mediaInput = null, detected = null;
    if (req.file) {
      if (!req.file.buffer) throw new HttpError(400, 'media_required');
      detected = detectMediaType(req.file.buffer);
      if (!detected) throw new HttpError(415, 'unsupported_media_type');
      mediaInput = { buffer: req.file.buffer, contentType: detected };
      original = cleanOriginal(req.file.originalname);
      kind = detected.startsWith('image/') ? 'photo' : (b.kind === 'reel' ? 'reel' : 'video');
      // Duration limits: enforced whenever the container duration can be read (MP4/MOV); WebM relies on the UI check.
      if (detected.startsWith('video/')) {
        const dur = mp4DurationSeconds(req.file.buffer);
        if (dur != null) {
          if (kind === 'reel' && (dur < REEL_MIN_SECONDS || dur > REEL_MAX_SECONDS)) {
            return res.status(400).json({ error: 'reel_duration_invalid', min: REEL_MIN_SECONDS, max: REEL_MAX_SECONDS, duration: Math.round(dur * 10) / 10 });
          }
          if (kind === 'video' && dur > VIDEO_MAX_SECONDS) {
            return res.status(400).json({ error: 'video_too_long', max: VIDEO_MAX_SECONDS, duration: Math.round(dur * 10) / 10 });
          }
        }
      }
    } else {
      if (!caption.trim()) return res.status(400).json({ error: 'caption or media required' });
      kind = 'text';
      caption = caption.trim(); // stored text-only caption never exceeds the 300-character limit (incl. surrounding spaces)
    }
    // Pre-publication moderation: violating content is never stored or published.
    const result = await moderation.evaluate({ text: caption, context: 'post', media: mediaInput });
    const payload = { id, kind, caption, original_filename: original };
    if (result.decision === 'rejected' || result.decision === 'needs_edit') {
      const item = await moderation.recordItem({
        contentType: 'post', userId: req.user.id, username: req.user.username, text: caption, payload,
        mediaType: detected, result, source: 'auto', status: moderation.statusOf(result.decision), published: false,
      });
      if (result.decision === 'rejected') await moderation.autoSanction({ userId: req.user.id, item, result });
      return res.status(422).json(blockedBody(result, { item_id: item.id, appealable: true }));
    }
    let mediaPath = null;
    if (req.file) {
      const media = await saveUploadedMedia(req.file, req.user.id);
      mediaPath = media.path;
    }
    const status = result.decision === 'review' ? 'review' : 'approved';
    const { rows } = await pool.query(
      `INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename,moderation_status) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, req.user.id, kind, caption, mediaPath, original, status]);
    const item = await moderation.recordItem({
      contentType: 'post', contentId: rows[0].id, userId: req.user.id, username: req.user.username, text: caption, payload,
      mediaPath, mediaType: detected, result, source: 'auto', status, published: status === 'approved',
    });
    const authorPriv = !!(await pool.query('SELECT is_private FROM users WHERE id=$1', [req.user.id])).rows[0]?.is_private;
    const body = { ...rows[0], media_url: mediaUrlFor(mediaPath, authorPriv || status !== 'approved'), username: req.user.username, item_id: item.id };
    delete body.original_filename;
    if (status === 'review') {
      return res.status(202).json({ ...body, pending_review: true, moderation: moderationView(result) });
    }
    res.status(201).json(body);
  }));

  // Visible post = approved, active author, and (for private authors) viewed by the owner or an accepted follower;
  // blocked users never see or interact with each other's posts.
  const postOwner = async (postId, viewerId = null) => {
    const { rows } = await pool.query(
      `SELECT p.user_id, p.media_path FROM posts p JOIN users u ON u.id=p.user_id
       WHERE p.id=$1 AND p.moderation_status='approved' AND u.moderation_status='active'
         AND (NOT u.is_private OR ($2::int IS NOT NULL AND (u.id=$2 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='accepted'))))
         AND ($2::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2)))`,
      [postId, viewerId]);
    return rows[0] || null;
  };
  const notify = async (userId, actorId, type, postId = null) => {
    if (!userId || userId === actorId) return;
    const st = await loadSettings(pool);
    if (!st.notifications_enabled) return;
    const key = { like: 'notifications_likes', comment: 'notifications_comments', follow: 'notifications_follows', follow_request: 'notifications_follows', follow_accept: 'notifications_follows', message: 'notifications_messages' }[type];
    if (key && st[key] === false) return;
    // A recipient with a live socket already gets the message instantly; no need to pile up DB notifications.
    if (type === 'message' && realtime && (await realtime.isOnlineShared(userId))) return;
    const ins = await pool.query('INSERT INTO notifications(user_id,actor_id,type,post_id) VALUES($1,$2,$3,$4) RETURNING id, type, created_at', [userId, actorId, type, postId]);
    if (realtime) realtime.toUser(userId, 'notify', { id: ins.rows[0].id, type });
    return ins;
  };
  // Realtime engine (Socket.IO). attach(httpServer) is called by main() and by realtime tests.
  const realtime = createRealtime({ pool, env, jwtSecret: JWT_SECRET, log: console, notify: (u, a, t, pid) => notify(u, a, t, pid), presence: coordination.presence });
  selfheal.setRealtime(realtime);
  // On-demand translation (ar<->en). Disabled unless a real provider is configured; originals are never touched.
  const translator = createTranslator({ pool, env, log: console });

  app.post('/api/posts/:id/like', auth, writeLimiter, ah(async (req, res) => {
    const post = await postOwner(req.params.id, req.user.id);
    if (!post) return res.status(404).json({ error: 'not_found' });
    const r = await pool.query('INSERT INTO likes(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING post_id', [req.user.id, req.params.id]);
    if (r.rowCount) await notify(post.user_id, req.user.id, 'like', req.params.id);
    // The authoritative count lets the client reconcile its optimistic update without a reload.
    const likes = (await pool.query('SELECT count(*)::int AS n FROM likes WHERE post_id=$1', [req.params.id])).rows[0].n;
    res.json({ liked: true, likes });
  }));
  app.delete('/api/posts/:id/like', auth, writeLimiter, ah(async (req, res) => {
    const post = await postOwner(req.params.id, req.user.id);
    await pool.query('DELETE FROM likes WHERE user_id=$1 AND post_id=$2', [req.user.id, req.params.id]);
    if (post) {
      await pool.query("DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type='like' AND post_id=$3",
        [post.user_id, req.user.id, req.params.id]);
    }
    const likes = (await pool.query('SELECT count(*)::int AS n FROM likes WHERE post_id=$1', [req.params.id])).rows[0].n;
    res.json({ liked: false, likes });
  }));

  app.post('/api/posts/:id/save', auth, writeLimiter, ah(async (req, res) => {
    if (!(await postOwner(req.params.id, req.user.id))) return res.status(404).json({ error: 'not_found' });
    await pool.query('INSERT INTO saves(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, req.params.id]);
    res.json({ saved: true });
  }));
  app.delete('/api/posts/:id/save', auth, writeLimiter, ah(async (req, res) => {
    await pool.query('DELETE FROM saves WHERE user_id=$1 AND post_id=$2', [req.user.id, req.params.id]);
    res.json({ saved: false });
  }));

  app.get('/api/posts/:id/comments', publicLimiter, ah(async (req, res) => {
    const viewer = await viewerFromReq(req);
    const viewerId = viewer && viewer.id ? viewer.id : null;
    if (!(await postOwner(req.params.id, viewerId))) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query(
      `SELECT c.id,c.body,c.parent_id,c.created_at,c.user_id,u.username,u.display_name,u.avatar_url
       FROM comments c JOIN users u ON u.id=c.user_id
       WHERE c.post_id=$1 AND c.moderation_status='approved' AND u.moderation_status='active'
         AND ($2::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=c.user_id) OR (b.blocker_id=c.user_id AND b.blocked_id=$2)))
       ORDER BY c.created_at ASC LIMIT 200`,
      [req.params.id, viewerId]);
    res.json(rows);
  }));
  app.post('/api/posts/:id/comments', auth, featureGate, writeLimiter, ah(async (req, res) => {
    const body = str((req.body || {}).body).trim();
    if (!body || body.length > 1000) return res.status(400).json({ error: 'invalid comment' });
    const post = await postOwner(req.params.id, req.user.id);
    if (!post) return res.status(404).json({ error: 'not_found' });
    let parentId = null;
    if (req.body.parent_id !== undefined && req.body.parent_id !== null) {
      const pid = int(req.body.parent_id, -1);
      const p = await pool.query("SELECT id FROM comments WHERE id=$1 AND post_id=$2 AND moderation_status='approved'", [pid, req.params.id]);
      if (!p.rows[0]) return res.status(400).json({ error: 'invalid parent_id' });
      parentId = pid;
    }
    const result = await moderation.evaluate({ text: body, context: 'comment' });
    const payload = { post_id: req.params.id, body, parent_id: parentId };
    if (result.decision === 'rejected' || result.decision === 'needs_edit') {
      const item = await moderation.recordItem({
        contentType: 'comment', parentId: req.params.id, userId: req.user.id, username: req.user.username,
        text: body, payload, result, source: 'auto', status: moderation.statusOf(result.decision), published: false,
      });
      if (result.decision === 'rejected') await moderation.autoSanction({ userId: req.user.id, item, result });
      return res.status(422).json(blockedBody(result, { item_id: item.id, appealable: true }));
    }
    const status = result.decision === 'review' ? 'review' : 'approved';
    const { rows } = await pool.query(
      'INSERT INTO comments(user_id,post_id,body,parent_id,moderation_status) VALUES($1,$2,$3,$4,$5) RETURNING *',
      [req.user.id, req.params.id, body, parentId, status]);
    const item = await moderation.recordItem({
      contentType: 'comment', contentId: rows[0].id, parentId: req.params.id, userId: req.user.id, username: req.user.username,
      text: body, payload, result, source: 'auto', status, published: status === 'approved',
    });
    if (status === 'review') {
      return res.status(202).json({ ...rows[0], username: req.user.username, pending_review: true, item_id: item.id, moderation: moderationView(result) });
    }
    await notify(post.user_id, req.user.id, 'comment', req.params.id);
    res.status(201).json({ ...rows[0], username: req.user.username, item_id: item.id });
  }));
  // Delete a comment: allowed for the comment's author or the post's owner. Soft-deleted so the
  // moderation trail stays intact; the row disappears from every public listing and count.
  app.delete('/api/posts/:id/comments/:cid', auth, writeLimiter, ah(async (req, res) => {
    const cid = int(req.params.cid, -1);
    const post = await postOwner(req.params.id, req.user.id);
    if (!post || cid <= 0) return res.status(404).json({ error: 'not_found' });
    const c = (await pool.query(
      "SELECT id, user_id FROM comments WHERE id=$1 AND post_id=$2 AND moderation_status='approved'", [cid, req.params.id])).rows[0];
    if (!c) return res.status(404).json({ error: 'not_found' });
    const postAuthor = (await pool.query('SELECT user_id FROM posts WHERE id=$1', [req.params.id])).rows[0];
    if (c.user_id !== req.user.id && (!postAuthor || postAuthor.user_id !== req.user.id)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    await pool.query("UPDATE comments SET moderation_status='deleted' WHERE id=$1", [cid]);
    res.json({ ok: true, id: cid });
  }));

  app.patch('/api/posts/:id', auth, ah(async (req, res) => {
    const rawCaption = str((req.body || {}).caption);
    const own = await pool.query('SELECT id, kind FROM posts WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    if (!own.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (own.rows[0].kind === 'text' && rawCaption.trim().length > TEXT_POST_MAX) return res.status(400).json({ error: 'text_too_long', max: TEXT_POST_MAX });
    const caption = own.rows[0].kind === 'text' ? rawCaption.trim() : rawCaption.slice(0, 2000);
    const result = await moderation.evaluate({ text: caption, context: 'post' });
    if (result.decision !== 'accepted') {
      const item = await moderation.recordItem({
        contentType: 'post', userId: req.user.id, username: req.user.username, text: caption,
        payload: { post_id: req.params.id, edit: true }, result, source: 'auto',
        status: moderation.statusOf(result.decision), published: false,
      });
      if (result.decision === 'rejected') await moderation.autoSanction({ userId: req.user.id, item, result });
      return res.status(422).json(blockedBody(result, { item_id: item.id, appealable: true }));
    }
    const { rows } = await pool.query(
      'UPDATE posts SET caption=$3 WHERE id=$1 AND user_id=$2 RETURNING *', [req.params.id, req.user.id, caption]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const out = rows[0];
    if (out.media_path) {
      const priv = !!(await pool.query('SELECT is_private FROM users WHERE id=$1', [req.user.id])).rows[0]?.is_private;
      out.media_url = mediaUrlFor(out.media_path, priv || out.moderation_status !== 'approved');
    }
    res.json(out);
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

  // ---- follows (private accounts require an accepted follow request) ----
  app.post('/api/users/:id/follow', auth, writeLimiter, ah(async (req, res) => {
    const target = int(req.params.id, -1);
    if (target <= 0) return res.status(404).json({ error: 'not_found' });
    if (target === req.user.id) return res.status(400).json({ error: 'cannot follow yourself' });
    const t = await pool.query("SELECT id, is_private FROM users WHERE id=$1 AND moderation_status='active'", [target]);
    if (!t.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (await isBlockedBetween(req.user.id, target)) return res.status(403).json({ error: 'blocked' });
    if (t.rows[0].is_private) {
      await pool.query(
        "INSERT INTO follows(follower_id,following_id,status) VALUES($1,$2,'pending') ON CONFLICT (follower_id,following_id) DO NOTHING",
        [req.user.id, target]);
      const cur = await pool.query('SELECT status FROM follows WHERE follower_id=$1 AND following_id=$2', [req.user.id, target]);
      if (cur.rows[0] && cur.rows[0].status === 'accepted') return res.json({ following: true, requested: false });
      const ex = await pool.query(
        "SELECT 1 FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type='follow_request' LIMIT 1", [target, req.user.id]);
      if (!ex.rows[0]) await notify(target, req.user.id, 'follow_request');
      return res.json({ following: false, requested: true });
    }
    // Public account: any existing request is upgraded to an accepted follow.
    const r = await pool.query(
      "INSERT INTO follows(follower_id,following_id,status) VALUES($1,$2,'accepted') ON CONFLICT (follower_id,following_id) DO UPDATE SET status='accepted' WHERE follows.status<>'accepted' RETURNING following_id",
      [req.user.id, target]);
    if (r.rowCount) await notify(target, req.user.id, 'follow');
    res.json({ following: true, requested: false });
  }));
  app.delete('/api/users/:id/follow', auth, writeLimiter, ah(async (req, res) => {
    const target = int(req.params.id, -1);
    await pool.query('DELETE FROM follows WHERE follower_id=$1 AND following_id=$2', [req.user.id, target]);
    await pool.query("DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type IN ('follow','follow_request')", [target, req.user.id]);
    res.json({ following: false });
  }));
  // The private account owner accepts or rejects a pending request (requester id = :id).
  app.post('/api/users/:id/follow/accept', auth, writeLimiter, ah(async (req, res) => {
    const requester = int(req.params.id, -1);
    const r = await pool.query(
      "UPDATE follows SET status='accepted' WHERE follower_id=$1 AND following_id=$2 AND status='pending' RETURNING follower_id", [requester, req.user.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'not_found' });
    await pool.query("DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type='follow_request'", [req.user.id, requester]);
    await notify(requester, req.user.id, 'follow_accept');
    res.json({ accepted: true });
  }));
  app.post('/api/users/:id/follow/reject', auth, writeLimiter, ah(async (req, res) => {
    const requester = int(req.params.id, -1);
    await pool.query("DELETE FROM follows WHERE follower_id=$1 AND following_id=$2 AND status='pending'", [requester, req.user.id]);
    await pool.query("DELETE FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type='follow_request'", [req.user.id, requester]);
    res.json({ rejected: true });
  }));

  // ---- blocking: hides profiles, posts, stories, comments and notifications between the two accounts,
  //      removes follows in both directions and stops private messages in both directions. ----
  app.get('/api/me/blocks', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url, b.created_at
       FROM user_blocks b JOIN users u ON u.id=b.blocked_id WHERE b.blocker_id=$1
       ORDER BY b.created_at DESC LIMIT 200`, [req.user.id]);
    res.json(rows);
  }));
  app.post('/api/users/:username/block', auth, writeLimiter, ah(async (req, res) => {
    const { rows } = await pool.query("SELECT id FROM users WHERE username=$1 AND moderation_status='active'", [req.params.username]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const target = rows[0].id;
    if (target === req.user.id) return res.status(400).json({ error: 'cannot_block_self' });
    await pool.query('INSERT INTO user_blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, target]);
    await pool.query('DELETE FROM follows WHERE (follower_id=$1 AND following_id=$2) OR (follower_id=$2 AND following_id=$1)', [req.user.id, target]);
    await pool.query("DELETE FROM notifications WHERE ((user_id=$1 AND actor_id=$2) OR (user_id=$2 AND actor_id=$1)) AND type IN ('follow','follow_request','follow_accept')", [req.user.id, target]);
    res.json({ blocked: true });
  }));
  app.delete('/api/users/:username/block', auth, writeLimiter, ah(async (req, res) => {
    const { rows } = await pool.query('SELECT id FROM users WHERE username=$1', [req.params.username]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await pool.query('DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2', [req.user.id, rows[0].id]);
    res.json({ blocked: false });
  }));

  // ---- search ----
  app.get('/api/search', publicLimiter, ah(async (req, res) => {
    const viewer = await viewerFromReq(req);
    const viewerId = viewer && viewer.id ? viewer.id : null;
    const q = str(req.query.q).trim().slice(0, 50).replace(/[\\%_]/g, '\\$&');
    const { rows } = await pool.query(
      `SELECT id,username,display_name,avatar_url,is_founder,is_private FROM users
       WHERE (username ILIKE $1 OR display_name ILIKE $1) AND moderation_status='active'
         AND ($2::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=users.id) OR (b.blocker_id=users.id AND b.blocked_id=$2)))
       ORDER BY id LIMIT 30`, ['%' + q + '%', viewerId]);
    res.json(rows);
  }));

  // ---- notifications ----
  app.get('/api/notifications', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT n.id,n.type,n.post_id,n.actor_id,n.is_read,n.created_at,
              u.username AS actor_username, u.display_name AS actor_name, u.avatar_url
       FROM notifications n LEFT JOIN users u ON u.id=n.actor_id
       WHERE n.user_id=$1 AND (n.post_id IS NULL
         -- group_message rows store the chat group id in post_id (there is no post row for them).
         OR (n.type='group_message' AND EXISTS(SELECT 1 FROM chat_groups g WHERE g.id=n.post_id))
         OR EXISTS(SELECT 1 FROM posts p WHERE p.id=n.post_id AND p.moderation_status='approved'))
         AND (n.actor_id IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=n.actor_id) OR (b.blocker_id=n.actor_id AND b.blocked_id=$1)))
       ORDER BY n.created_at DESC LIMIT 50`, [req.user.id]);
    res.json(rows);
  }));
  // Mark notifications as read: all of them, or the single one given as { id }.
  app.post('/api/notifications/read', auth, writeLimiter, ah(async (req, res) => {
    const id = int((req.body || {}).id, -1);
    const r = id > 0
      ? await pool.query('UPDATE notifications SET is_read=TRUE WHERE user_id=$1 AND id=$2 AND is_read=FALSE', [req.user.id, id])
      : await pool.query('UPDATE notifications SET is_read=TRUE WHERE user_id=$1 AND is_read=FALSE', [req.user.id]);
    res.json({ ok: true, marked: r.rowCount });
  }));

  // ---- stories ----
  app.get('/api/stories', publicLimiter, ah(async (req, res) => {
    const me = await viewerFromReq(req);
    const meId = me && me.id ? me.id : null;
    const { rows } = await pool.query(
      `SELECT s.id,s.user_id,s.media_path,s.content_type,s.created_at,s.audience,
              u.username,u.display_name,u.avatar_url,u.is_private AS _author_private,
              (CASE WHEN $1::int IS NULL THEN FALSE ELSE EXISTS(
                 SELECT 1 FROM story_views v WHERE v.story_id=s.id AND v.user_id=$1) END) AS viewed_by_me,
              (SELECT count(*)::int FROM story_views v WHERE v.story_id=s.id) AS views
       FROM stories s JOIN users u ON u.id=s.user_id
       WHERE s.created_at > now() - interval '24 hours' AND s.moderation_status='approved' AND u.moderation_status='active'
         AND (NOT u.is_private OR ($1::int IS NOT NULL AND (u.id=$1 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=u.id AND f.status='accepted'))))
         AND (u.id=$1 OR s.audience='public'
              OR (s.audience='followers' AND $1::int IS NOT NULL AND EXISTS(SELECT 1 FROM follows fa WHERE fa.follower_id=$1 AND fa.following_id=u.id AND fa.status='accepted'))
              OR (s.audience='close_friends' AND $1::int IS NOT NULL AND EXISTS(SELECT 1 FROM close_friends cf WHERE cf.user_id=u.id AND cf.friend_id=$1))
              OR (s.audience='custom' AND $1::int IS NOT NULL AND EXISTS(SELECT 1 FROM story_audience sa WHERE sa.story_id=s.id AND sa.user_id=$1 AND sa.mode='allow')))
         AND ($1::int IS NULL OR NOT EXISTS(SELECT 1 FROM story_audience sh WHERE sh.story_id=s.id AND sh.user_id=$1 AND sh.mode='hide'))
         AND ($1::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1)))
       ORDER BY s.created_at DESC LIMIT 100`, [meId]);
    res.json(rows.map(r => {
      const priv = !!r._author_private || r.audience !== 'public'; delete r._author_private;
      r.media_url = mediaUrlFor(r.media_path, priv);
      return r;
    }));
  }));
  app.post('/api/stories', auth, featureGate, writeLimiter, upload.single('media'), ah(async (req, res) => {
    if (!req.file || !req.file.buffer) throw new HttpError(400, 'media_required');
    const ct = detectMediaType(req.file.buffer);
    if (!ct) throw new HttpError(415, 'unsupported_media_type');
    // Audience: public (default) | followers | close_friends | custom (+ optional hide_from list).
    const aud = parseStoryAudience(req.body || {});
    if (aud.error) throw new HttpError(400, aud.error);
    const result = await moderation.evaluate({ text: '', context: 'story', media: { buffer: req.file.buffer, contentType: ct } });
    const id = 's' + Date.now() + Math.random().toString(36).slice(2, 5);
    const payload = { id, content_type: ct };
    if (result.decision === 'rejected') {
      const item = await moderation.recordItem({
        contentType: 'story', userId: req.user.id, username: req.user.username, payload, mediaType: ct,
        result, source: 'auto', status: 'rejected', published: false,
      });
      await moderation.autoSanction({ userId: req.user.id, item, result });
      return res.status(422).json(blockedBody(result, { item_id: item.id, appealable: true }));
    }
    const media = await saveUploadedMedia(req.file, req.user.id, { context: 'story' });
    const status = result.decision === 'review' ? 'review' : 'approved';
    const { rows } = await pool.query(
      'INSERT INTO stories(id,user_id,media_path,content_type,moderation_status,audience) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
      [id, req.user.id, media.path, media.contentType, status, aud.audience]);
    if (aud.allowIds.length || aud.hideIds.length) await saveStoryAudience(pool, id, req.user.id, aud.allowIds, aud.hideIds);
    const authorPriv = !!(await pool.query('SELECT is_private FROM users WHERE id=$1', [req.user.id])).rows[0]?.is_private;
    rows[0].media_url = mediaUrlFor(media.path, authorPriv || status !== 'approved' || aud.audience !== 'public');
    const item = await moderation.recordItem({
      contentType: 'story', contentId: rows[0].id, userId: req.user.id, username: req.user.username, payload,
      mediaPath: media.path, mediaType: ct, result, source: 'auto', status, published: status === 'approved',
    });
    if (status === 'review') return res.status(202).json({ ...rows[0], username: req.user.username, pending_review: true, item_id: item.id, moderation: moderationView(result) });
    res.status(201).json({ ...rows[0], username: req.user.username, item_id: item.id });
  }));
  app.post('/api/stories/:id/view', auth, ah(async (req, res) => {
    const st = await pool.query(
      `SELECT s.id FROM stories s JOIN users u ON u.id=s.user_id
       WHERE s.id=$1 AND s.moderation_status='approved' AND u.moderation_status='active' AND s.created_at > now() - interval '24 hours'
         AND (NOT u.is_private OR u.id=$2 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='accepted'))
         AND (u.id=$2 OR s.audience='public'
              OR (s.audience='followers' AND EXISTS(SELECT 1 FROM follows fa WHERE fa.follower_id=$2 AND fa.following_id=u.id AND fa.status='accepted'))
              OR (s.audience='close_friends' AND EXISTS(SELECT 1 FROM close_friends cf WHERE cf.user_id=u.id AND cf.friend_id=$2))
              OR (s.audience='custom' AND EXISTS(SELECT 1 FROM story_audience sa WHERE sa.story_id=s.id AND sa.user_id=$2 AND sa.mode='allow')))
         AND NOT EXISTS(SELECT 1 FROM story_audience sh WHERE sh.story_id=s.id AND sh.user_id=$2 AND sh.mode='hide')
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2))`,
      [req.params.id, req.user.id]);
    if (!st.rows[0]) return res.status(404).json({ error: 'not_found' });
    await pool.query('INSERT INTO story_views(story_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.id, req.user.id]);
    const { rows } = await pool.query('SELECT count(*)::int AS views FROM story_views WHERE story_id=$1', [req.params.id]);
    res.json({ ok: true, views: rows[0].views });
  }));

  // ---- messages ----
  app.get('/api/messages', auth, ah(async (req, res) => {
    if (req.query.with !== undefined) {
      const other = int(req.query.with, -1);
      if (other <= 0) return res.status(400).json({ error: 'invalid with' });
      // Single round-trip: block check and thread fetch together; nothing is returned when blocked.
      // Optional page size (1..200, default 200) to bound the response payload. With a limit the
      // newest N messages are returned in ascending order; without one the page is the newest 200
      // (wave4 fix: before wave4 the ascending LIMIT 200 returned the OLDEST 200, so threads longer
      // than 200 could never show their newest messages to a client that sends no limit).
      const limit = Math.min(Math.max(int(req.query.limit, 200), 1), 200);
      const { rows } = await pool.query(
        `SELECT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=$2) OR (b.blocker_id=$2 AND b.blocked_id=$1)) AS blocked,
                COALESCE((SELECT json_agg(x ORDER BY x.created_at ASC) FROM (
                  SELECT m.id,m.from_id,m.to_id,m.group_id,m.body,m.kind,m.media_path,m.media_mime,m.media_name,m.media_size,
                         m.duration_seconds,m.reply_to,m.delivered_at,m.read_at,m.deleted_at,m.created_at,
                         u.username,u.display_name,u.avatar_url
                  FROM messages m JOIN users u ON u.id=m.from_id
                  WHERE m.group_id IS NULL AND ((m.from_id=$1 AND m.to_id=$2) OR (m.from_id=$2 AND m.to_id=$1))
                  ORDER BY m.created_at DESC LIMIT $3) x), '[]'::json) AS items`, [req.user.id, other, limit]);
      if (rows[0].blocked) return res.status(403).json({ error: 'blocked' });
      return res.json(rows[0].items.map(maskMsg));
    }
    const { rows } = await pool.query(
      `SELECT m.id,m.from_id,m.to_id,m.group_id,m.body,m.kind,m.media_path,m.media_mime,m.media_name,m.media_size,
              m.duration_seconds,m.reply_to,m.delivered_at,m.read_at,m.deleted_at,m.created_at,u.username,u.display_name,u.avatar_url
       FROM messages m JOIN users u ON u.id=m.from_id
       WHERE m.group_id IS NULL AND (m.from_id=$1 OR m.to_id=$1) ORDER BY m.created_at DESC LIMIT 100`, [req.user.id]);
    res.json(rows.map(maskMsg));
  }));
  app.get('/api/messages/threads', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `WITH mine AS (
         SELECT m.*, CASE WHEN m.from_id=$1 THEN m.to_id ELSE m.from_id END AS other_id
         FROM messages m WHERE m.group_id IS NULL AND (m.from_id=$1 OR m.to_id=$1)
       ), latest AS (
         SELECT DISTINCT ON (other_id) other_id, body, created_at, from_id, kind, deleted_at FROM mine
         ORDER BY other_id, created_at DESC
       )
       SELECT u.id,u.username,u.display_name,u.avatar_url,
              CASE WHEN l.deleted_at IS NULL THEN l.body ELSE '' END AS last_body,
              CASE WHEN l.deleted_at IS NULL THEN l.kind ELSE 'deleted' END AS last_kind,
              l.created_at AS last_at, (l.from_id=$1) AS last_from_me,
              (SELECT count(*)::int FROM messages x WHERE x.from_id=l.other_id AND x.to_id=$1 AND x.group_id IS NULL
                 AND x.read_at IS NULL AND x.deleted_at IS NULL) AS unread
       FROM latest l JOIN users u ON u.id=l.other_id
       WHERE NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=l.other_id) OR (b.blocker_id=l.other_id AND b.blocked_id=$1))
       ORDER BY l.created_at DESC LIMIT 100`, [req.user.id]);
    res.json(rows);
  }));
  app.post('/api/messages', auth, featureGate, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const b = req.body || {};
    const toId = int(b.to_id, -1);
    let body = str(b.body).trim();
    const hasFile = !!(req.file && req.file.buffer);
    if (toId <= 0) return res.status(400).json({ error: 'invalid to_id' });
    if (body.length > 2000) return res.status(400).json({ error: 'invalid message' });
    if (!body && !hasFile) return res.status(400).json({ error: 'invalid message' });
    const t = await pool.query("SELECT id, username, display_name, avatar_url FROM users WHERE id=$1 AND moderation_status='active'", [toId]);
    if (!t.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (await isBlockedBetween(req.user.id, toId)) return res.status(403).json({ error: 'blocked' });
    const media = hasFile ? await saveChatMedia(req.file, req.user.id, { kindHint: b.kind_hint || b.kind, duration: b.duration, name: b.filename || req.file.originalname }) : null;
    let replyTo = str(b.reply_to).trim().slice(0, 80) || null;
    if (replyTo) {
      const q = await pool.query('SELECT 1 FROM messages WHERE id=$1 AND group_id IS NULL AND deleted_at IS NULL AND ((from_id=$2 AND to_id=$3) OR (from_id=$3 AND to_id=$2))', [replyTo, req.user.id, toId]);
      if (!q.rows[0]) replyTo = null;
    }
    const id = 'm' + Date.now() + Math.random().toString(36).slice(2, 5);
    const { rows } = await pool.query(
      `INSERT INTO messages(id,from_id,to_id,body,kind,media_path,media_mime,media_name,media_size,duration_seconds,reply_to)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [id, req.user.id, toId, body, media ? media.kind : 'text', media && media.media_path, media && media.media_mime,
        media && media.media_name, media && media.media_size, media && media.duration_seconds, replyTo]);
    const row = rows[0];
    // Instant delivery: if the recipient has a live socket the message is delivered the moment it is stored.
    // Shared presence: the recipient counts as online even when its socket is on another instance.
    if (await realtime.isOnlineShared(toId)) {
      const d = await pool.query('UPDATE messages SET delivered_at=now() WHERE id=$1 RETURNING delivered_at', [id]);
      row.delivered_at = d.rows[0].delivered_at;
    }
    const me = (await pool.query('SELECT username, display_name, avatar_url FROM users WHERE id=$1', [req.user.id])).rows[0] || {};
    if (row.media_path) row.media_url = signMediaPath(row.media_path);
    const out = { ...row, username: me.username, display_name: me.display_name, avatar_url: me.avatar_url || null };
    realtime.toUser(toId, 'message:new', out);
    realtime.toUser(req.user.id, 'message:new', { ...out, self: true }); // my other tabs/devices stay in sync
    if (row.delivered_at) realtime.toUser(req.user.id, 'message:delivered', { by: toId, ids: [id], at: row.delivered_at });
    await notify(toId, req.user.id, 'message');
    res.status(201).json(row);
  }));

  // Chat v2 (additive): receipts, unread, delete, groups, call log + ICE config.
  const chatV2 = createChatV2({ pool, env, auth, featureGate, writeLimiter, upload, saveChatMedia, ah, realtime, mediaUrl: signMediaPath });
  app.use('/api/messages', chatV2.extrasRouter);
  app.use('/api/groups', chatV2.groupsRouter);
  app.use('/api/calls', chatV2.callsRouter);

  // ---- conversation icon preferences (per user, per conversation) ----
  app.use('/api/messages/icon', createChatPrefs({ pool, auth, writeLimiter, upload, saveImage, ah }));

  // ---- Stage 2.1 features: collections, pin, views, close friends, story archive/reshare,
  // sessions/devices, personal data export, profile cover (all ownership-checked on the server) ----
  app.use('/api', createSocialExtras({
    pool, auth, authSoft, writeLimiter, publicLimiter, ah, str, int, viewerFromReq,
    upload, saveImage, mediaUrlFor, sha256hex,
  }));

  // ---- content import hub: admin routes (sources, review queue) + license sweep ----
  const importHub = createImportHub({ pool, env, log: console, storage, newMediaName, detectMediaType });
  importHub.attachAdmin(admin.router, { adminAuth: admin.adminAuth, need: admin.need, audit: admin.audit, ah });
  // ---- reports (any signed-in user) ----
  app.post('/api/reports', auth, writeLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const type = ['post', 'comment', 'story', 'user', 'message'].includes(b.target_type) ? b.target_type : null;
    const targetId = str(b.target_id).trim().slice(0, 80);
    const reason = str(b.reason).trim().slice(0, 80);
    const details = str(b.details).trim().slice(0, 500);
    if (!type || !targetId || !reason) return res.status(400).json({ error: 'invalid_report' });
    const checks = {
      post: ['SELECT user_id FROM posts WHERE id=$1', targetId],
      comment: ['SELECT user_id FROM comments WHERE id=$1', int(targetId, -1)],
      story: ['SELECT user_id FROM stories WHERE id=$1', targetId],
      user: ['SELECT id AS user_id FROM users WHERE id=$1', int(targetId, -1)],
      message: ['SELECT from_id AS user_id FROM messages WHERE id=$1', targetId],
    };
    const c = checks[type];
    const found = await pool.query(c[0], [c[1]]);
    if (!found.rows[0]) return res.status(404).json({ error: 'not_found' });
    const ins = await pool.query(
      'INSERT INTO reports(reporter_id,target_type,target_id,reason,details) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [req.user.id, type, targetId, reason, details]);
    // Reported content is snapshotted for human moderation. Private messages are ONLY examined here, on report.
    try {
      if (type === 'message') {
        const m = (await pool.query('SELECT id, from_id, to_id, body FROM messages WHERE id=$1', [targetId])).rows[0];
        if (m) {
          const mres = await moderation.evaluate({ text: m.body, context: 'message' });
          await moderation.recordItem({
            contentType: 'message', contentId: m.id, parentId: String(ins.rows[0].id), userId: m.from_id,
            text: m.body, payload: { report_id: ins.rows[0].id, target_type: 'message', target_id: m.id, reason, details, from_id: m.from_id, to_id: m.to_id },
            result: mres, source: 'report', status: 'review', published: false,
          });
        }
      } else {
        let text = '';
        if (type === 'post') text = (await pool.query('SELECT caption FROM posts WHERE id=$1', [targetId])).rows[0]?.caption || '';
        if (type === 'comment') text = (await pool.query('SELECT body FROM comments WHERE id=$1', [int(targetId, -1)])).rows[0]?.body || '';
        if (type === 'user') { const u = (await pool.query('SELECT display_name, bio FROM users WHERE id=$1', [int(targetId, -1)])).rows[0]; text = u ? [u.display_name, u.bio].filter(Boolean).join('\n') : ''; }
        const rres = await moderation.evaluate({ text, context: type === 'user' ? 'profile' : type });
        if (rres.decision !== 'accepted') {
          const ct = type === 'user' ? 'profile' : type;
          await moderation.recordItem({
            contentType: ct, contentId: null, parentId: String(ins.rows[0].id), userId: found.rows[0].user_id || null,
            text, payload: { report_id: ins.rows[0].id, target_type: type, target_id: targetId, reason, details },
            result: rres, source: 'report', status: 'review', published: false,
          });
        }
      }
    } catch (e) { log.warn && log.warn('[moderation] report snapshot failed', e.message); }
    res.status(201).json({ ok: true, id: ins.rows[0].id });
  }));

  // ---- community standards & user-facing moderation history / appeals ----
  app.get('/api/community-standards', publicLimiter, (req, res) => res.json(modEngine.buildStandards()));

  app.get('/api/moderation/me', authSoft, ah(async (req, res) => {
    const items = (await pool.query(
      `SELECT m.id,m.content_type,m.content_id,m.status,m.decision,m.severity,m.categories,m.reasons,m.text_snapshot,
              m.created_at,m.review_note,m.reviewed_at,m.appeal_status,
              (SELECT row_to_json(a) FROM (
                 SELECT id,status,message,resolution_note,created_at,resolved_at
                 FROM moderation_appeals a WHERE a.item_id=m.id ORDER BY a.created_at DESC LIMIT 1) a) AS appeal
       FROM moderation_items m
       WHERE m.user_id=$1 AND (m.status IN ('rejected','needs_edit','review','removed')
             OR m.appeal_status IS NOT NULL
             OR (m.status='approved' AND m.reviewed_by IS NOT NULL))
       ORDER BY m.created_at DESC LIMIT 100`, [req.user.id])).rows;
    const sanctions = (await pool.query(
      `SELECT id,type,categories,reason,item_id,source,starts_at,expires_at,is_active,lifted_at,needs_review,created_at
       FROM user_sanctions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`, [req.user.id])).rows;
    res.json({
      items: items.map(it => ({
        id: it.id, content_type: it.content_type, content_id: it.content_id, status: it.status,
        decision: it.decision, severity: it.severity, categories: it.categories,
        reasons: it.reasons, reasons_detail: reasonDetails(it.reasons),
        excerpt: String(it.text_snapshot || '').slice(0, 200), created_at: it.created_at,
        review_note: it.review_note, reviewed_at: it.reviewed_at, appeal_status: it.appeal_status, appeal: it.appeal,
        can_appeal: ['rejected', 'needs_edit', 'removed'].includes(it.status) && !(it.appeal && it.appeal.status === 'open'),
      })),
      sanctions,
    });
  }));

  app.post('/api/moderation/appeals', authSoft, writeLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const itemId = int(b.item_id, -1);
    const message = str(b.message).trim().slice(0, 1000);
    if (itemId <= 0) return res.status(400).json({ error: 'invalid_item' });
    const item = (await pool.query('SELECT * FROM moderation_items WHERE id=$1 AND user_id=$2', [itemId, req.user.id])).rows[0];
    if (!item) return res.status(404).json({ error: 'not_found' });
    if (!['rejected', 'needs_edit', 'removed'].includes(item.status)) return res.status(400).json({ error: 'not_appealable' });
    const open = await pool.query("SELECT 1 FROM moderation_appeals WHERE item_id=$1 AND status='open'", [itemId]);
    if (open.rows[0]) return res.status(409).json({ error: 'appeal_pending' });
    const ins = await pool.query(
      "INSERT INTO moderation_appeals(item_id,user_id,message,status) VALUES($1,$2,$3,'open') RETURNING *",
      [itemId, req.user.id, message]);
    await pool.query("UPDATE moderation_items SET appeal_status='open', updated_at=now() WHERE id=$1", [itemId]);
    res.status(201).json({ id: ins.rows[0].id, item_id: itemId, status: 'open', created_at: ins.rows[0].created_at });
  }));

  app.get('/api/moderation/appeals/:id', authSoft, ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const r = (await pool.query(
      `SELECT a.id,a.item_id,a.message,a.status,a.resolution_note,a.created_at,a.resolved_at,
              m.content_type,m.status AS item_status,m.decision,m.severity,m.categories,m.reasons
       FROM moderation_appeals a JOIN moderation_items m ON m.id=a.item_id
       WHERE a.id=$1 AND a.user_id=$2`, [id, req.user.id])).rows[0];
    if (!r) return res.status(404).json({ error: 'not_found' });
    res.json({ ...r, reasons_detail: reasonDetails(r.reasons) });
  }));

  // ---- public config: feature flags (all locked until ECONOMY_ENABLED) + app defaults ----
  app.get('/api/features', publicLimiter, ah(async (req, res) => {
    const master = env.ECONOMY_ENABLED === 'true';
    const rows = (await pool.query('SELECT key, enabled FROM feature_flags')).rows;
    const flags = {};
    for (const r of rows) flags[r.key] = !!(master && r.enabled);
    const plans = (await pool.query('SELECT code, name, tier, features, price_cents, currency, billing_period, is_active FROM plans ORDER BY id')).rows
      .map(p => ({ code: p.code, name: p.name, tier: p.tier, features: p.features, coming_soon: !(master && p.is_active) }));
    res.json({ economy: master, flags, plans, currency: null, translation: translator.info() });
  }));

  // ---- on-demand translation (Arabic <-> English) ----
  // Real provider only: nothing is translated automatically, the original rows are never modified, and
  // repeated requests for the same text are served from translation_cache without calling the provider.
  app.post('/api/translate', auth, translateLimiter, ah(async (req, res) => {
    if (!translator.enabled) return res.status(503).json({ error: 'translation_unavailable' });
    const body = req.body || {};
    const target = String(body.target || '').trim().toLowerCase();
    if (target !== 'ar' && target !== 'en') return res.status(400).json({ error: 'invalid_target' });
    if (typeof body.text !== 'string' || !body.text.trim()) return res.status(400).json({ error: 'invalid_text' });
    if (body.text.length > translator.maxChars) return res.status(413).json({ error: 'text_too_long', max: translator.maxChars });
    try {
      const out = await translator.translate({ text: body.text, target });
      res.json(out);
    } catch (e) {
      // Never log the text itself or provider credentials — only the provider name and error code.
      logEvent('warn', 'translate_failed', { provider: translator.provider, err: safeError(e) });
      res.status(502).json({ error: 'translation_failed' });
    }
  }));
  app.get('/api/public-settings', publicLimiter, ah(async (req, res) => {
    const st = await loadSettings(pool);
    res.json({ default_language: st.default_language, registration_open: st.registration_open });
  }));

  // ---- SOCIA ADMIN API (separate admin accounts; never accepts user JWTs) ----
  app.use('/api/admin', admin.router);

  // ---- versioned HTML shell + service worker (never cached at the edge/browser; assets carry ?v=) ----
  const sendShell = (res, html) => { res.set('Cache-Control', 'no-cache, no-store, must-revalidate'); res.type('html').send(html); };
  app.get(['/', '/index.html'], (req, res, next) => HTML_TPL.app ? sendShell(res, HTML_TPL.app) : next());
  app.get(['/admin', '/admin/', '/admin/index.html'], (req, res, next) => HTML_TPL.admin ? sendShell(res, HTML_TPL.admin) : next());
  app.get('/sw.js', (req, res, next) => {
    if (!HTML_TPL.sw) return next();
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate'); res.set('Service-Worker-Allowed', '/');
    res.type('application/javascript').send(HTML_TPL.sw);
  });

  // ---- static frontend ----
  // ---- share preview (OG/Twitter cards) for PUBLIC posts only: /p/:id ----
  // Private-account, non-approved or missing posts return a generic 404 with no metadata, so the
  // preview endpoint can never confirm or reveal private content. No scripts are rendered here.
  app.get('/p/:id', publicLimiter, ah(async (req, res) => {
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const origin = req.protocol + '://' + req.get('host');
    const { rows } = await pool.query(
      `SELECT p.id, p.kind, p.caption, p.media_path, p.created_at, u.username, u.display_name, u.avatar_url
         FROM posts p JOIN users u ON u.id=p.user_id
        WHERE p.id=$1 AND p.moderation_status='approved' AND u.moderation_status='active' AND NOT u.is_private
        LIMIT 1`, [String(req.params.id || '')]);
    const p = rows[0];
    res.set('Cache-Control', p ? 'public, max-age=300' : 'no-store');
    const head = (title, desc, image, url) => `<!doctype html><html lang="ar" dir="auto"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:site_name" content="SOCIA"><meta property="og:type" content="article">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(url)}">${image ? `\n<meta property="og:image" content="${esc(image)}"><meta name="twitter:card" content="summary_large_image">` : '\n<meta name="twitter:card" content="summary">'}
<meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}">
<link rel="icon" type="image/svg+xml" href="/icon.svg"><link rel="stylesheet" href="/styles.css?v=${APP_VERSION}">
</head><body style="margin:0;background:#050405;color:#F7F4F5;font-family:system-ui,-apple-system,'Segoe UI',sans-serif">
<main style="max-width:560px;margin:0 auto;padding:28px 18px 40px">
<a href="/" style="color:#E7C27D;text-decoration:none;font-weight:800;letter-spacing:.06em">SOCIA</a>
<article style="margin-top:18px;background:#100A0D;border:1px solid rgba(255,255,255,.075);border-radius:20px;padding:18px">
<p style="margin:0 0 10px;color:#ABA1A6;font-size:13px">@${esc(p ? p.username : 'socia')}</p>
${image ? `<img src="${esc(image)}" alt="" style="display:block;width:100%;border-radius:14px;margin-bottom:12px">` : ''}
<p style="margin:0;line-height:1.8;white-space:pre-wrap;font-size:15px">${esc(desc)}</p>
<p style="margin:16px 0 0"><a href="/?post=${esc(p ? encodeURIComponent(p.id) : '')}" style="display:inline-block;background:#8E2148;color:#fff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:12px">افتح في SOCIA</a></p>
</article></main></body></html>`;
    if (!p) return res.status(404).type('html').send(head('SOCIA', 'المنشور غير متاح', null, origin + '/'));
    const desc = String(p.caption || '').trim().slice(0, 280) || 'منشور على SOCIA';
    const mediaUrl = (p.media_path && ['photo', 'video', 'reel'].includes(p.kind)) ? mediaUrlFor(p.media_path, false) : null;
    const img = mediaUrl ? (mediaUrl.startsWith('http') ? mediaUrl : origin + mediaUrl) : null;
    res.type('html').send(head(`${p.display_name || p.username} على SOCIA`, desc, img, origin + '/p/' + encodeURIComponent(p.id)));
  }));

  app.use(express.static(PUBLIC_DIR, {
    etag: true, maxAge: 0, redirect: false,
    setHeaders(res, filePath, stat) {
      // Long-lived cache for versionless static art; everything else revalidates via ETag.
      if (/[\\/]splash-[^\\/]+\.png$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
      else if (/[\\/](apple-touch-icon|favicon-32|icon-192|icon-512|icon-maskable-512)\.png$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
      else if (/[\\/](logo|icon)\.svg$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=3600');
      else if (/[\\/](styles\.css|app\.js|i18n\.js|admin\.css|admin\.js|admin-i18n\.js)$/.test(filePath)
        && res.req && res.req.query && typeof res.req.query.v === 'string' && res.req.query.v) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else res.setHeader('Cache-Control', 'no-cache');
    },
  }));

  // ---- Backblaze B2 direct media (Staging rollout; dark unless B2_STORAGE_ENABLED=true) ----
  // Mounted in front of the JSON 404 only when the flag is on. When it is off, /api/b2/* does not exist
  // and /media/:file + media_files keep working exactly as before (safe rollback).
  const b2 = createB2({ pool, env, auth, adminAuth: admin.adminAuth, writeLimiter, logEvent });
  if (b2.enabled) app.use('/api/b2', b2.router);

  // ---- 404 ----
  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/media/')) return res.status(404).json({ error: 'not_found' });
    res.status(404).type('text/plain').send('Not Found');
  });

  // ---- central error handler: never leak stack traces or filesystem paths ----
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code });
    if (err && err.status && err.status < 500 && typeof err.code === 'string' && /^[a-z0-9_]+$/.test(err.code)) return res.status(err.status).json({ error: err.code });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    if (err && err.name === 'MulterError') {
      selfheal.recordUploadFailure();
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
        .json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'upload_error' });
    }
    if (err && err.status && err.status < 500 && err.expose) return res.status(err.status).json({ error: 'bad_request' });
    selfheal.recordError(err, { source: req.method + ' ' + req.path });
    // Structured log line; request body, query string, headers and tokens are never logged, and the
    // error message/stack pass through redaction so pasted secrets cannot leak into the log stream.
    logEvent('error', 'request_failed', {
      method: req.method, path: req.path, route: req.route && req.route.path ? String(req.route.path) : undefined,
      err: safeError(err),
    });
    res.status(500).json({ error: 'internal_error' });
  });

  // ---- retention: keep operational tables bounded without touching user content ----
  // Only derived/operational rows are pruned, in small batches so no long lock is taken:
  // expired sessions (after a 1-day grace for post-mortem), read notifications older than 90 days,
  // delivered outbox rows older than 7 days, and story-view counters older than the 24h story life + 6 days.
  // Nothing here deletes posts, messages, stories, media, accounts or moderation records.
  const runRetention = async () => {
    const done = {};
    const steps = [
      ['user_sessions', `DELETE FROM user_sessions WHERE id IN (SELECT id FROM user_sessions WHERE expires_at < now() - interval '1 day' LIMIT 2000)`],
      ['admin_sessions', `DELETE FROM admin_sessions WHERE id IN (SELECT id FROM admin_sessions WHERE expires_at < now() - interval '1 day' LIMIT 2000)`],
      ['notifications', `DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE created_at < now() - interval '90 days' LIMIT 5000)`],
      ['notification_outbox', `DELETE FROM notification_outbox WHERE id IN (SELECT id FROM notification_outbox WHERE status='delivered' AND delivered_at < now() - interval '7 days' LIMIT 2000)`],
      ['story_views', `DELETE FROM story_views WHERE ctid IN (SELECT ctid FROM story_views WHERE viewed_at < now() - interval '7 days' LIMIT 5000)`],
    ];
    for (const [name, sql] of steps) {
      try { done[name] = (await pool.query(sql)).rowCount; } catch (e) { logEvent('warn', 'retention_step_failed', { table: name, err: safeError(e) }); }
    }
    // Translation cache rows are kept while they are still reused (TRANSLATE_CACHE_DAYS, default 30).
    try { done.translation_cache = await cleanupCache(pool, translator.cacheDays); }
    catch (e) { logEvent('warn', 'retention_step_failed', { table: 'translation_cache', err: safeError(e) }); }
    return done;
  };

  return { app, pool, storage, realtime, coordination, version: APP_VERSION, runRetention, b2 };
}

async function main() {
  const ctx = await createApp(process.env);
  const port = Number(process.env.PORT || 3000);
  const server = http.createServer(ctx.app);
  ctx.realtime.attach(server); // Socket.IO shares the same port as the API (path /socket.io)
  const log = createLogger(console);
  server.listen(port, () => log.info('server_started', {
    port, storage: ctx.storage.driver, version: ctx.version, realtime: true,
    redis_adapter: !!String(process.env.REDIS_URL || '').trim(),
  }));
  if (ctx.app.locals.selfheal) ctx.app.locals.selfheal.start();
  // Retention runs shortly after boot and then every RETENTION_INTERVAL_MS (default 6h). Disable with RETENTION_ENABLED=false.
  const retentionEvery = Math.max(10 * 60 * 1000, Number(process.env.RETENTION_INTERVAL_MS || 6 * 3600 * 1000));
  // S2: with shared state, only the instance holding the retention lease runs the job.
  const retentionLeader = ctx.coordination.leader('retention', { ttlMs: Math.max(2 * retentionEvery, 60000) });
  const retentionTick = async () => {
    if (retentionLeader) {
      let ok = true;
      try { ok = await retentionLeader.tryAcquire(); } catch (e) { ok = true; }
      if (!ok) { log.info('retention_skipped_not_leader', {}); return; }
    }
    try { log.info('retention_done', await ctx.runRetention()); }
    catch (e) { logEvent('warn', 'retention_failed', { err: safeError(e) }); }
  };
  let retentionTimer = null;
  if (process.env.RETENTION_ENABLED !== 'false') {
    retentionTimer = setTimeout(() => { retentionTick(); retentionTimer = setInterval(retentionTick, retentionEvery); }, 60 * 1000);
    if (retentionTimer.unref) retentionTimer.unref();
  }
  // Graceful drain: on SIGTERM (deploy / scale-in) stop accepting connections, let in-flight requests finish,
  // then close the pool. Sessions live in JWTs + the database, so a restart never logs anyone out.
  let closing = false;
  const shutdown = signal => {
    if (closing) return; closing = true;
    log.info('shutdown_started', { signal });
    if (ctx.app.locals.selfheal) { try { ctx.app.locals.selfheal.stop(); } catch (e) {} }
    const force = setTimeout(() => { try { server.closeAllConnections && server.closeAllConnections(); } catch (e) {} process.exit(0); }, 12000);
    force.unref();
    try { ctx.realtime.close(); } catch (e) {} // stop realtime sockets so HTTP can drain immediately
    server.close(() => { ctx.pool.end().catch(() => {}).then(() => process.exit(0)); });
    if (server.closeIdleConnections) server.closeIdleConnections();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
if (require.main === module) main().catch(e => { logEvent('error', 'fatal_startup_error', { err: safeError(e) }); process.exit(1); });

module.exports = { createApp, migrateLocalUploads, parseRange };
