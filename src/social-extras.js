'use strict';
/* SOCIA — Stage 2.1 features (backend-complete, additive):
 * collections (saved-post folders), post pinning, post view counter, close friends,
 * story audience (public / followers / close_friends / custom + hide-from) helpers,
 * story archive + reshare, session/device management, personal data export, profile cover.
 * Every route enforces ownership on the server; privacy rules never rely on the client.
 */
const express = require('express');

const AUDIENCES = ['public', 'followers', 'close_friends', 'custom'];
const MAX_COLLECTIONS = 50;
const MAX_PINNED = 3;
const MAX_AUDIENCE_IDS = 300;

function parseIdList(v) {
  if (v === undefined || v === null || v === '') return [];
  let arr = v;
  if (typeof v === 'string') {
    const raw = v.trim();
    if (!raw) return [];
    if (raw.startsWith('[')) { try { arr = JSON.parse(raw); } catch (e) { return null; } }
    else arr = raw.split(',');
  }
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const x of arr) {
    const n = parseInt(x, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out.slice(0, MAX_AUDIENCE_IDS);
}

// Parse + validate the audience fields sent with a story (accepts JSON strings from multipart forms).
function parseStoryAudience(body) {
  const b = body || {};
  const audience = String(b.audience === undefined || b.audience === null || b.audience === '' ? 'public' : b.audience);
  if (!AUDIENCES.includes(audience)) return { error: 'invalid_audience' };
  const allowIds = parseIdList(b.audience_ids);
  const hideIds = parseIdList(b.hide_from);
  if (allowIds === null || hideIds === null) return { error: 'invalid_audience_ids' };
  if (audience === 'custom' && allowIds.length === 0) return { error: 'audience_ids_required' };
  return { audience, allowIds: audience === 'custom' ? allowIds : [], hideIds };
}

async function filterAudienceUsers(pool, ownerId, ids) {
  if (!ids || !ids.length) return [];
  const { rows } = await pool.query(
    `SELECT u.id FROM users u
      WHERE u.id = ANY($1::int[]) AND u.id <> $2 AND u.moderation_status='active'
        AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2))`,
    [ids, ownerId]);
  return rows.map(r => r.id);
}

// Persist allow/hide lists for a story. Unknown, self, blocked or inactive ids are silently dropped.
async function saveStoryAudience(pool, storyId, ownerId, allowIds, hideIds) {
  const allow = await filterAudienceUsers(pool, ownerId, allowIds || []);
  const hide = (await filterAudienceUsers(pool, ownerId, hideIds || [])).filter(id => !allow.includes(id));
  for (const id of allow) {
    await pool.query("INSERT INTO story_audience(story_id,user_id,mode) VALUES($1,$2,'allow') ON CONFLICT DO NOTHING", [storyId, id]);
  }
  for (const id of hide) {
    await pool.query("INSERT INTO story_audience(story_id,user_id,mode) VALUES($1,$2,'hide') ON CONFLICT DO NOTHING", [storyId, id]);
  }
  return { allow, hide };
}

function maskIp(ip) {
  const s = String(ip || '');
  if (!s) return '';
  if (s.includes(':')) {
    const parts = s.split(':').filter(Boolean);
    return parts.slice(0, 2).join(':') + ':…';
  }
  const p = s.split('.');
  return p.length === 4 ? p[0] + '.' + p[1] + '.x.x' : 'x.x.x.x';
}

function createSocialExtras({ pool, auth, authSoft, writeLimiter, publicLimiter, ah, str, int, viewerFromReq, upload, saveImage, mediaUrlFor, sha256hex }) {
  const r = express.Router();

  // A post is visible to the viewer under the same rules the feed uses (public author, approved,
  // accepted follow for private accounts, no block in either direction).
  async function visiblePost(postId, viewerId) {
    const { rows } = await pool.query(
      `SELECT p.id, p.user_id, p.kind, p.caption, p.media_path, p.created_at, p.pinned_at, p.view_count
         FROM posts p JOIN users u ON u.id=p.user_id
        WHERE p.id=$1 AND p.moderation_status='approved' AND u.moderation_status='active'
          AND (NOT u.is_private OR ($2::int IS NOT NULL AND (u.id=$2 OR EXISTS(
                 SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='accepted'))))
          AND ($2::int IS NULL OR NOT EXISTS(
                 SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2)))
        LIMIT 1`, [postId, viewerId]);
    return rows[0] || null;
  }
  async function ownCollection(collectionId, userId) {
    const id = int(collectionId, -1);
    if (id <= 0) return null;
    const { rows } = await pool.query('SELECT id, name, created_at FROM collections WHERE id=$1 AND user_id=$2', [id, userId]);
    return rows[0] || null;
  }

  /* ======================= collections ======================= */
  r.get('/collections', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.created_at,
              (SELECT count(*)::int FROM collection_items ci JOIN posts p ON p.id=ci.post_id JOIN users u ON u.id=p.user_id
                WHERE ci.collection_id=c.id AND p.moderation_status='approved' AND u.moderation_status='active'
                  AND (NOT u.is_private OR u.id=$1 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=u.id AND f.status='accepted'))) AS items
         FROM collections c WHERE c.user_id=$1 ORDER BY c.id ASC`, [req.user.id]);
    res.json(rows);
  }));

  r.post('/collections', auth, writeLimiter, ah(async (req, res) => {
    const name = str((req.body || {}).name).trim();
    if (!name || name.length > 40) return res.status(400).json({ error: 'invalid_name' });
    const n = (await pool.query('SELECT count(*)::int AS n FROM collections WHERE user_id=$1', [req.user.id])).rows[0].n;
    if (n >= MAX_COLLECTIONS) return res.status(400).json({ error: 'too_many_collections' });
    const dup = await pool.query('SELECT 1 FROM collections WHERE user_id=$1 AND lower(name)=lower($2)', [req.user.id, name]);
    if (dup.rowCount) return res.status(409).json({ error: 'collection_exists' });
    const { rows } = await pool.query('INSERT INTO collections(user_id,name) VALUES($1,$2) RETURNING id,name,created_at', [req.user.id, name]);
    res.status(201).json({ ...rows[0], items: 0 });
  }));

  r.patch('/collections/:id', auth, writeLimiter, ah(async (req, res) => {
    const c = await ownCollection(req.params.id, req.user.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const name = str((req.body || {}).name).trim();
    if (!name || name.length > 40) return res.status(400).json({ error: 'invalid_name' });
    const dup = await pool.query('SELECT 1 FROM collections WHERE user_id=$1 AND lower(name)=lower($2) AND id<>$3', [req.user.id, name, c.id]);
    if (dup.rowCount) return res.status(409).json({ error: 'collection_exists' });
    await pool.query('UPDATE collections SET name=$2 WHERE id=$1 AND user_id=$3', [c.id, name, req.user.id]);
    res.json({ id: c.id, name });
  }));

  r.delete('/collections/:id', auth, writeLimiter, ah(async (req, res) => {
    const c = await ownCollection(req.params.id, req.user.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    await pool.query('DELETE FROM collections WHERE id=$1 AND user_id=$2', [c.id, req.user.id]);
    res.json({ ok: true, id: c.id });
  }));

  r.get('/collections/:id', auth, ah(async (req, res) => {
    const c = await ownCollection(req.params.id, req.user.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    // Visibility is re-checked on every read: a saved post whose author later went private (and the
    // viewer is not an accepted follower) or blocked the viewer is omitted — no caption, no media URL.
    const { rows } = await pool.query(
      `SELECT ci.post_id, ci.created_at AS added_at, p.kind, p.caption, p.media_path, p.created_at,
              u.username, u.is_private AS _author_private
         FROM collection_items ci JOIN posts p ON p.id=ci.post_id JOIN users u ON u.id=p.user_id
        WHERE ci.collection_id=$1 AND p.moderation_status='approved' AND u.moderation_status='active'
          AND (NOT u.is_private OR u.id=$2 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='accepted'))
          AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2))
        ORDER BY ci.created_at DESC LIMIT 200`, [c.id, req.user.id]);
    res.json({
      ...c,
      items: rows.map(x => {
        const priv = !!x._author_private; delete x._author_private;
        if (x.media_path) x.media_url = mediaUrlFor(x.media_path, priv);
        return x;
      }),
    });
  }));

  r.post('/collections/:id/items', auth, writeLimiter, ah(async (req, res) => {
    const c = await ownCollection(req.params.id, req.user.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const postId = str((req.body || {}).post_id);
    const post = await visiblePost(postId, req.user.id);
    if (!post) return res.status(404).json({ error: 'not_found' });
    // Only saved posts live in collections: adding to a collection saves the post (idempotent).
    await pool.query('INSERT INTO saves(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, postId]);
    const ins = await pool.query(
      'INSERT INTO collection_items(collection_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING post_id', [c.id, postId]);
    res.status(201).json({ ok: true, collection_id: c.id, post_id: postId, added: ins.rowCount > 0 });
  }));

  r.delete('/collections/:id/items/:postId', auth, writeLimiter, ah(async (req, res) => {
    const c = await ownCollection(req.params.id, req.user.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const del = await pool.query('DELETE FROM collection_items WHERE collection_id=$1 AND post_id=$2 RETURNING post_id', [c.id, str(req.params.postId)]);
    if (!del.rowCount) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, collection_id: c.id, post_id: del.rows[0].post_id });
  }));

  /* ======================= pin / unpin (owner only, max 3) ======================= */
  r.post('/posts/:id/pin', auth, writeLimiter, ah(async (req, res) => {
    const p = (await pool.query("SELECT id, user_id, pinned_at FROM posts WHERE id=$1 AND moderation_status='approved'", [req.params.id])).rows[0];
    if (!p) return res.status(404).json({ error: 'not_found' });
    if (Number(p.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'forbidden' });
    if (!p.pinned_at) {
      const n = (await pool.query('SELECT count(*)::int AS n FROM posts WHERE user_id=$1 AND pinned_at IS NOT NULL', [req.user.id])).rows[0].n;
      if (n >= MAX_PINNED) return res.status(400).json({ error: 'pin_limit', limit: MAX_PINNED });
      await pool.query('UPDATE posts SET pinned_at=now() WHERE id=$1 AND user_id=$2', [p.id, req.user.id]);
    }
    res.json({ ok: true, post_id: p.id, pinned: true });
  }));
  r.delete('/posts/:id/pin', auth, writeLimiter, ah(async (req, res) => {
    const p = (await pool.query('SELECT id, user_id FROM posts WHERE id=$1', [req.params.id])).rows[0];
    if (!p) return res.status(404).json({ error: 'not_found' });
    if (Number(p.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'forbidden' });
    await pool.query('UPDATE posts SET pinned_at=NULL WHERE id=$1 AND user_id=$2', [p.id, req.user.id]);
    res.json({ ok: true, post_id: p.id, pinned: false });
  }));

  /* ======================= post views (one per signed-in viewer; anonymous counted per request) ======================= */
  // Public on purpose: anonymous views are counted per request; signed-in viewers once
  // (viewerFromReq returns null for missing/revoked tokens instead of failing the request).
  r.post('/posts/:id/view', publicLimiter, ah(async (req, res) => {
    const viewer = await viewerFromReq(req);
    const post = await visiblePost(req.params.id, viewer ? viewer.id : null);
    if (!post) return res.status(404).json({ error: 'not_found' });
    let counted = false;
    if (viewer) {
      const ins = await pool.query('INSERT INTO post_views(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [post.id, viewer.id]);
      counted = ins.rowCount > 0;
    } else counted = true;
    if (counted) await pool.query('UPDATE posts SET view_count=view_count+1 WHERE id=$1', [post.id]);
    const cur = (await pool.query('SELECT view_count FROM posts WHERE id=$1', [post.id])).rows[0];
    res.json({ ok: true, views: cur ? cur.view_count : post.view_count, counted });
  }));

  /* ======================= close friends ======================= */
  r.get('/me/close-friends', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT cf.friend_id, u.username, u.display_name, u.avatar_url
         FROM close_friends cf JOIN users u ON u.id=cf.friend_id
        WHERE cf.user_id=$1 AND u.moderation_status='active' ORDER BY cf.created_at ASC`, [req.user.id]);
    res.json({ ids: rows.map(x => x.friend_id), users: rows.map(x => ({ id: x.friend_id, username: x.username, display_name: x.display_name, avatar_url: x.avatar_url })) });
  }));
  r.put('/me/close-friends', auth, writeLimiter, ah(async (req, res) => {
    const ids = parseIdList((req.body || {}).ids);
    if (ids === null) return res.status(400).json({ error: 'invalid_ids' });
    const valid = await filterAudienceUsers(pool, req.user.id, ids);
    await pool.query('DELETE FROM close_friends WHERE user_id=$1', [req.user.id]);
    for (const id of valid) {
      await pool.query('INSERT INTO close_friends(user_id,friend_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, id]);
    }
    res.json({ ids: valid });
  }));

  /* ======================= story archive + reshare ======================= */
  r.get('/me/stories/archive', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT s.id, s.user_id, s.media_path, s.content_type, s.created_at, s.audience, s.moderation_status,
              (s.created_at > now() - interval '24 hours') AS active,
              (SELECT count(*)::int FROM story_views v WHERE v.story_id=s.id) AS views
         FROM stories s WHERE s.user_id=$1 ORDER BY s.created_at DESC LIMIT 100`, [req.user.id]);
    res.json(rows.map(x => {
      if (x.media_path) x.media_url = mediaUrlFor(x.media_path, true);
      return x;
    }));
  }));
  r.post('/stories/:id/reshare', auth, writeLimiter, ah(async (req, res) => {
    const s = (await pool.query(
      "SELECT id, media_path, content_type, audience FROM stories WHERE id=$1 AND user_id=$2 AND moderation_status='approved'", [req.params.id, req.user.id])).rows[0];
    if (!s) return res.status(404).json({ error: 'not_found' });
    const parsed = parseStoryAudience(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const name = String(s.media_path || '').replace(/^\/media\//, '');
    const still = name ? await pool.query('SELECT 1 FROM media_files WHERE name=$1', [name]) : { rowCount: 0 };
    if (!still.rowCount) return res.status(409).json({ error: 'media_unavailable' });
    const id = 's' + Date.now() + Math.random().toString(36).slice(2, 5);
    const { rows } = await pool.query(
      "INSERT INTO stories(id,user_id,media_path,content_type,moderation_status,audience) VALUES($1,$2,$3,$4,'approved',$5) RETURNING *",
      [id, req.user.id, s.media_path, s.content_type, parsed.audience]);
    if (parsed.audience === 'custom' || parsed.hideIds.length) await saveStoryAudience(pool, id, req.user.id, parsed.allowIds, parsed.hideIds);
    rows[0].media_url = mediaUrlFor(rows[0].media_path, true);
    res.status(201).json(rows[0]);
  }));

  /* ======================= devices / sessions ======================= */
  r.get('/me/sessions', auth, ah(async (req, res) => {
    const cur = sha256hex(req.user.sid);
    const { rows } = await pool.query(
      `SELECT id, created_at, last_seen_at, expires_at, user_agent, ip FROM user_sessions
        WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > now()
        ORDER BY last_seen_at DESC LIMIT 50`, [req.user.id]);
    res.json(rows.map(x => ({
      id: x.id.slice(0, 12), current: x.id === cur,
      created_at: x.created_at, last_seen_at: x.last_seen_at, expires_at: x.expires_at,
      user_agent: String(x.user_agent || '').slice(0, 160), ip_masked: maskIp(x.ip),
    })));
  }));
  r.delete('/me/sessions/:id', auth, writeLimiter, ah(async (req, res) => {
    const prefix = str(req.params.id);
    if (!/^[a-f0-9]{12}$/.test(prefix)) return res.status(400).json({ error: 'invalid_session_id' });
    const cur = sha256hex(req.user.sid);
    const { rows } = await pool.query(
      `UPDATE user_sessions SET revoked_at=now()
        WHERE user_id=$1 AND id LIKE $2 || '%' AND revoked_at IS NULL AND expires_at > now()
        RETURNING id`, [req.user.id, prefix]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, id: prefix, was_current: rows[0].id === cur });
  }));
  r.post('/me/sessions/revoke-others', auth, writeLimiter, ah(async (req, res) => {
    const cur = sha256hex(req.user.sid);
    const { rows } = await pool.query(
      'UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL AND expires_at > now() RETURNING id',
      [req.user.id, cur]);
    res.json({ ok: true, revoked: rows.length });
  }));

  /* ======================= personal data export (own data only) ======================= */
  r.get('/me/export', auth, ah(async (req, res) => {
    const uid = req.user.id;
    const q = (sql, p = [uid]) => pool.query(sql, p).then(x => x.rows);
    const [me, posts, comments, stories, saved, collections, following, followers, blocks, closeFriends, messages] = await Promise.all([
      q('SELECT id, username, display_name, bio, avatar_url, cover_url, is_private, created_at FROM users WHERE id=$1'),
      q("SELECT id, kind, caption, media_path, created_at, pinned_at FROM posts WHERE user_id=$1 AND moderation_status='approved' ORDER BY created_at DESC"),
      q("SELECT c.id, c.post_id, c.body, c.parent_id, c.created_at FROM comments c WHERE c.user_id=$1 AND c.moderation_status='approved' ORDER BY c.created_at DESC"),
      q('SELECT id, media_path, content_type, audience, created_at FROM stories WHERE user_id=$1 ORDER BY created_at DESC'),
      q('SELECT post_id FROM saves WHERE user_id=$1'),
      q('SELECT c.id, c.name, c.created_at, COALESCE(array_agg(ci.post_id) FILTER (WHERE ci.post_id IS NOT NULL), \'{}\') AS post_ids FROM collections c LEFT JOIN collection_items ci ON ci.collection_id=c.id WHERE c.user_id=$1 GROUP BY c.id ORDER BY c.id'),
      q("SELECT following_id FROM follows WHERE follower_id=$1 AND status='accepted'"),
      q("SELECT follower_id FROM follows WHERE following_id=$1 AND status='accepted'"),
      q('SELECT blocked_id FROM user_blocks WHERE blocker_id=$1'),
      q('SELECT friend_id FROM close_friends WHERE user_id=$1'),
      q('SELECT id, to_id, body, kind, created_at FROM messages WHERE from_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5000'),
    ]);
    res.set('Content-Disposition', 'attachment; filename="socia-export.json"');
    res.set('Cache-Control', 'no-store');
    res.json({
      exported_at: new Date().toISOString(),
      profile: me[0] || null,
      posts, comments, stories,
      saved_post_ids: saved.map(x => x.post_id),
      collections: collections.map(c => ({ id: c.id, name: c.name, created_at: c.created_at, post_ids: c.post_ids })),
      following_ids: following.map(x => x.following_id),
      follower_ids: followers.map(x => x.follower_id),
      blocked_ids: blocks.map(x => x.blocked_id),
      close_friend_ids: closeFriends.map(x => x.friend_id),
      messages_sent: messages,
    });
  }));

  /* ======================= profile cover ======================= */
  r.post('/me/cover', auth, writeLimiter, upload.single('media'), ah(async (req, res) => {
    if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'media_required' });
    if (!String(req.file.mimetype || '').startsWith('image/')) return res.status(415).json({ error: 'unsupported_media_type' });
    if (req.file.buffer.length > 8 * 1024 * 1024) return res.status(413).json({ error: 'file_too_large' });
    const img = await saveImage(req.file, req.user.id, { imagesOnly: true, context: 'cover', maxBytes: 8 * 1024 * 1024 });
    await pool.query('UPDATE users SET cover_url=$2 WHERE id=$1', [req.user.id, img.path]);
    res.json({ cover_url: img.path });
  }));

  return r;
}

module.exports = { createSocialExtras, parseStoryAudience, saveStoryAudience, maskIp, AUDIENCES };
