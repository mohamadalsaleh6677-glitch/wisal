'use strict';
// SOCIA chat v2 (additive): receipts, unread counters, message delete, chat groups, call log/config.
// Mounted alongside the existing /api/messages routes; the legacy JSON message API keeps working.
const express = require('express');

const MSG_COLS = `m.id,m.from_id,m.to_id,m.group_id,m.body,m.kind,m.media_path,m.media_mime,m.media_name,m.media_size,
  m.duration_seconds,m.reply_to,m.delivered_at,m.read_at,m.deleted_at,m.created_at`;
const herr = (status, code) => Object.assign(new Error(code), { status, code });
const str = v => (typeof v === 'string' ? v : '');
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
function maskRow(r, signMedia) {
  if (!r) return r;
  const out = { ...r };
  if (out.deleted_at) {
    out.body = ''; out.media_path = null; out.media_url = null; out.media_mime = null; out.media_name = null; out.media_size = null; out.duration_seconds = null;
    out.kind = 'deleted';
  } else if (out.media_path) {
    out.media_url = typeof signMedia === 'function' ? signMedia(out.media_path) : out.media_path;
  }
  return out;
}

function createChatV2({ pool, env, auth, featureGate, writeLimiter, upload, saveChatMedia, ah, realtime, mediaUrl }) {
  const signMedia = typeof mediaUrl === 'function' ? mediaUrl : (p => p);
  const extras = express.Router();
  const groups = express.Router();
  const calls = express.Router();
  const genId = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  const isBlockedBetween = async (a, b) => {
    if (!a || !b || a === b) return false;
    const r = await pool.query('SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1) LIMIT 1', [a, b]);
    return !!r.rows[0];
  };

  /* ======================= 1:1 receipts / unread / delete ======================= */
  extras.post('/read', auth, writeLimiter, ah(async (req, res) => {
    const other = int((req.body || {}).with, -1);
    if (other <= 0) return res.status(400).json({ error: 'invalid_with' });
    if (await isBlockedBetween(req.user.id, other)) return res.status(403).json({ error: 'blocked' });
    const r = await pool.query(
      `UPDATE messages SET read_at=now(), delivered_at=coalesce(delivered_at, now())
       WHERE from_id=$2 AND to_id=$1 AND read_at IS NULL AND group_id IS NULL AND deleted_at IS NULL
       RETURNING id`, [req.user.id, other]);
    const ids = r.rows.map(x => x.id);
    const at = new Date().toISOString();
    if (ids.length) {
      realtime.toUser(other, 'message:read', { by: req.user.id, ids, at });
      realtime.toUser(req.user.id, 'message:read', { by: req.user.id, ids, at, self: true });
    }
    res.json({ ok: true, count: ids.length, ids, read_at: at });
  }));

  extras.get('/unread', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT m.from_id, count(*)::int AS n FROM messages m
       WHERE m.to_id=$1 AND m.read_at IS NULL AND m.group_id IS NULL AND m.deleted_at IS NULL
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=m.from_id) OR (b.blocker_id=m.from_id AND b.blocked_id=$1))
       GROUP BY m.from_id`, [req.user.id]);
    const byPeer = {}; let total = 0;
    for (const r of rows) { byPeer[r.from_id] = r.n; total += r.n; }
    res.json({ total, by_peer: byPeer });
  }));

  // Delete one of MY messages for everyone (soft delete; media stays stored but is unlinked).
  extras.delete('/:id', auth, writeLimiter, ah(async (req, res, next) => {
    // /api/messages/icon lives in its own router mounted after this one: let it handle its own paths.
    if (req.params.id === 'icon') return next('router');
    const r = await pool.query(
      `UPDATE messages SET deleted_at=now(), body='', media_path=NULL
       WHERE id=$1 AND from_id=$2 AND deleted_at IS NULL AND group_id IS NULL RETURNING id, to_id`, [req.params.id, req.user.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'not_found' });
    const at = new Date().toISOString();
    const payload = { id: r.rows[0].id, by: req.user.id, at, with: r.rows[0].to_id };
    realtime.toUser(r.rows[0].to_id, 'message:deleted', payload);
    realtime.toUser(req.user.id, 'message:deleted', { ...payload, self: true });
    res.json({ ok: true, id: r.rows[0].id, deleted_at: at });
  }));

  /* ======================= shared validation ======================= */
  async function parseInput(req, { groupId = null, peerId = null } = {}) {
    const b = req.body || {};
    const body = str(b.body).trim();
    const hasFile = !!(req.file && req.file.buffer);
    if (body.length > 2000) throw herr(400, 'invalid message');
    if (!hasFile && !body) throw herr(400, 'invalid message');
    let media = null;
    if (hasFile) {
      media = await saveChatMedia(req.file, req.user.id, {
        kindHint: b.kind_hint || b.kind, duration: b.duration, name: b.filename || req.file.originalname,
      });
    }
    let replyTo = str(b.reply_to).trim().slice(0, 80) || null;
    if (replyTo) {
      const q = groupId
        ? await pool.query('SELECT 1 FROM messages WHERE id=$1 AND group_id=$2 AND deleted_at IS NULL', [replyTo, groupId])
        : await pool.query('SELECT 1 FROM messages WHERE id=$1 AND group_id IS NULL AND deleted_at IS NULL AND ((from_id=$2 AND to_id=$3) OR (from_id=$3 AND to_id=$2))', [replyTo, req.user.id, peerId]);
      if (!q.rows[0]) replyTo = null;
    }
    return { body, replyTo, media, kind: media ? media.kind : 'text' };
  }

  /* ======================= groups ======================= */
  const memberIds = async groupId => (await pool.query('SELECT user_id FROM chat_group_members WHERE group_id=$1', [groupId])).rows.map(r => r.user_id);
  const roleOf = async (groupId, userId) => {
    const r = await pool.query('SELECT role FROM chat_group_members WHERE group_id=$1 AND user_id=$2', [groupId, userId]);
    return r.rows[0] ? r.rows[0].role : null;
  };
  const groupMembersOut = async groupId => (await pool.query(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, m.role, m.joined_at
     FROM chat_group_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.joined_at ASC`, [groupId])).rows;

  groups.post('/', auth, featureGate, writeLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const name = str(b.name).trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: 'invalid_name' });
    const wanted = Array.isArray(b.member_ids) ? b.member_ids.map(x => int(x, -1)).filter(x => x > 0 && x !== req.user.id) : [];
    const ids = Array.from(new Set(wanted));
    if (ids.length + 1 > 50) return res.status(400).json({ error: 'too_many_members' });
    for (const uid of ids) {
      const u = (await pool.query("SELECT id FROM users WHERE id=$1 AND moderation_status='active'", [uid])).rows[0];
      if (!u) return res.status(404).json({ error: 'member_not_found' });
      if (await isBlockedBetween(req.user.id, uid)) return res.status(403).json({ error: 'blocked' });
    }
    const id = genId('g');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO chat_groups(id,name,owner_id) VALUES($1,$2,$3)', [id, name, req.user.id]);
      await client.query("INSERT INTO chat_group_members(group_id,user_id,role) VALUES($1,$2,'owner')", [id, req.user.id]);
      for (const uid of ids) await client.query("INSERT INTO chat_group_members(group_id,user_id,role) VALUES($1,$2,'member')", [id, uid]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    const members = await groupMembersOut(id);
    const out = { id, name, avatar_url: null, owner_id: req.user.id, created_at: new Date().toISOString(), members, member_count: members.length };
    for (const m of members) realtime.toUser(m.id, 'group:new', { id, name, created_by: req.user.id });
    res.status(201).json(out);
  }));

  groups.get('/', auth, ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT g.id, g.name, g.avatar_url, g.owner_id, g.created_at,
              (SELECT count(*)::int FROM chat_group_members x WHERE x.group_id=g.id) AS member_count,
              lm.body AS last_body, lm.kind AS last_kind, lm.media_name AS last_media_name, lm.created_at AS last_at,
              lm.from_id AS last_from_id, lu.username AS last_username, lm.deleted_at AS last_deleted_at,
              (SELECT count(*)::int FROM messages x WHERE x.group_id=g.id AND x.deleted_at IS NULL AND x.from_id<>$1
                 AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)) AS unread
       FROM chat_group_members m
       JOIN chat_groups g ON g.id=m.group_id
       LEFT JOIN LATERAL (SELECT body, kind, media_name, created_at, from_id, deleted_at FROM messages
                          WHERE group_id=g.id ORDER BY created_at DESC LIMIT 1) lm ON true
       LEFT JOIN users lu ON lu.id=lm.from_id
       WHERE m.user_id=$1
       ORDER BY COALESCE(lm.created_at, g.created_at) DESC LIMIT 100`, [req.user.id]);
    res.json(rows.map(r => ({
      ...r, last_body: r.last_deleted_at ? '' : (r.last_body || ''),
      last_kind: r.last_deleted_at ? 'deleted' : (r.last_kind || null), last_deleted_at: undefined,
    })));
  }));

  groups.get('/:id', auth, ah(async (req, res) => {
    const role = await roleOf(req.params.id, req.user.id);
    if (!role) return res.status(404).json({ error: 'not_found' });
    const g = (await pool.query('SELECT id,name,avatar_url,owner_id,created_at FROM chat_groups WHERE id=$1', [req.params.id])).rows[0];
    if (!g) return res.status(404).json({ error: 'not_found' });
    const members = await groupMembersOut(g.id);
    res.json({ ...g, role, members, member_count: members.length });
  }));

  groups.patch('/:id', auth, writeLimiter, ah(async (req, res) => {
    const role = await roleOf(req.params.id, req.user.id);
    if (!role) return res.status(404).json({ error: 'not_found' });
    if (role !== 'owner' && role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    const b = req.body || {};
    const sets = []; const vals = [req.params.id];
    if (typeof b.name === 'string') {
      const name = b.name.trim().slice(0, 60);
      if (!name) return res.status(400).json({ error: 'invalid_name' });
      vals.push(name); sets.push('name=$' + vals.length);
    }
    if (b.avatar_url === null || typeof b.avatar_url === 'string') {
      const av = b.avatar_url === null ? null : str(b.avatar_url).trim();
      if (av && !/^\/media\/[A-Za-z0-9_-]{8,80}$/.test(av)) return res.status(400).json({ error: 'invalid_avatar' });
      vals.push(av); sets.push('avatar_url=$' + vals.length);
    }
    if (!sets.length) return res.status(400).json({ error: 'nothing_to_update' });
    const { rows } = await pool.query(`UPDATE chat_groups SET ${sets.join(', ')} WHERE id=$1 RETURNING id,name,avatar_url,owner_id,created_at`, vals);
    realtime.toUsers(await memberIds(req.params.id), 'group:updated', { id: req.params.id, by: req.user.id });
    res.json({ ...rows[0], role });
  }));

  groups.post('/:id/members', auth, writeLimiter, ah(async (req, res) => {
    const role = await roleOf(req.params.id, req.user.id);
    if (!role) return res.status(404).json({ error: 'not_found' });
    if (role !== 'owner' && role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    const wanted = Array.isArray((req.body || {}).user_ids) ? req.body.user_ids.map(x => int(x, -1)).filter(x => x > 0) : [];
    const existing = new Set(await memberIds(req.params.id));
    const added = [];
    for (const uid of Array.from(new Set(wanted))) {
      if (existing.has(uid)) continue;
      if (existing.size + added.length >= 50) return res.status(400).json({ error: 'too_many_members' });
      const u = (await pool.query("SELECT id FROM users WHERE id=$1 AND moderation_status='active'", [uid])).rows[0];
      if (!u) continue;
      if (await isBlockedBetween(req.user.id, uid)) continue;
      await pool.query("INSERT INTO chat_group_members(group_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT DO NOTHING", [req.params.id, uid]);
      added.push(uid);
    }
    const g = (await pool.query('SELECT id,name FROM chat_groups WHERE id=$1', [req.params.id])).rows[0];
    for (const uid of added) realtime.toUser(uid, 'group:new', { id: g.id, name: g.name, added_by: req.user.id });
    realtime.toUsers(await memberIds(req.params.id), 'group:updated', { id: g.id, by: req.user.id });
    res.json({ ok: true, added, members: await groupMembersOut(g.id) });
  }));

  groups.delete('/:id/members/:uid', auth, writeLimiter, ah(async (req, res) => {
    const gid = req.params.id, target = int(req.params.uid, -1);
    const role = await roleOf(gid, req.user.id);
    if (!role) return res.status(404).json({ error: 'not_found' });
    const leaving = target === req.user.id;
    if (!leaving && role !== 'owner' && role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    if (role === 'admin' && !leaving) {
      const tr = await roleOf(gid, target);
      if (tr === 'owner' || tr === 'admin') return res.status(403).json({ error: 'forbidden' });
    }
    const g = (await pool.query('SELECT id,name,owner_id FROM chat_groups WHERE id=$1', [gid])).rows[0];
    if (!g) return res.status(404).json({ error: 'not_found' });
    if (!leaving && target === g.owner_id) return res.status(403).json({ error: 'protected' });
    const all = await memberIds(gid);
    if (!all.includes(target)) return res.status(404).json({ error: 'not_found' });
    await pool.query('DELETE FROM chat_group_members WHERE group_id=$1 AND user_id=$2', [gid, target]);
    const remaining = all.filter(x => x !== target);
    if (!remaining.length) {
      await pool.query('DELETE FROM messages WHERE group_id=$1', [gid]);
      await pool.query('DELETE FROM chat_groups WHERE id=$1', [gid]);
      realtime.toUser(target, 'group:removed', { id: gid, name: g.name, deleted: true });
      return res.json({ ok: true, deleted: true });
    }
    if (target === g.owner_id) {
      const next = (await pool.query("SELECT user_id FROM chat_group_members WHERE group_id=$1 ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at ASC LIMIT 1", [gid])).rows[0].user_id;
      await pool.query("UPDATE chat_groups SET owner_id=$2 WHERE id=$1", [gid, next]);
      await pool.query("UPDATE chat_group_members SET role='owner' WHERE group_id=$1 AND user_id=$2", [gid, next]);
    }
    realtime.toUser(target, 'group:removed', { id: gid, name: g.name, by: req.user.id });
    realtime.toUsers(remaining, 'group:updated', { id: gid, by: req.user.id });
    res.json({ ok: true, left: leaving, owner_id: target === g.owner_id ? remaining[0] : g.owner_id });
  }));

  groups.get('/:id/messages', auth, ah(async (req, res) => {
    if (!(await roleOf(req.params.id, req.user.id))) return res.status(404).json({ error: 'not_found' });
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    const validBefore = before && !isNaN(before.getTime()) ? before.toISOString() : null;
    // Optional page size (1..100, default 100 = previous behaviour). Group message reads are 8 of 96
    // weighted operations in the load mix (groups_read); a 100-message page returned in full is the
    // largest read payload, and its size is now bounded per request. Existing callers that send no
    // `limit` get exactly the old result.
    const limit = Math.min(Math.max(int(req.query.limit, 100), 1), 100);
    const { rows } = await pool.query(
      `SELECT ${MSG_COLS}, u.username, u.display_name, u.avatar_url
       FROM messages m JOIN users u ON u.id=m.from_id
       WHERE m.group_id=$1 AND ($2::timestamptz IS NULL OR m.created_at < $2)
       ORDER BY m.created_at DESC LIMIT $3`, [req.params.id, validBefore, limit]);
    res.json(rows.reverse().map(r => maskRow(r, signMedia)));
  }));

  groups.post('/:id/read', auth, writeLimiter, ah(async (req, res) => {
    const r = await pool.query('UPDATE chat_group_members SET last_read_at=now() WHERE group_id=$1 AND user_id=$2 RETURNING last_read_at', [req.params.id, req.user.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, last_read_at: r.rows[0].last_read_at });
  }));

  groups.post('/:id/messages', auth, featureGate, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const gid = req.params.id;
    if (!(await roleOf(gid, req.user.id))) return res.status(404).json({ error: 'not_found' });
    const input = await parseInput(req, { groupId: gid });
    const g = (await pool.query('SELECT id,name FROM chat_groups WHERE id=$1', [gid])).rows[0];
    const id = genId('m');
    const { rows } = await pool.query(
      `INSERT INTO messages(id,from_id,to_id,group_id,body,kind,media_path,media_mime,media_name,media_size,duration_seconds,reply_to)
       VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [id, req.user.id, gid, input.body, input.kind, input.media && input.media.media_path, input.media && input.media.media_mime,
        input.media && input.media.media_name, input.media && input.media.media_size, input.media && input.media.duration_seconds, input.replyTo]);
    const me = (await pool.query('SELECT id, username, display_name, avatar_url FROM users WHERE id=$1', [req.user.id])).rows[0];
    const msg = { ...maskRow(rows[0], signMedia), username: me.username, display_name: me.display_name, avatar_url: me.avatar_url };
    const ids = await memberIds(gid);
    await pool.query('UPDATE chat_group_members SET last_read_at=now() WHERE group_id=$1 AND user_id=$2', [gid, req.user.id]);
    // One shared-presence query for the whole recipient list (the old per-member await added one DB
    // round-trip per group member to every group message, which dominated group_send latency at scale).
    const onlineIds = await realtime.onlineSharedAmong(ids);
    // Fan-out: one multi-room broadcast (one adapter publish) instead of one emit per member.
    realtime.toUsers(ids, 'group:message', { group_id: gid, group_name: g.name, message: msg });
    // Offline members get their inbox notification in ONE statement/transaction (same rows, same
    // recipients, same is_read default) instead of one INSERT per offline member. The old per-member
    // try/catch is kept in spirit: a notification failure never fails the already-stored message;
    // the batch is atomic for this message and is NOT retried here (a retry after an ambiguous commit
    // could duplicate rows).
    const offlineIds = Array.from(new Set(ids.map(Number))).filter(uid => uid !== Number(req.user.id) && !onlineIds.has(uid));
    if (offlineIds.length) {
      try {
        await pool.query(
          "INSERT INTO notifications(user_id,actor_id,type,post_id) SELECT uid, $1, 'group_message', $2 FROM unnest($3::int[]) AS uid",
          [req.user.id, gid, offlineIds]);
      } catch (e) {
        console.warn('[chat-v2] group notification batch failed', { group_id: gid, recipients: offlineIds.length, err: e && e.message ? e.message : String(e) });
      }
    }
    realtime.toUsers(ids, 'group:updated', { id: gid, by: req.user.id });
    res.status(201).json(msg);
  }));

  /* ======================= calls (log + ICE config) ======================= */
  calls.get('/config', auth, (req, res) => res.json(realtime.iceConfig()));

  // Read-only: listing history must never consume the unseen-missed badge (concurrent refreshes used to race).
  calls.get('/history', auth, ah(async (req, res) => {
    const unseen = await pool.query(
      "SELECT count(*)::int AS n FROM calls WHERE callee_id=$1 AND callee_seen=FALSE AND status='missed'", [req.user.id]);
    const { rows } = await pool.query(
      `SELECT c.id, c.kind, c.status, c.started_at, c.answered_at, c.ended_at, c.duration_s,
              CASE WHEN c.caller_id=$1 THEN 'out' ELSE 'in' END AS direction,
              u.id AS other_id, u.username, u.display_name, u.avatar_url, c.caller_id
       FROM calls c JOIN users u ON u.id = CASE WHEN c.caller_id=$1 THEN c.callee_id ELSE c.caller_id END
       WHERE (c.caller_id=$1 OR c.callee_id=$1) AND c.group_id IS NULL
         AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
       ORDER BY c.started_at DESC LIMIT 50`, [req.user.id]);
    res.json({ unseen_missed: unseen.rows[0].n, calls: rows });
  }));
  // Explicit "I opened the calls screen" acknowledgement.
  calls.post('/history/seen', auth, ah(async (req, res) => {
    const seen = await pool.query(
      "UPDATE calls SET callee_seen=TRUE WHERE callee_id=$1 AND callee_seen=FALSE AND status='missed' RETURNING id", [req.user.id]);
    res.json({ unseen_missed: 0, marked: seen.rowCount });
  }));

  return { extrasRouter: extras, groupsRouter: groups, callsRouter: calls };
}

module.exports = { createChatV2 };
