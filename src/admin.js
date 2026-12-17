'use strict';
// SOCIA ADMIN — separate admin accounts, server-side permissions, TOTP 2FA, audit log.
// Completely isolated from normal user JWTs: admin sessions are opaque tokens stored hashed.
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { rateLimit } = require('express-rate-limit');
const { generateSecret, verifyTotp, otpauthUrl } = require('./totp');
const { REASONS } = require('./moderation');
const { createModeration } = require('./moderation-service');
const { REPAIR_CATALOG } = require('./selfheal');

const ALL_PERMS = [
  'dashboard.view', 'users.view', 'users.manage', 'users.delete',
  'content.view', 'content.moderate', 'reports.view', 'reports.manage',
  'communities.view', 'communities.manage', 'admins.view', 'admins.manage',
  'settings.view', 'settings.manage', 'audit.view', 'economy.view', 'economy.manage',
];
const ROLE_PERMS = {
  owner: ALL_PERMS,
  admin: ALL_PERMS.filter(p => !['users.delete', 'economy.manage', 'admins.manage', 'settings.manage'].includes(p)),
  moderator: ['dashboard.view', 'users.view', 'content.view', 'content.moderate', 'reports.view', 'reports.manage', 'communities.view'],
  support: ['dashboard.view', 'users.view', 'reports.view', 'reports.manage'],
  analyst: ['dashboard.view', 'content.view', 'reports.view', 'audit.view', 'economy.view'],
};
const ROLES = Object.keys(ROLE_PERMS);
const SETTING_DEFAULTS = {
  registration_open: true, default_language: 'ar', default_is_private: false,
  notifications_enabled: true, notifications_likes: true, notifications_comments: true,
  notifications_follows: true, notifications_messages: true, privacy_who_can_message: 'everyone',
};
const ECONOMY_KEYS = ['vip_subscriptions', 'pro_subscriptions', 'business_accounts', 'post_promotions', 'digital_gifts', 'paid_communities', 'socia_wallet', 'payments', 'payouts'];

class AdminError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = v => (typeof v === 'string' ? v : '');
const int = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

async function loadSettings(pool) {
  const { rows } = await pool.query('SELECT key,value FROM app_settings');
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) if (r.key in SETTING_DEFAULTS) out[r.key] = r.value;
  return out;
}

