'use strict';
// Per-user conversation icon customisation.
// Each row belongs to ONE user for ONE 1:1 conversation (user_id + peer_id). The other party never sees
// or changes it: A's choice lives in (A,B) and B's choice lives in (B,A). Profile photos, the SOCIA logo
// and messages are untouched.
const express = require('express');

const PRESET_KEYS = ['coffee', 'book', 'plane', 'briefcase', 'ball', 'food', 'gift', 'paw', 'study', 'game', 'moon', 'chat'];
const MAX_ICON_BYTES = 2 * 1024 * 1024;

function createChatPrefs({ pool, auth, writeLimiter, upload, saveImage, ah }) {
  const router = express.Router();

  const peerId = v => {
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const activePeer = async (meId, other) => {
    if (!other || other === meId) return null;
    const r = await pool.query("SELECT id FROM users WHERE id=$1 AND moderation_status='active'", [other]);
    return r.rows[0] ? other : null;
  };
  const rowOut = r => ({
    with: r.peer_id,
    icon_key: r.icon_key || null,
    icon_url: r.icon_url || null,
    default: !r.icon_key && !r.icon_url,
    updated_at: r.updated_at,
  });
  const upsert = async (userId, peer, { key = null, url = null }) => {
    const { rows } = await pool.query(
      `INSERT INTO conversation_prefs(user_id, peer_id, icon_key, icon_url, updated_at)
       VALUES($1,$2,$3,$4, now())
       ON CONFLICT (user_id, peer_id) DO UPDATE SET icon_key=EXCLUDED.icon_key, icon_url=EXCLUDED.icon_url, updated_at=now()
       RETURNING *`, [userId, peer, key, url]);
    return rows[0];
  };

  // All of MY conversation icons (never anyone else's), keyed by the other participant's id.
  router.get('/all', auth, ah(async (req, res) => {
    const { rows } = await pool.query('SELECT peer_id, icon_key, icon_url FROM conversation_prefs WHERE user_id=$1', [req.user.id]);
    const out = {};
    for (const r of rows) out[r.peer_id] = { key: r.icon_key || null, url: r.icon_url || null };
    res.json({ icons: out });
  }));

  router.get('/', auth, ah(async (req, res) => {
    const other = peerId(req.query.with);
    if (!other) return res.status(400).json({ error: 'invalid_with' });
    const peer = await activePeer(req.user.id, other);
    if (!peer) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query('SELECT * FROM conversation_prefs WHERE user_id=$1 AND peer_id=$2', [req.user.id, other]);
    res.json(rows[0] ? rowOut(rows[0]) : { with: other, icon_key: null, icon_url: null, default: true, updated_at: null });
  }));

  // Choose one of the built-in conversation icons.
  router.put('/', auth, writeLimiter, ah(async (req, res) => {
    const b = req.body || {};
    const other = peerId(b.with);
    if (!other) return res.status(400).json({ error: 'invalid_with' });
    const peer = await activePeer(req.user.id, other);
    if (!peer) return res.status(404).json({ error: 'not_found' });
    if (b.icon_key === null || b.icon_key === '') {
      await pool.query('DELETE FROM conversation_prefs WHERE user_id=$1 AND peer_id=$2', [req.user.id, other]);
      return res.json({ with: other, icon_key: null, icon_url: null, default: true, updated_at: null });
    }
    if (typeof b.icon_key !== 'string' || !PRESET_KEYS.includes(b.icon_key)) return res.status(400).json({ error: 'invalid_icon' });
    const row = await upsert(req.user.id, other, { key: b.icon_key, url: null });
    res.json(rowOut(row));
  }));

  // Use a photo from the device as this conversation's icon (image only, bounded size, magic-byte checked).
  router.post('/', auth, writeLimiter, upload.single('media'), ah(async (req, res) => {
    const other = peerId((req.body || {}).with);
    if (!other) return res.status(400).json({ error: 'invalid_with' });
    const peer = await activePeer(req.user.id, other);
    if (!peer) return res.status(404).json({ error: 'not_found' });
    if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'media_required' });
    if (req.file.buffer.length > MAX_ICON_BYTES) return res.status(413).json({ error: 'file_too_large' });
    const saved = await saveImage(req.file, req.user.id, { imagesOnly: true, maxBytes: MAX_ICON_BYTES, context: 'icon' });
    const row = await upsert(req.user.id, other, { key: null, url: saved.path });
    res.status(201).json(rowOut(row));
  }));

  // Back to the default look for this conversation only.
  router.delete('/', auth, writeLimiter, ah(async (req, res) => {
    const other = peerId(req.query.with || (req.body || {}).with);
    if (!other) return res.status(400).json({ error: 'invalid_with' });
    await pool.query('DELETE FROM conversation_prefs WHERE user_id=$1 AND peer_id=$2', [req.user.id, other]);
    res.json({ ok: true, with: other, icon_key: null, icon_url: null, default: true });
  }));

  return router;
}

module.exports = { createChatPrefs, PRESET_KEYS };
