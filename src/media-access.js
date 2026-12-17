'use strict';
// Media access policy for SOCIA.
// Public media (approved posts/stories of public accounts, avatars, conversation icons) stays publicly
// cacheable. Private media (chat attachments, private-account or unapproved posts/stories) is only served
// with either a short-lived HMAC-signed URL (?e=&s=) or an authenticated request from someone allowed
// to see it. Scope is derived from the live rows, so toggling an account to private immediately protects
// media that was uploaded earlier; no backfill is required for existing data.
const crypto = require('crypto');

const DEFAULT_TTL_SEC = 900;

function hmac(secret, data) {
  return crypto.createHmac('sha256', String(secret || '')).update(data).digest('hex');
}

function signMediaName(name, { secret, ttlSec = DEFAULT_TTL_SEC, nowMs = Date.now() } = {}) {
  const ttl = Math.max(1, Math.floor(Number(ttlSec) || DEFAULT_TTL_SEC));
  const e = Math.floor(nowMs / 1000) + ttl;
  const s = hmac(secret, `media:${name}:${e}`);
  return { e, s };
}

function verifyMediaSignature(name, e, s, { secret, nowMs = Date.now() } = {}) {
  const rawE = String(e === undefined || e === null ? '' : e);
  if (!/^\d{1,12}$/.test(rawE)) return false;
  if (typeof s !== 'string' || !/^[a-f0-9]{64}$/i.test(s)) return false;
  const exp = Number(rawE);
  const now = Math.floor(nowMs / 1000);
  // A link expires at the whole second it advertises, never one second later. `<=` closes the rounding
  // leak where a URL issued with ttl=2 stayed fetchable for up to 1s past its lifetime (audit S4).
  if (exp <= now) return false;                      // expired (no grace period)
  if (exp > now + 60 * 24 * 3600) return false;      // absurdly long expiry
  const expected = hmac(secret, `media:${name}:${exp}`);
  const a = Buffer.from(s.toLowerCase(), 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Extract the stored media name from a canonical "/media/<name>" path (query string tolerated).
function mediaNameFromPath(p) {
  const m = /^\/media\/([A-Za-z0-9_-]{8,80}(?:\.[A-Za-z0-9]{1,8})?)(?:\?.*)?$/.exec(String(p || ''));
  return m ? m[1] : null;
}

function signedMediaPath(p, opts) {
  const name = mediaNameFromPath(p);
  if (!name) return p || null;
  const { e, s } = signMediaName(name, opts);
  return `/media/${name}?e=${e}&s=${s}`;
}

// Decide whether a stored media name is public or private, based on current references:
//   message attachment            -> private
//   post media (any reference)    -> private if ANY reference is private-account / unapproved / inactive author
//   story media                   -> private if ANY reference is private-account / unapproved / inactive / older than 24h
//   avatar or conversation icon   -> public (profile API exposes avatars even for locked accounts)
//   unreferenced / unknown        -> private (deny by default)
async function resolveMediaAccess(pool, name) {
  const mediaPath = '/media/' + name;
  // M6: one round-trip instead of four sequential queries per media request. Precedence is
  // unchanged: message -> post -> story -> avatar/icon -> unknown (private).
  const { rows } = await pool.query(
    `SELECT
       (SELECT row_to_json(m) FROM (
          SELECT from_id, to_id, group_id FROM messages WHERE media_path=$1 ORDER BY created_at DESC LIMIT 1
        ) m) AS message,
       (SELECT CASE WHEN count(*) = 0 THEN NULL
                    WHEN bool_or(u.is_private OR p.moderation_status <> 'approved' OR u.moderation_status <> 'active') THEN 'private'
                    ELSE 'public' END
          FROM posts p JOIN users u ON u.id=p.user_id WHERE p.media_path=$1) AS post_scope,
       (SELECT CASE WHEN count(*) = 0 THEN NULL
                    WHEN bool_or(u.is_private OR s.moderation_status <> 'approved' OR u.moderation_status <> 'active'
                                 OR s.created_at <= now() - interval '24 hours' OR s.audience <> 'public') THEN 'private'
                    ELSE 'public' END
          FROM stories s JOIN users u ON u.id=s.user_id WHERE s.media_path=$1) AS story_scope,
       EXISTS(SELECT 1 FROM users WHERE avatar_url=$1 OR cover_url=$1 UNION ALL SELECT 1 FROM conversation_prefs WHERE icon_url=$1) AS avatar`,
    [mediaPath]);
  const r = rows[0] || {};
  if (r.message) {
    return { scope: 'private', kind: 'message', path: mediaPath, fromId: r.message.from_id, toId: r.message.to_id, groupId: r.message.group_id };
  }
  if (r.post_scope) return { scope: r.post_scope, kind: 'post', path: mediaPath };
  if (r.story_scope) return { scope: r.story_scope, kind: 'story', path: mediaPath };
  if (r.avatar) return { scope: 'public', kind: 'avatar', path: mediaPath };
  return { scope: 'private', kind: 'unknown', path: mediaPath };
}

// Authorize a signed-in user for a private media item (no signature required).
async function canUserAccessMedia(pool, access, userId) {
  if (!userId || !access) return false;
  const uid = Number(userId);
  if (access.kind === 'message') {
    if (Number(access.fromId) === uid || Number(access.toId) === uid) return true;
    if (access.groupId) {
      const r = await pool.query('SELECT 1 FROM chat_group_members WHERE group_id=$1 AND user_id=$2 LIMIT 1', [access.groupId, uid]);
      return r.rowCount > 0;
    }
    return false;
  }
  if (access.kind === 'post') {
    const r = await pool.query(
      `SELECT 1 FROM posts p JOIN users u ON u.id=p.user_id
       WHERE p.media_path=$2
         AND (u.id=$1 OR (p.moderation_status='approved' AND u.moderation_status='active'
              AND (NOT u.is_private OR EXISTS(SELECT 1 FROM follows f
                    WHERE f.follower_id=$1 AND f.following_id=u.id AND f.status='accepted'))))
         AND NOT EXISTS(SELECT 1 FROM user_blocks b
               WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
       LIMIT 1`, [uid, access.path]);
    return r.rowCount > 0;
  }
  if (access.kind === 'story') {
    const r = await pool.query(
      `SELECT 1 FROM stories s JOIN users u ON u.id=s.user_id
       WHERE s.media_path=$2
         AND (u.id=$1 OR (s.moderation_status='approved' AND u.moderation_status='active'
              AND s.created_at > now() - interval '24 hours'
              AND (NOT u.is_private OR EXISTS(SELECT 1 FROM follows f
                    WHERE f.follower_id=$1 AND f.following_id=u.id AND f.status='accepted'))
              AND (s.audience='public'
                   OR (s.audience='followers' AND EXISTS(SELECT 1 FROM follows fa WHERE fa.follower_id=$1 AND fa.following_id=u.id AND fa.status='accepted'))
                   OR (s.audience='close_friends' AND EXISTS(SELECT 1 FROM close_friends cf WHERE cf.user_id=u.id AND cf.friend_id=$1))
                   OR (s.audience='custom' AND EXISTS(SELECT 1 FROM story_audience sa WHERE sa.story_id=s.id AND sa.user_id=$1 AND sa.mode='allow')))
              AND NOT EXISTS(SELECT 1 FROM story_audience sh WHERE sh.story_id=s.id AND sh.user_id=$1 AND sh.mode='hide')))
         AND NOT EXISTS(SELECT 1 FROM user_blocks b
               WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
       LIMIT 1`, [uid, access.path]);
    return r.rowCount > 0;
  }
  return false;
}

module.exports = {
  DEFAULT_TTL_SEC, signMediaName, verifyMediaSignature, mediaNameFromPath, signedMediaPath,
  resolveMediaAccess, canUserAccessMedia,
};