function createAdmin({ pool, env = {}, jwtSecret, log = console, moderation = null }) {
  const router = express.Router();
  const mod = moderation || createModeration({ pool, env, log });
  const SECRET = jwtSecret + ':admin-2fa';
  const SESSION_HOURS = Number(env.ADMIN_SESSION_HOURS || 12);
  const economyMaster = () => env.ECONOMY_ENABLED === 'true';
  const DUMMY = bcrypt.hashSync('socia-admin-dummy', 10);

  const permsOf = a => a.role === 'owner' ? ALL_PERMS.slice() : (Array.isArray(a.permissions) ? a.permissions.filter(p => ALL_PERMS.includes(p)) : []);
  const pubAdmin = a => ({
    id: a.id, username: a.username, display_name: a.display_name, role: a.role,
    permissions: permsOf(a), is_active: a.is_active, totp_enabled: a.totp_enabled,
    last_login_at: a.last_login_at, created_at: a.created_at, is_owner: a.role === 'owner',
  });
  const reqIp = req => str(req.headers['x-forwarded-for']).split(',')[0].trim() || req.socket.remoteAddress || '';
  const audit = async (admin, action, targetType, targetId, details = {}, req = null) => {
    await pool.query(
      'INSERT INTO admin_audit_log(admin_id,actor_username,action,target_type,target_id,details,ip) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [admin ? admin.id : null, admin ? admin.username : null, action, targetType || null,
        targetId === undefined || targetId === null ? null : String(targetId), JSON.stringify(details || {}), req ? reqIp(req) : null]);
  };
  const createSession = async (admin, req) => {
    const token = crypto.randomBytes(32).toString('base64url');
    await pool.query(
      'INSERT INTO admin_sessions(admin_id,token_hash,ip,user_agent,expires_at) VALUES($1,$2,$3,$4, now() + ($5 || \' hours\')::interval)',
      [admin.id, sha(token), reqIp(req), str(req.headers['user-agent']).slice(0, 300), String(SESSION_HOURS)]);
    await pool.query('UPDATE admin_users SET last_login_at=now(), failed_logins=0, locked_until=NULL WHERE id=$1', [admin.id]);
    return token;
  };

  // ---- auth middleware: opaque session token, active account, valid permission on server ----
  const adminAuth = ah(async (req, res, next) => {
    const authz = str(req.headers.authorization);
    const token = authz.replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'unauthorized' });
    const { rows } = await pool.query(
      `SELECT a.*, s.id AS session_id, s.expires_at FROM admin_sessions s JOIN admin_users a ON a.id=s.admin_id
       WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now()`, [sha(token)]);
    if (!rows[0]) return res.status(401).json({ error: 'unauthorized' });
    if (!rows[0].is_active) return res.status(403).json({ error: 'account_disabled' });
    req.admin = rows[0]; req.adminTokenHash = sha(token);
    next();
  });
  const need = perm => (req, res, next) => {
    if (req.admin && (req.admin.role === 'owner' || permsOf(req.admin).includes(perm))) return next();
    return res.status(403).json({ error: 'forbidden', required: perm });
  };

  // ---- login (password + optional TOTP challenge) ----
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: Number(env.ADMIN_RATE_LIMIT_LOGIN || 10), skipSuccessfulRequests: true,
    standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => { res.set('Retry-After', '900'); res.status(429).json({ error: 'too_many_requests' }); },
  });

  router.post('/auth/login', loginLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const username = str(b.username).trim().toLowerCase();
    const password = str(b.password);
    if (!username || !password) return res.status(400).json({ error: 'invalid login' });
    const { rows } = await pool.query('SELECT * FROM admin_users WHERE username=$1', [username]);
    const a = rows[0];
    const ok = await bcrypt.compare(password, a ? a.password_hash : DUMMY);
    if (!a || !ok) {
      if (a) {
        const failed = (a.failed_logins || 0) + 1;
        await pool.query('UPDATE admin_users SET failed_logins=$2, locked_until=CASE WHEN $2 >= 5 THEN now() + interval \'15 minutes\' ELSE locked_until END WHERE id=$1', [a.id, failed]);
      }
      await audit(null, 'auth.login_failed', 'admin_user', null, { username }, req);
      return res.status(401).json({ error: 'invalid login' });
    }
    if (!a.is_active) { await audit(a, 'auth.login_blocked', 'admin_user', a.id, {}, req); return res.status(403).json({ error: 'account_disabled' }); }
    if (a.locked_until && new Date(a.locked_until).getTime() > Date.now()) return res.status(423).json({ error: 'account_locked' });
    if (a.totp_enabled) {
      const challenge = jwt.sign({ sub: a.id, scope: 'admin_2fa' }, SECRET, { algorithm: 'HS256', expiresIn: '5m' });
      await audit(a, 'auth.password_ok_2fa_required', 'admin_user', a.id, {}, req);
      return res.json({ twofa: true, challenge });
    }
    const token = await createSession(a, req);
    await audit(a, 'auth.login', 'admin_user', a.id, { twofa: false }, req);
    res.json({ token, admin: pubAdmin(a) });
  }));

  router.post('/auth/2fa', loginLimiter, ah(async (req, res) => {
    const b = req.body || {};
    let payload;
    try { payload = jwt.verify(str(b.challenge), SECRET, { algorithms: ['HS256'] }); } catch { return res.status(401).json({ error: 'invalid_challenge' }); }
    if (!payload || payload.scope !== 'admin_2fa') return res.status(401).json({ error: 'invalid_challenge' });
    const { rows } = await pool.query('SELECT * FROM admin_users WHERE id=$1', [payload.sub]);
    const a = rows[0];
    if (!a || !a.is_active) return res.status(401).json({ error: 'invalid_challenge' });
    if (a.locked_until && new Date(a.locked_until).getTime() > Date.now()) return res.status(423).json({ error: 'account_locked' });
    const code = str(b.code).replace(/\s+/g, '');
    let ok = verifyTotp(a.totp_secret, code);
    let usedBackup = false;
    if (!ok && Array.isArray(a.backup_codes) && a.backup_codes.includes(code)) {
      ok = true; usedBackup = true;
      await pool.query('UPDATE admin_users SET backup_codes=$2 WHERE id=$1', [a.id, a.backup_codes.filter(c => c !== code)]);
    }
    if (!ok) {
      const failed = (a.failed_logins || 0) + 1;
      await pool.query('UPDATE admin_users SET failed_logins=$2, locked_until=CASE WHEN $2 >= 5 THEN now() + interval \'15 minutes\' ELSE locked_until END WHERE id=$1', [a.id, failed]);
      await audit(a, 'auth.2fa_failed', 'admin_user', a.id, {}, req);
      return res.status(401).json({ error: 'invalid_code' });
    }
    const token = await createSession(a, req);
    await audit(a, 'auth.login', 'admin_user', a.id, { twofa: true, backup_code: usedBackup }, req);
    res.json({ token, admin: pubAdmin(a) });
  }));

  router.get('/auth/me', adminAuth, (req, res) => res.json({ admin: pubAdmin(req.admin), all_permissions: ALL_PERMS, roles: ROLES }));
  router.post('/auth/logout', adminAuth, ah(async (req, res) => {
    await pool.query('UPDATE admin_sessions SET revoked_at=now() WHERE id=$1', [req.admin.session_id]);
    await audit(req.admin, 'auth.logout', 'admin_user', req.admin.id, {}, req);
    res.json({ ok: true });
  }));

  // ---- 2FA enrolment ----
  router.post('/auth/2fa/setup', adminAuth, ah(async (req, res) => {
    if (req.admin.totp_enabled) return res.status(400).json({ error: 'already_enabled' });
    const secret = generateSecret();
    await pool.query('UPDATE admin_users SET totp_pending_secret=$2 WHERE id=$1', [req.admin.id, secret]);
    await audit(req.admin, 'auth.2fa_setup_started', 'admin_user', req.admin.id, {}, req);
    res.json({ secret, otpauth: otpauthUrl({ account: req.admin.username, secret }) });
  }));
  router.post('/auth/2fa/enable', adminAuth, ah(async (req, res) => {
    const a = req.admin;
    if (a.totp_enabled) return res.status(400).json({ error: 'already_enabled' });
    if (!a.totp_pending_secret || !verifyTotp(a.totp_pending_secret, str((req.body || {}).code))) return res.status(400).json({ error: 'invalid_code' });
    const codes = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex'));
    const { rows } = await pool.query(
      'UPDATE admin_users SET totp_secret=totp_pending_secret, totp_pending_secret=NULL, totp_enabled=TRUE, backup_codes=$2 WHERE id=$1 RETURNING id',
      [a.id, codes]);
    await audit(a, 'auth.2fa_enabled', 'admin_user', a.id, {}, req);
    res.json({ ok: true, backup_codes: codes });
  }));
  router.post('/auth/2fa/disable', adminAuth, ah(async (req, res) => {
    const b = req.body || {};
    const a = req.admin;
    const okPass = await bcrypt.compare(str(b.password), a.password_hash);
    const code = str(b.code).replace(/\s+/g, '');
    const okCode = verifyTotp(a.totp_secret, code) || (Array.isArray(a.backup_codes) && a.backup_codes.includes(code));
    if (!okPass || !okCode) return res.status(401).json({ error: 'invalid_credentials' });
    await pool.query('UPDATE admin_users SET totp_enabled=FALSE, totp_secret=NULL, backup_codes=\'{}\' WHERE id=$1', [a.id]);
    await audit(a, 'auth.2fa_disabled', 'admin_user', a.id, {}, req);
    res.json({ ok: true });
  }));
  router.post('/auth/password', adminAuth, ah(async (req, res) => {
    const b = req.body || {};
    const cur = str(b.current_password), next = str(b.new_password);
    if (next.length < 10 || next.length > 128) return res.status(400).json({ error: 'weak_password' });
    if (!(await bcrypt.compare(cur, req.admin.password_hash))) return res.status(401).json({ error: 'invalid_credentials' });
    const hash = await bcrypt.hash(next, 12);
    await pool.query('UPDATE admin_users SET password_hash=$2, updated_at=now() WHERE id=$1', [req.admin.id, hash]);
    await pool.query('UPDATE admin_sessions SET revoked_at=now() WHERE admin_id=$1 AND id<>$2 AND revoked_at IS NULL', [req.admin.id, req.admin.session_id]);
    await audit(req.admin, 'auth.password_changed', 'admin_user', req.admin.id, {}, req);
    res.json({ ok: true });
  }));

  // ---- dashboard stats ----
  router.get('/stats', adminAuth, need('dashboard.view'), ah(async (req, res) => {
    const q = async sql => (await pool.query(sql)).rows[0];
    const [users, posts, stories, comments, messages, likes, reportsOpen, newUsers, signups, modCounts, modAppeals, sanctionsActive] = await Promise.all([
      q(`SELECT count(*)::int total, count(*) FILTER (WHERE moderation_status='active')::int active,
                count(*) FILTER (WHERE moderation_status='disabled')::int disabled, count(*) FILTER (WHERE moderation_status='banned')::int banned,
                count(*) FILTER (WHERE moderation_status='active' AND restricted_until IS NOT NULL AND restricted_until > now())::int restricted
         FROM users`),
      q(`SELECT count(*)::int total, count(*) FILTER (WHERE kind='photo')::int photos, count(*) FILTER (WHERE kind='video')::int videos,
                count(*) FILTER (WHERE kind='reel')::int reels, count(*) FILTER (WHERE kind='text')::int texts,
                count(*) FILTER (WHERE created_at > now() - interval '7 days')::int last7 FROM posts`),
      q(`SELECT count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int active24, count(*)::int total FROM stories`),
      q('SELECT count(*)::int total FROM comments'),
      q('SELECT count(*)::int total FROM messages'),
      q('SELECT count(*)::int total FROM likes'),
      q("SELECT count(*)::int total FROM reports WHERE status IN ('open','reviewing')"),
      q("SELECT count(*)::int n FROM users WHERE created_at > now() - interval '7 days'"),
      pool.query("SELECT to_char(d, 'YYYY-MM-DD') AS day, (SELECT count(*)::int FROM users u WHERE u.created_at::date = d) AS users, (SELECT count(*)::int FROM posts p WHERE p.created_at::date = d) AS posts FROM generate_series(current_date - interval '13 days', current_date, interval '1 day') d ORDER BY d"),
      q("SELECT count(*) FILTER (WHERE status='review')::int AS pending, count(*) FILTER (WHERE status='rejected')::int AS rejected, count(*) FILTER (WHERE status IN ('needs_edit','removed'))::int AS held FROM moderation_items"),
      q("SELECT count(*)::int AS n FROM moderation_appeals WHERE status='open'"),
      q("SELECT count(*)::int AS n FROM user_sanctions WHERE is_active=TRUE AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > now())"),
    ]);
    const top = (await pool.query(
      `SELECT p.id, p.kind, left(p.caption, 80) AS caption, u.username,
              (SELECT count(*)::int FROM likes l WHERE l.post_id=p.id) AS likes,
              (SELECT count(*)::int FROM comments c WHERE c.post_id=p.id) AS comments
       FROM posts p JOIN users u ON u.id=p.user_id
       ORDER BY (SELECT count(*) FROM likes l WHERE l.post_id=p.id) DESC, p.created_at DESC LIMIT 5`)).rows;
    const recent = (await pool.query('SELECT id, username, display_name, created_at FROM users ORDER BY created_at DESC LIMIT 5')).rows;
    const flags = (await pool.query('SELECT key, enabled FROM feature_flags')).rows;
    res.json({
      users: { ...users, new_7d: newUsers.n }, posts, stories, comments: comments.total, messages: messages.total, likes: likes.total,
      reports_open: reportsOpen.total, signups: signups.rows, top_posts: top, recent_users: recent,
      economy: { master: economyMaster(), enabled_flags: economyMaster() ? flags.filter(f => f.enabled).length : 0, total_flags: flags.length },
      moderation: { pending: modCounts.pending, rejected: modCounts.rejected, held: modCounts.held, appeals_open: modAppeals.n, active_sanctions: sanctionsActive.n },
    });
  }));

  // ---- users management ----
  router.get('/users', adminAuth, need('users.view'), ah(async (req, res) => {
    const q = str(req.query.q).trim().slice(0, 60);
    const status = ['active', 'disabled', 'banned', 'restricted'].includes(req.query.status) ? req.query.status : null;
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const where = `WHERE NOT COALESCE(u.is_system,FALSE) AND ($1='' OR u.username ILIKE $2 OR u.display_name ILIKE $2 OR ($1 ~ '^[0-9]+$' AND u.id = $1::int))
      AND ($3::text IS NULL OR
        ($3='restricted' AND u.moderation_status='active' AND u.restricted_until IS NOT NULL AND u.restricted_until > now()) OR
        ($3<>'restricted' AND u.moderation_status=$3))`;
    const total = (await pool.query(`SELECT count(*)::int n FROM users u ${where}`, [q, like, status])).rows[0].n;
    const rows = (await pool.query(
      `SELECT u.id,u.username,u.display_name,u.avatar_url,u.bio,u.is_founder,u.is_private,u.moderation_status,u.moderation_reason,u.moderated_at,u.created_at,
              (u.restricted_until IS NOT NULL AND u.restricted_until > now()) AS is_restricted, u.restricted_until, u.restriction_reason,
              (SELECT count(*)::int FROM posts p WHERE p.user_id=u.id) AS posts,
              (SELECT count(*)::int FROM follows f WHERE f.following_id=u.id) AS followers,
              (SELECT count(*)::int FROM follows f WHERE f.follower_id=u.id) AS following
       FROM users u ${where} ORDER BY u.id DESC LIMIT $4 OFFSET $5`, [q, like, status, limit, off])).rows;
    const c = (await pool.query(
      `SELECT count(*) FILTER (WHERE moderation_status='active' AND NOT (restricted_until IS NOT NULL AND restricted_until > now()))::int active,
              count(*) FILTER (WHERE moderation_status='disabled')::int disabled,
              count(*) FILTER (WHERE moderation_status='active' AND restricted_until IS NOT NULL AND restricted_until > now())::int restricted,
              count(*) FILTER (WHERE moderation_status='banned')::int banned
       FROM users WHERE NOT COALESCE(is_system,FALSE)`)).rows[0];
    res.json({ rows, total, counts: c });
  }));
  // Full profile for the admin detail view: account record, recent posts, reports and the action history.
  router.get('/users/:id', adminAuth, need('users.view'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const u = (await pool.query(
      `SELECT id, username, display_name, avatar_url, bio, is_founder, is_private, moderation_status, moderation_reason, moderated_at, moderated_by,
              restricted_until, restriction_reason, created_at,
              (restricted_until IS NOT NULL AND restricted_until > now()) AS is_restricted,
              (SELECT count(*)::int FROM posts p WHERE p.user_id=users.id) AS posts,
              (SELECT count(*)::int FROM follows f WHERE f.following_id=users.id) AS followers,
              (SELECT count(*)::int FROM follows f WHERE f.follower_id=users.id) AS following
       FROM users WHERE id=$1 AND NOT COALESCE(is_system,FALSE)`, [id])).rows[0];
    if (!u) return res.status(404).json({ error: 'not_found' });
    const [posts, reports, history, sanctions] = await Promise.all([
      pool.query('SELECT id, kind, left(caption, 90) AS caption, media_path, created_at FROM posts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 8', [id]),
      pool.query("SELECT id, target_type, reason, status, priority, created_at FROM reports WHERE target_type='user' AND target_id=$1 ORDER BY created_at DESC LIMIT 8", [String(id)]),
      pool.query("SELECT id, actor_username, action, details, created_at FROM admin_audit_log WHERE target_type='user' AND target_id=$1 ORDER BY created_at DESC LIMIT 20", [String(id)]),
      pool.query('SELECT id, type, reason, is_active, created_at, expires_at, lifted_at FROM user_sanctions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10', [id]),
    ]);
    res.json({ user: u, posts: posts.rows, reports: reports.rows, history: history.rows, sanctions: sanctions.rows });
  }));
  router.post('/users/:id/status', adminAuth, need('users.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const b = req.body || {};
    const want = b.status;
    if (!['active', 'disabled', 'banned', 'restricted'].includes(want)) return res.status(400).json({ error: 'invalid_status' });
    const reason = str(b.reason).trim().slice(0, 300);
    const { rows } = await pool.query('SELECT id, username, is_founder, moderation_status, restricted_until FROM users WHERE id=$1 AND NOT COALESCE(is_system,FALSE)', [id]);
    const u = rows[0];
    if (!u) return res.status(404).json({ error: 'not_found' });
    if (u.is_founder) return res.status(403).json({ error: 'protected_account' });
    const wasRestricted = !!(u.restricted_until && new Date(u.restricted_until) > new Date());

    if (want === 'restricted') {
      // Feature restriction: the account stays active and keeps its current sessions, but posting/uploading is paused.
      const days = Math.min(Math.max(int(b.days, 7), 1), 365);
      if (!reason) return res.status(400).json({ error: 'reason_required' });
      await pool.query(
        "UPDATE users SET restricted_until = now() + ($2 || ' days')::interval, restriction_reason=$3 WHERE id=$1",
        [id, String(days), reason]);
      await audit(req.admin, 'user.restricted', 'user', id, { username: u.username, days, reason }, req);
      return res.json({ ok: true, status: 'restricted', restricted_until_days: days });
    }

    if (want === 'active') {
      // Reactivate (or lift a restriction). Sessions issued before this moment stop working: the user signs in again.
      const prev = u.moderation_status === 'active' && wasRestricted ? 'restricted' : u.moderation_status;
      await pool.query(
        "UPDATE users SET moderation_status='active', moderation_reason=NULL, suspended_until=NULL, moderated_at=now(), moderated_by=$2, restricted_until=NULL, restriction_reason=NULL, token_version=token_version+1 WHERE id=$1",
        [id, req.admin.id]);
      await audit(req.admin, prev === 'active' ? 'user.restriction_lifted' : 'user.reactivated', 'user', id,
        { username: u.username, previous: prev, reason }, req);
      return res.json({ ok: true, status: 'active', reactivated: prev !== 'active', login_required: true });
    }

    // Disable or ban: the account row and all its data stay in the database (never a delete).
    if (!reason) return res.status(400).json({ error: 'reason_required' });
    await pool.query(
      "UPDATE users SET moderation_status=$2, moderation_reason=$3, moderated_at=now(), moderated_by=$4, suspended_until=NULL, restricted_until=NULL, restriction_reason=NULL, token_version=token_version+1 WHERE id=$1",
      [id, want, reason, req.admin.id]);
    await audit(req.admin, 'user.status.' + want, 'user', id, { username: u.username, previous: u.moderation_status, reason, sessions_invalidated: true }, req);
    res.json({ ok: true, status: want });
  }));
  router.delete('/users/:id', adminAuth, need('users.delete'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const { rows } = await pool.query('SELECT id, username, is_founder FROM users WHERE id=$1', [id]);
    const u = rows[0];
    if (!u) return res.status(404).json({ error: 'not_found' });
    if (u.is_founder) return res.status(403).json({ error: 'protected_account' });
    const reason = str((req.body || {}).reason).trim().slice(0, 300);
    await pool.query('DELETE FROM users WHERE id=$1', [id]);
    await audit(req.admin, 'user.delete', 'user', id, { username: u.username, reason }, req);
    res.json({ ok: true });
  }));

  // ---- content moderation ----
  router.get('/posts', adminAuth, need('content.view'), ah(async (req, res) => {
    const q = str(req.query.q).trim().slice(0, 60);
    const kind = ['photo', 'video', 'reel', 'text'].includes(req.query.kind) ? req.query.kind : null;
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const where = `WHERE ($1='' OR p.caption ILIKE $2 OR u.username ILIKE $2) AND ($3::text IS NULL OR p.kind=$3)`;
    const total = (await pool.query(`SELECT count(*)::int n FROM posts p JOIN users u ON u.id=p.user_id ${where}`, [q, like, kind])).rows[0].n;
    const rows = (await pool.query(
      `SELECT p.id,p.kind,left(p.caption,160) AS caption,p.media_path,p.created_at,u.id AS user_id,u.username,u.display_name,
              (SELECT count(*)::int FROM likes l WHERE l.post_id=p.id) AS likes,
              (SELECT count(*)::int FROM comments c WHERE c.post_id=p.id) AS comments
       FROM posts p JOIN users u ON u.id=p.user_id ${where} ORDER BY p.created_at DESC LIMIT $4 OFFSET $5`, [q, like, kind, limit, off])).rows;
    res.json({ rows, total });
  }));
  router.delete('/posts/:id', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const { rows } = await pool.query('DELETE FROM posts WHERE id=$1 RETURNING id, user_id, kind, caption, media_path', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'post.delete', 'post', req.params.id, { user_id: rows[0].user_id, kind: rows[0].kind, caption: left(rows[0].caption, 80), reason: str((req.body || {}).reason).slice(0, 200) }, req);
    res.json({ ok: true });
  }));
  const left = (s, n) => str(s).slice(0, n);

  router.get('/comments', adminAuth, need('content.view'), ah(async (req, res) => {
    const q = str(req.query.q).trim().slice(0, 60);
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const where = `WHERE ($1='' OR c.body ILIKE $2 OR u.username ILIKE $2)`;
    const total = (await pool.query(`SELECT count(*)::int n FROM comments c JOIN users u ON u.id=c.user_id ${where}`, [q, like])).rows[0].n;
    const rows = (await pool.query(
      `SELECT c.id, c.post_id, left(c.body, 240) AS body, c.created_at, c.user_id, u.username, u.display_name
       FROM comments c JOIN users u ON u.id=c.user_id ${where} ORDER BY c.created_at DESC LIMIT $3 OFFSET $4`, [q, like, limit, off])).rows;
    res.json({ rows, total });
  }));
  router.delete('/comments/:id', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const { rows } = await pool.query('DELETE FROM comments WHERE id=$1 RETURNING id, post_id, user_id, left(body,80) AS body', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'comment.delete', 'comment', id, { post_id: rows[0].post_id, user_id: rows[0].user_id, body: rows[0].body }, req);
    res.json({ ok: true });
  }));

  router.get('/stories', adminAuth, need('content.view'), ah(async (req, res) => {
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const total = (await pool.query('SELECT count(*)::int n FROM stories')).rows[0].n;
    const rows = (await pool.query(
      `SELECT s.id,s.media_path,s.content_type,s.created_at,u.id AS user_id,u.username,u.display_name,
              (s.created_at > now() - interval '24 hours') AS active,
              (SELECT count(*)::int FROM story_views v WHERE v.story_id=s.id) AS views
       FROM stories s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT $1 OFFSET $2`, [limit, off])).rows;
    res.json({ rows, total });
  }));
  router.delete('/stories/:id', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const { rows } = await pool.query('DELETE FROM stories WHERE id=$1 RETURNING id, user_id', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'story.delete', 'story', req.params.id, { user_id: rows[0].user_id }, req);
    res.json({ ok: true });
  }));

  // ---- reports ----
  router.get('/reports', adminAuth, need('reports.view'), ah(async (req, res) => {
    const status = ['open', 'reviewing', 'resolved', 'dismissed'].includes(req.query.status) ? req.query.status : null;
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const total = (await pool.query('SELECT count(*)::int n FROM reports WHERE ($1::text IS NULL OR status=$1)', [status])).rows[0].n;
    const rows = (await pool.query(
      `SELECT r.id,r.target_type,r.target_id,r.reason,r.details,r.status,r.resolution_note,r.created_at,r.resolved_at,
              u.username AS reporter_username, a.username AS resolved_by_username
       FROM reports r LEFT JOIN users u ON u.id=r.reporter_id LEFT JOIN admin_users a ON a.id=r.resolved_by
       WHERE ($1::text IS NULL OR r.status=$1) ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`, [status, limit, off])).rows;
    res.json({ rows, total });
  }));
  router.patch('/reports/:id', adminAuth, need('reports.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const b = req.body || {};
    if (!['open', 'reviewing', 'resolved', 'dismissed'].includes(b.status)) return res.status(400).json({ error: 'invalid_status' });
    const note = str(b.resolution_note).trim().slice(0, 500);
    const done = b.status === 'resolved' || b.status === 'dismissed';
    const { rows } = await pool.query(
      `UPDATE reports SET status=$2, resolution_note=$3, resolved_by=$4, resolved_at=CASE WHEN $5 THEN now() ELSE NULL END
       WHERE id=$1 RETURNING id, target_type, target_id, status`, [id, b.status, note || null, done ? req.admin.id : null, done]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'report.' + b.status, 'report', id, { target_type: rows[0].target_type, target_id: rows[0].target_id, note }, req);
    res.json({ ok: true });
  }));

  // ---- content moderation queue, appeals & sanctions (progressive; bans are human decisions) ----
  const reasonDetails = codes => (Array.isArray(codes) ? codes : []).map(code => ({ code, ...(REASONS[code] || {}) }));
  router.get('/moderation/items', adminAuth, need('content.view'), ah(async (req, res) => {
    const status = ['approved', 'rejected', 'needs_edit', 'review', 'removed'].includes(req.query.status) ? req.query.status : null;
    const severity = ['none', 'low', 'medium', 'high', 'critical'].includes(req.query.severity) ? req.query.severity : null;
    const type = ['post', 'comment', 'story', 'profile', 'message'].includes(req.query.content_type) ? req.query.content_type : null;
    const category = str(req.query.category).trim().slice(0, 40) || null;
    const q = str(req.query.q).trim().slice(0, 60);
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const where = `WHERE ($1::text IS NULL OR m.status=$1) AND ($2::text IS NULL OR m.severity=$2)
      AND ($3::text IS NULL OR m.content_type=$3) AND ($4::text IS NULL OR $4 = ANY(m.categories))
      AND ($5='' OR m.text_snapshot ILIKE $6 OR m.username ILIKE $6)`;
    const params = [status, severity, type, category, q, like];
    const total = (await pool.query(`SELECT count(*)::int n FROM moderation_items m ${where}`, params)).rows[0].n;
    const rows = (await pool.query(
      `SELECT m.*, (SELECT count(*)::int FROM moderation_appeals a WHERE a.item_id=m.id AND a.status='open') AS open_appeals
       FROM moderation_items m ${where} ORDER BY m.created_at DESC LIMIT $7 OFFSET $8`, [...params, limit, off])).rows;
    const counts = {};
    for (const c of (await pool.query('SELECT status, count(*)::int n FROM moderation_items GROUP BY status')).rows) counts[c.status] = c.n;
    const appealsOpen = (await pool.query("SELECT count(*)::int n FROM moderation_appeals WHERE status='open'")).rows[0].n;
    res.json({ rows: rows.map(r => ({ ...r, reasons_detail: reasonDetails(r.reasons) })), total, counts, appeals_open: appealsOpen });
  }));

  const MOD_ACTIONS = { approve: 'approved', restore: 'approved', reject: 'rejected', remove: 'removed', needs_edit: 'needs_edit', review: 'review' };
  router.post('/moderation/items/:id/decision', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const b = req.body || {};
    const action = str(b.action);
    const toStatus = MOD_ACTIONS[action];
    if (!toStatus) return res.status(400).json({ error: 'invalid_action' });
    const note = str(b.note).trim().slice(0, 500);
    const item = (await pool.query('SELECT * FROM moderation_items WHERE id=$1', [id])).rows[0];
    if (!item) return res.status(404).json({ error: 'not_found' });
    let published = false;
    if (toStatus === 'approved') {
      const info = await mod.publishItem(item);
      published = !!(info && info.published);
    } else if (item.content_id && ['post', 'comment', 'story'].includes(item.content_type)) {
      await mod.setContentStatus(item.content_type, item.content_id, toStatus);
    } else if (item.payload && ['post', 'comment', 'story'].includes(item.payload.target_type) && item.payload.target_id) {
      // report-sourced item (content_id intentionally null): apply the decision to the reported target
      await mod.setContentStatus(item.payload.target_type, item.payload.target_id, toStatus);
    }
    const decisionWord = toStatus === 'approved' ? 'accepted' : (toStatus === 'rejected' ? 'rejected' : (toStatus === 'needs_edit' ? 'needs_edit' : 'review'));
    await pool.query(
      `UPDATE moderation_items SET status=$2, decision=$3, reviewed_by=$4, reviewed_at=now(), review_note=$5,
              is_published=CASE WHEN $2='approved' THEN $6 ELSE FALSE END, updated_at=now() WHERE id=$1`,
      [id, toStatus, decisionWord, req.admin.id, note || null, published]);
    await mod.decisionLog({ itemId: id, adminId: req.admin.id, actorUsername: req.admin.username, actorRole: req.admin.role, action, fromStatus: item.status, toStatus, note });
    await audit(req.admin, 'moderation.' + action, 'moderation_item', id, { content_type: item.content_type, content_id: item.content_id, user_id: item.user_id, to_status: toStatus, published, note }, req);
    res.json({ ok: true, id, status: toStatus, published });
  }));

  router.get('/moderation/appeals', adminAuth, need('content.view'), ah(async (req, res) => {
    const status = ['open', 'accepted', 'rejected'].includes(req.query.status) ? req.query.status : null;
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const total = (await pool.query('SELECT count(*)::int n FROM moderation_appeals WHERE ($1::text IS NULL OR status=$1)', [status])).rows[0].n;
    const rows = (await pool.query(
      `SELECT a.id,a.item_id,a.user_id,a.message,a.status,a.resolution_note,a.created_at,a.resolved_at,
              m.content_type,m.content_id,m.status AS item_status,m.decision,m.severity,m.categories,m.reasons,m.text_snapshot,
              u.username,u.display_name, adm.username AS resolved_by_username
       FROM moderation_appeals a JOIN moderation_items m ON m.id=a.item_id
       LEFT JOIN users u ON u.id=a.user_id LEFT JOIN admin_users adm ON adm.id=a.resolved_by
       WHERE ($1::text IS NULL OR a.status=$1) ORDER BY a.created_at DESC LIMIT $2 OFFSET $3`, [status, limit, off])).rows;
    res.json({ rows: rows.map(r => ({ ...r, reasons_detail: reasonDetails(r.reasons) })), total });
  }));

  router.post('/moderation/appeals/:id/resolve', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const b = req.body || {};
    if (!['accepted', 'rejected'].includes(b.decision)) return res.status(400).json({ error: 'invalid_decision' });
    const note = str(b.note).trim().slice(0, 500);
    const appeal = (await pool.query(
      `SELECT a.*, m.content_type, m.status AS item_status FROM moderation_appeals a
       JOIN moderation_items m ON m.id=a.item_id WHERE a.id=$1`, [id])).rows[0];
    if (!appeal) return res.status(404).json({ error: 'not_found' });
    if (appeal.status !== 'open') return res.status(409).json({ error: 'already_resolved' });
    let published = false;
    if (b.decision === 'accepted') {
      const item = (await pool.query('SELECT * FROM moderation_items WHERE id=$1', [appeal.item_id])).rows[0];
      const info = await mod.publishItem(item);
      published = !!(info && info.published);
      await pool.query(
        `UPDATE moderation_items SET status='approved', is_published=$2, appeal_status='accepted', reviewed_by=$3,
                reviewed_at=now(), review_note=$4, updated_at=now() WHERE id=$1`,
        [item.id, published, req.admin.id, note || 'appeal accepted']);
      const linked = (await pool.query('SELECT id FROM user_sanctions WHERE item_id=$1 AND is_active=TRUE AND lifted_at IS NULL', [item.id])).rows;
      for (const l of linked) await mod.liftSanction(l.id, req.admin.id, 'appeal accepted');
      await mod.decisionLog({ itemId: item.id, adminId: req.admin.id, actorUsername: req.admin.username, actorRole: req.admin.role, action: 'appeal_accepted', fromStatus: item.status, toStatus: 'approved', note });
    } else {
      await pool.query("UPDATE moderation_items SET appeal_status='rejected', updated_at=now() WHERE id=$1", [appeal.item_id]);
      await mod.decisionLog({ itemId: appeal.item_id, adminId: req.admin.id, actorUsername: req.admin.username, actorRole: req.admin.role, action: 'appeal_rejected', fromStatus: appeal.item_status, toStatus: appeal.item_status, note });
    }
    await pool.query("UPDATE moderation_appeals SET status=$2, resolution_note=$3, resolved_by=$4, resolved_at=now() WHERE id=$1",
      [id, b.decision, note || null, req.admin.id]);
    await audit(req.admin, 'moderation.appeal.' + b.decision, 'moderation_appeal', id, { item_id: appeal.item_id, published, note }, req);
    res.json({ ok: true, id, status: b.decision, published });
  }));

  router.get('/moderation/sanctions', adminAuth, need('content.view'), ah(async (req, res) => {
    const activeOnly = req.query.active === '1' || req.query.active === 'true';
    const userId = req.query.user_id !== undefined ? int(req.query.user_id, -1) : null;
    const limit = Math.min(Math.max(int(req.query.limit, 25), 1), 100);
    const off = Math.max(int(req.query.offset, 0), 0);
    const where = `WHERE ($1::boolean = FALSE OR (s.is_active=TRUE AND s.lifted_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())))
      AND ($2::int IS NULL OR s.user_id=$2)`;
    const total = (await pool.query(`SELECT count(*)::int n FROM user_sanctions s ${where}`, [activeOnly, userId])).rows[0].n;
    const rows = (await pool.query(
      `SELECT s.*, u.username, u.display_name, u.moderation_status AS account_status
       FROM user_sanctions s JOIN users u ON u.id=s.user_id ${where}
       ORDER BY s.created_at DESC LIMIT $3 OFFSET $4`, [activeOnly, userId, limit, off])).rows;
    res.json({ rows, total });
  }));

  router.post('/moderation/sanctions', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const b = req.body || {};
    const userId = int(b.user_id, -1);
    const type = ['warning', 'content_removal', 'feature_restriction', 'suspension', 'ban'].includes(b.type) ? b.type : null;
    if (userId <= 0 || !type) return res.status(400).json({ error: 'invalid_sanction' });
    const perms = permsOf(req.admin);
    if (type === 'ban' && !perms.includes('users.manage')) return res.status(403).json({ error: 'forbidden', required: 'users.manage' });
    const hours = b.hours !== undefined && b.hours !== null && b.hours !== '' ? Math.min(Math.max(Number(b.hours) || 0, 0), 24 * 365) : null;
    if (type === 'suspension' && !hours && !perms.includes('users.manage')) return res.status(400).json({ error: 'hours_required' });
    const reason = str(b.reason).trim().slice(0, 300);
    if (!reason) return res.status(400).json({ error: 'reason_required' });
    const u = (await pool.query('SELECT id, username, is_founder, moderation_status FROM users WHERE id=$1', [userId])).rows[0];
    if (!u) return res.status(404).json({ error: 'not_found' });
    if (u.is_founder) return res.status(403).json({ error: 'protected_account' });
    const itemId = b.item_id !== undefined && b.item_id !== null ? int(b.item_id, -1) : null;
    const s = await mod.applySanction({
      userId, type, reason, itemId: itemId && itemId > 0 ? itemId : null, source: 'human',
      issuedBy: req.admin.id, issuedByUsername: req.admin.username, hours: type === 'ban' ? null : hours,
      categories: Array.isArray(b.categories) ? b.categories.slice(0, 8) : [],
    });
    if (type === 'suspension' || type === 'ban') {
      await pool.query('UPDATE users SET moderated_by=$2, moderated_at=now() WHERE id=$1', [userId, req.admin.id]);
    }
    if (itemId && itemId > 0) {
      await mod.decisionLog({ itemId, adminId: req.admin.id, actorUsername: req.admin.username, actorRole: req.admin.role, action: 'sanction_' + type, note: reason });
    }
    await audit(req.admin, 'sanction.' + type, 'user', userId, { username: u.username, type, hours, reason, sanction_id: s.id, item_id: itemId }, req);
    res.status(201).json(s);
  }));

  router.post('/moderation/sanctions/:id/lift', adminAuth, need('content.moderate'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const note = str((req.body || {}).note).trim().slice(0, 300);
    const s = await mod.liftSanction(id, req.admin.id, note || 'lifted by admin');
    if (!s) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'sanction.lift', 'user_sanction', id, { user_id: s.user_id, type: s.type, note }, req);
    res.json({ ok: true, id, lifted: true });
  }));

  router.get('/moderation/users/:id', adminAuth, need('content.view'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const user = (await pool.query(
      'SELECT id,username,display_name,moderation_status,moderation_reason,suspended_until,restricted_until,restriction_reason,created_at FROM users WHERE id=$1', [id])).rows[0];
    if (!user) return res.status(404).json({ error: 'not_found' });
    const items = (await pool.query(
      'SELECT id,content_type,content_id,status,decision,severity,categories,reasons,text_snapshot,media_path,media_type,created_at,reviewed_at,review_note FROM moderation_items WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [id])).rows;
    const sanctions = (await pool.query('SELECT * FROM user_sanctions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [id])).rows;
    res.json({ user, items: items.map(r => ({ ...r, reasons_detail: reasonDetails(r.reasons) })), sanctions });
  }));

  // ---- communities ----
  router.get('/communities', adminAuth, need('communities.view'), ah(async (req, res) => {
    const rows = (await pool.query(
      `SELECT c.id,c.slug,c.name,c.description,c.kind,c.visibility,c.is_active,c.created_at,
              u.username AS owner_username, (SELECT count(*)::int FROM community_members m WHERE m.community_id=c.id) AS members
       FROM communities c LEFT JOIN users u ON u.id=c.owner_id ORDER BY c.created_at DESC LIMIT 200`)).rows;
    res.json({ rows });
  }));
  router.post('/communities', adminAuth, need('communities.manage'), ah(async (req, res) => {
    const b = req.body || {};
    const slug = str(b.slug).trim().toLowerCase();
    const name = str(b.name).trim().slice(0, 80);
    const desc = str(b.description).trim().slice(0, 500);
    const kind = ['group', 'tag'].includes(b.kind) ? b.kind : 'group';
    const visibility = ['public', 'private'].includes(b.visibility) ? b.visibility : 'public';
    if (!/^[a-z0-9-]{2,40}$/.test(slug)) return res.status(400).json({ error: 'invalid_slug' });
    if (!name) return res.status(400).json({ error: 'name_required' });
    try {
      const { rows } = await pool.query(
        'INSERT INTO communities(slug,name,description,kind,visibility,owner_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [slug, name, desc, kind, visibility, ['owner', 'admin'].includes(req.admin.role) ? null : null]);
      await audit(req.admin, 'community.create', 'community', rows[0].id, { slug, name, kind, visibility }, req);
      res.status(201).json(rows[0]);
    } catch (e) { if (e.code === '23505') return res.status(409).json({ error: 'slug_taken' }); throw e; }
  }));
  router.patch('/communities/:id', adminAuth, need('communities.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const b = req.body || {};
    const fields = [];
    const vals = [id];
    const add = (col, v) => { vals.push(v); fields.push(col + '=$' + vals.length); };
    if (b.name !== undefined) { const v = str(b.name).trim().slice(0, 80); if (!v) return res.status(400).json({ error: 'name_required' }); add('name', v); }
    if (b.description !== undefined) add('description', str(b.description).trim().slice(0, 500));
    if (b.kind !== undefined) { if (!['group', 'tag'].includes(b.kind)) return res.status(400).json({ error: 'invalid_kind' }); add('kind', b.kind); }
    if (b.visibility !== undefined) { if (!['public', 'private'].includes(b.visibility)) return res.status(400).json({ error: 'invalid_visibility' }); add('visibility', b.visibility); }
    if (b.is_active !== undefined) add('is_active', !!b.is_active);
    if (!fields.length) return res.status(400).json({ error: 'no_fields' });
    const { rows } = await pool.query('UPDATE communities SET ' + fields.join(', ') + ' WHERE id=$1 RETURNING *', vals);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'community.update', 'community', id, { changes: b }, req);
    res.json(rows[0]);
  }));
  router.delete('/communities/:id', adminAuth, need('communities.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const { rows } = await pool.query('DELETE FROM communities WHERE id=$1 RETURNING id, slug, name', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    await audit(req.admin, 'community.delete', 'community', id, rows[0], req);
    res.json({ ok: true });
  }));

  // ---- admins & permissions ----
  router.get('/admins', adminAuth, need('admins.view'), ah(async (req, res) => {
    const { rows } = await pool.query('SELECT id,username,display_name,role,permissions,is_active,totp_enabled,last_login_at,created_at FROM admin_users ORDER BY id');
    res.json({ rows: rows.map(pubAdmin), roles: ROLES, role_perms: ROLE_PERMS, all_permissions: ALL_PERMS });
  }));
  const cleanPerms = list => Array.isArray(list) ? [...new Set(list.filter(p => ALL_PERMS.includes(p)))] : null;
  router.post('/admins', adminAuth, need('admins.manage'), ah(async (req, res) => {
    const b = req.body || {};
    const username = str(b.username).trim().toLowerCase();
    const password = str(b.password);
    const role = ROLES.includes(b.role) ? b.role : 'moderator';
    const display_name = str(b.display_name).trim().slice(0, 60) || username;
    if (!/^[a-z0-9_.-]{3,30}$/.test(username)) return res.status(400).json({ error: 'invalid_username' });
    if (password.length < 10 || password.length > 128) return res.status(400).json({ error: 'weak_password' });
    if (role === 'owner' && req.admin.role !== 'owner') return res.status(403).json({ error: 'forbidden' });
    const perms = cleanPerms(b.permissions) || (role === 'owner' ? [] : ROLE_PERMS[role]);
    const hash = await bcrypt.hash(password, 12);
    try {
      const { rows } = await pool.query(
        'INSERT INTO admin_users(username,display_name,password_hash,role,permissions,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [username, display_name, hash, role, role === 'owner' && !b.permissions ? ALL_PERMS : perms, req.admin.id]);
      await audit(req.admin, 'admin.create', 'admin_user', rows[0].id, { username, role, permissions: rows[0].permissions }, req);
      res.status(201).json(pubAdmin(rows[0]));
    } catch (e) { if (e.code === '23505') return res.status(409).json({ error: 'username_taken' }); throw e; }
  }));
  router.patch('/admins/:id', adminAuth, need('admins.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const b = req.body || {};
    const { rows } = await pool.query('SELECT * FROM admin_users WHERE id=$1', [id]);
    const target = rows[0];
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (target.role === 'owner' && target.id !== req.admin.id) return res.status(403).json({ error: 'cannot_modify_owner' });
    if (target.id === req.admin.id && (b.is_active === false || (b.role && b.role !== 'owner' && target.role === 'owner'))) return res.status(400).json({ error: 'cannot_demote_self' });
    const sets = []; const vals = [id];
    const add = (col, v) => { vals.push(v); sets.push(col + '=$' + vals.length); };
    if (b.display_name !== undefined) add('display_name', str(b.display_name).trim().slice(0, 60) || target.display_name);
    if (b.is_active !== undefined) add('is_active', !!b.is_active);
    if (b.role !== undefined) {
      if (!ROLES.includes(b.role)) return res.status(400).json({ error: 'invalid_role' });
      if (b.role === 'owner' && req.admin.role !== 'owner') return res.status(403).json({ error: 'forbidden' });
      add('role', b.role);
      const perms = cleanPerms(b.permissions) || (b.role === 'owner' ? ALL_PERMS : ROLE_PERMS[b.role]);
      add('permissions', perms);
    } else if (b.permissions !== undefined) {
      if (target.role === 'owner' && req.admin.role !== 'owner') return res.status(403).json({ error: 'forbidden' });
      add('permissions', cleanPerms(b.permissions) || []);
    }
    if (sets.length) {
      sets.push('updated_at=now()');
      await pool.query('UPDATE admin_users SET ' + sets.join(', ') + ' WHERE id=$1', vals);
      if (b.is_active === false) await pool.query('UPDATE admin_sessions SET revoked_at=now() WHERE admin_id=$1 AND revoked_at IS NULL', [id]);
      await audit(req.admin, 'admin.update', 'admin_user', id, { username: target.username, changes: b }, req);
    }
    const fresh = (await pool.query('SELECT * FROM admin_users WHERE id=$1', [id])).rows[0];
    res.json(pubAdmin(fresh));
  }));
  router.post('/admins/:id/revoke-sessions', adminAuth, need('admins.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    await pool.query('UPDATE admin_sessions SET revoked_at=now() WHERE admin_id=$1 AND revoked_at IS NULL AND id<>$2', [id, req.admin.session_id]);
    await audit(req.admin, 'admin.sessions_revoked', 'admin_user', id, {}, req);
    res.json({ ok: true });
  }));
  router.delete('/admins/:id', adminAuth, need('admins.manage'), ah(async (req, res) => {
    const id = int(req.params.id, -1);
    const { rows } = await pool.query('SELECT id, username, role FROM admin_users WHERE id=$1', [id]);
    const target = rows[0];
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (target.id === req.admin.id) return res.status(400).json({ error: 'cannot_delete_self' });
    if (target.role === 'owner') return res.status(403).json({ error: 'cannot_delete_owner' });
    await pool.query('DELETE FROM admin_users WHERE id=$1', [id]);
    await audit(req.admin, 'admin.delete', 'admin_user', id, { username: target.username, role: target.role }, req);
    res.json({ ok: true });
  }));

  // ---- app settings ----
  router.get('/settings', adminAuth, need('settings.view'), ah(async (req, res) => {
    await pool.query(`INSERT INTO app_settings(key,value) SELECT key, value::jsonb FROM jsonb_each($1::jsonb) ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify(SETTING_DEFAULTS)]);
    res.json({ settings: await loadSettings(pool) });
  }));
  router.put('/settings', adminAuth, need('settings.manage'), ah(async (req, res) => {
    const body = req.body || {};
    const before = await loadSettings(pool);
    const next = { ...before };
    for (const [k, v] of Object.entries(body)) {
      if (!(k in SETTING_DEFAULTS)) return res.status(400).json({ error: 'unknown_setting', key: k });
      if (typeof SETTING_DEFAULTS[k] === 'boolean') {
        if (typeof v !== 'boolean') return res.status(400).json({ error: 'invalid_value', key: k });
        next[k] = v;
      } else if (k === 'default_language') {
        if (!['ar', 'en'].includes(v)) return res.status(400).json({ error: 'invalid_value', key: k });
        next[k] = v;
      } else if (k === 'privacy_who_can_message') {
        if (!['everyone', 'followers'].includes(v)) return res.status(400).json({ error: 'invalid_value', key: k });
        next[k] = v;
      }
    }
    for (const k of Object.keys(SETTING_DEFAULTS)) {
      await pool.query('INSERT INTO app_settings(key,value,updated_by,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT (key) DO UPDATE SET value=$2, updated_by=$3, updated_at=now()', [k, JSON.stringify(next[k]), req.admin.id]);
    }
    await audit(req.admin, 'settings.update', 'app_settings', null, { before, after: next }, req);
    res.json({ settings: next });
  }));

  // ---- audit log (append-only from the API: read + no delete) ----
  router.get('/audit', adminAuth, need('audit.view'), ah(async (req, res) => {
    const limit = Math.min(Math.max(int(req.query.limit, 50), 1), 200);
    const off = Math.max(int(req.query.offset, 0), 0);
    const action = str(req.query.action).trim().slice(0, 60);
    const total = (await pool.query('SELECT count(*)::int n FROM admin_audit_log WHERE ($1=\'\' OR action ILIKE $2)', [action, action + '%'])).rows[0].n;
    const rows = (await pool.query(
      `SELECT id, admin_id, actor_username, action, target_type, target_id, details, ip, created_at
       FROM admin_audit_log WHERE ($1='' OR action ILIKE $2) ORDER BY id DESC LIMIT $3 OFFSET $4`, [action, action + '%', limit, off])).rows;
    res.json({ rows, total });
  }));

  // ---- economy overview (read-only while locked) + flags ----
  router.get('/economy/overview', adminAuth, need('economy.view'), ah(async (req, res) => {
    const flagsRaw = (await pool.query('SELECT key, enabled, label, description, category FROM feature_flags ORDER BY category, key')).rows;
    const master = economyMaster();
    const flags = flagsRaw.map(f => ({ ...f, effective: master && f.enabled }));
    const plans = (await pool.query('SELECT id, code, name, tier, features, price_cents, currency, billing_period, is_active FROM plans ORDER BY id')).rows;
    const gifts = (await pool.query('SELECT id, code, name, icon, price_cents, is_active FROM gifts ORDER BY id')).rows;
    const counts = (await pool.query(
      `SELECT (SELECT count(*)::int FROM subscriptions) AS subscriptions,
              (SELECT count(*)::int FROM wallets) AS wallets,
              (SELECT count(*)::int FROM wallet_transactions) AS wallet_transactions,
              (SELECT count(*)::int FROM promotions) AS promotions,
              (SELECT count(*)::int FROM revenue_entries) AS revenue_entries`)).rows[0];
    const revenue = (await pool.query('SELECT COALESCE(sum(amount_cents),0)::bigint AS total_cents FROM revenue_entries')).rows[0];
    res.json({
      master_enabled: master, locked: !master, flags, plans, gifts, counts,
      revenue_total_cents: Number(revenue.total_cents || 0), currency: null,
      notice: 'جميع الميزات المالية مغلقة. لا توجد بوابة دفع ولا أرصدة حقيقية.',
    });
  }));
  router.put('/economy/flags/:key', adminAuth, need('economy.manage'), ah(async (req, res) => {
    const key = str(req.params.key);
    if (!ECONOMY_KEYS.includes(key)) return res.status(404).json({ error: 'unknown_flag' });
    if (!economyMaster()) {
      await audit(req.admin, 'economy.flag_blocked', 'feature_flag', key, { requested: (req.body || {}).enabled }, req);
      return res.status(403).json({ error: 'economy_locked', message: 'ECONOMY_ENABLED is off; financial features cannot be enabled.' });
    }
    if (str((req.body || {}).confirm) !== 'ENABLE ECONOMY') return res.status(400).json({ error: 'confirm_required' });
    const enabled = !!(req.body || {}).enabled;
    const { rows } = await pool.query('UPDATE feature_flags SET enabled=$2, updated_by=$3, updated_at=now() WHERE key=$1 RETURNING key, enabled', [key, enabled, req.admin.id]);
    await audit(req.admin, 'economy.flag_update', 'feature_flag', key, { enabled }, req);
    res.json(rows[0]);
  }));

  // ---- SOCIA System Health (Self-Healing & Autonomous Monitoring) ----
  const selfhealOf = req => (req.app.locals && req.app.locals.selfheal) || null;
  router.get('/system-health', adminAuth, need('dashboard.view'), ah(async (req, res) => {
    const engine = selfhealOf(req);
    if (!engine) return res.status(503).json({ error: 'monitoring_unavailable' });
    const snap = await engine.snapshot();
    res.json({ ...snap, version: engine.state.version, previous_version: (snap.releases && snap.releases.previous) || null });
  }));
  router.post('/system-health/monitor', adminAuth, need('settings.manage'), ah(async (req, res) => {
    const engine = selfhealOf(req); if (!engine) return res.status(503).json({ error: 'monitoring_unavailable' });
    const metrics = await engine.monitorOnce();
    await audit(req.admin, 'selfheal.monitor_tick', 'system', null, {}, req);
    res.json({ ok: true, metrics });
  }));
  router.post('/system-health/actions/:action', adminAuth, need('settings.manage'), ah(async (req, res) => {
    const engine = selfhealOf(req); if (!engine) return res.status(503).json({ error: 'monitoring_unavailable' });
    const action = str(req.params.action);
    if (!REPAIR_CATALOG[action]) return res.status(404).json({ error: 'unknown_action' });
    const b = req.body || {};
    if (str(b.confirm) !== 'RUN') return res.status(400).json({ error: 'confirm_required' });
    const actor = 'admin:' + req.admin.username;
    const result = await engine.manualRepair(action, actor, { resetCircuit: !!b.reset_circuit, requiresApproval: false, approvedBy: actor });
    await audit(req.admin, 'selfheal.manual_' + action, 'system', action, { result_status: result && result.status, ok: !!(result && result.ok) }, req);
    res.json(result);
  }));
  router.post('/system-health/approvals/:id', adminAuth, need('settings.manage'), ah(async (req, res) => {
    const engine = selfhealOf(req); if (!engine) return res.status(503).json({ error: 'monitoring_unavailable' });
    const id = int(req.params.id, 0); const decision = str((req.body || {}).decision);
    if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'invalid_decision' });
    const out = await engine.decideApproval(id, decision, 'admin:' + req.admin.username, str((req.body || {}).note).slice(0, 200));
    if (!out) return res.status(404).json({ error: 'approval_not_found' });
    await audit(req.admin, 'selfheal.approval_' + decision, 'system_approval', id, { action: out.approval.action }, req);
    res.json(out);
  }));
  router.post('/system-health/reset-circuit', adminAuth, need('settings.manage'), ah(async (req, res) => {
    const engine = selfhealOf(req); if (!engine) return res.status(503).json({ error: 'monitoring_unavailable' });
    const action = str((req.body || {}).action);
    if (!REPAIR_CATALOG[action]) return res.status(404).json({ error: 'unknown_action' });
    await engine.resetCircuit(action, 'admin:' + req.admin.username);
    await audit(req.admin, 'selfheal.circuit_reset', 'system', action, {}, req);
    res.json({ ok: true });
  }));

  async function bootstrapOwner() {
    const username = str(env.ADMIN_OWNER_USERNAME).trim().toLowerCase();
    const password = str(env.ADMIN_OWNER_PASSWORD);
    if (!username || !password) return null;
    if (password.length < 10) { log.warn && log.warn('[admin] ADMIN_OWNER_PASSWORD too short; owner not created'); return null; }
    const existing = await pool.query("SELECT id FROM admin_users WHERE role='owner' LIMIT 1");
    if (existing.rows[0]) return null;
    const hash = await bcrypt.hash(password, 12);
    const secret = /^[A-Z2-7]{16,}$/i.test(str(env.ADMIN_OWNER_TOTP_SECRET)) ? str(env.ADMIN_OWNER_TOTP_SECRET).toUpperCase() : null;
    const { rows } = await pool.query(
      `INSERT INTO admin_users(username,display_name,password_hash,role,permissions,totp_secret,totp_enabled)
       VALUES($1,$2,$3,'owner',$4,$5,$6) RETURNING id, username, totp_enabled`,
      [username, str(env.ADMIN_OWNER_NAME).slice(0, 60) || 'SOCIA Owner', hash, ALL_PERMS, secret, !!secret]);
    await audit(null, 'admin.owner_bootstrapped', 'admin_user', rows[0].id, { username, twofa: !!secret });
    log.log('[admin] owner account bootstrapped (2FA ' + (secret ? 'enabled' : 'not set yet') + ')');
    return rows[0];
  }

  return { router, bootstrapOwner, ALL_PERMS, ROLE_PERMS, loadSettings, permsOf, adminAuth, need, audit };
}

module.exports = { createAdmin, ALL_PERMS, ROLE_PERMS, ROLES, SETTING_DEFAULTS, ECONOMY_KEYS, loadSettings };
