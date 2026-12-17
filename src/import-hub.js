'use strict';
// SOCIA Import Hub — licensed external content sources, a review queue, attribution and removal.
// Nothing an external source returns becomes a public post until an admin approves it (or a future,
// explicitly enabled auto-publish rule for vetted sources). Embed-only platforms are never downloaded.
const express = require('express');

const SOURCE_KINDS = ['rss', 'youtube', 'instagram', 'tiktok', 'stock', 'creator', 'manual'];
const EMBED_KINDS = ['youtube', 'instagram', 'tiktok'];
const LICENSE_TYPES = [
  'cc0', 'public_domain', 'cc_by', 'cc_by_sa', 'stock_license', 'owner_permission', 'publisher_rss',
  'youtube_embed', 'instagram_embed', 'tiktok_embed', 'unknown',
];
const EMBED_LICENSES = { youtube: 'youtube_embed', instagram: 'instagram_embed', tiktok: 'tiktok_embed' };
const SECTIONS = ['home', 'explore', 'reels', 'education', 'news', 'entertainment', 'tech', 'sport', 'culture'];
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_ITEMS_PER_SYNC = 20;

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" }[e]))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const tag = (xml, name) => {
  const m = xml.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? decodeEntities(m[1]) : '';
};
const attr = (xml, name) => {
  const m = xml.match(new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']+)["\']', 'i'));
  return m ? decodeEntities(m[1]) : '';
};

// Minimal RSS 2.0 / Atom reader: title, link, guid, author, image and summary. No external dependencies.
function parseFeed(xml) {
  const chunks = String(xml || '').split(/<(item|entry)(?=[\s>])/i).slice(1);
  const out = [];
  for (let i = 0; i < chunks.length && out.length < MAX_ITEMS_PER_SYNC * 2; i += 2) {
    const body = chunks[i + 1] || '';
    const inner = body.split(new RegExp('</' + chunks[i] + '>', 'i'))[0] || body;
    const linkTag = inner.match(/<link(?:\s[^>]*)?>/i);
    let link = tag(inner, 'link');
    if (!link && linkTag) link = attr(linkTag[0], 'href');
    if (!link) {
      const m = inner.match(/<link[^>]*href=["']([^"']+)["']/i);
      if (m) link = decodeEntities(m[1]);
    }
    const guid = tag(inner, 'guid') || tag(inner, 'id') || link;
    const title = tag(inner, 'title').slice(0, 240);
    let image = '';
    const encl = inner.match(/<enclosure[^>]*>/i);
    if (encl && (/^image\//i.test(attr(encl[0], 'type') || '') || /\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(attr(encl[0], 'url') || ''))) image = attr(encl[0], 'url');
    if (!image) {
      const mc = inner.match(/<media:(?:content|thumbnail)[^>]*>/i);
      if (mc) image = attr(mc[0], 'url');
    }
    if (!image) {
      const img = inner.match(/<img[^>]*src=["']([^"']+)["']/i);
      if (img) image = decodeEntities(img[1]);
    }
    let author = tag(inner, 'dc:creator');
    if (!author) {
      const an = inner.match(/<author[\s>][\s\S]*?<name>([\s\S]*?)<\/name>/i);
      if (an) author = decodeEntities(an[1]);
      else author = tag(inner, 'author');
    }
    const summary = (tag(inner, 'description') || tag(inner, 'summary') || tag(inner, 'content')).slice(0, 600);
    if (!link || !title) continue;
    out.push({ external_id: String(guid || link).slice(0, 400), url: link, title, author: author.slice(0, 160), image: /^https?:\/\//i.test(image) ? image : '', summary });
  }
  return out.slice(0, MAX_ITEMS_PER_SYNC);
}

const safeHttpUrl = v => {
  try { const u = new URL(String(v)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null; } catch { return null; }
};

function createImportHub({ pool, env = {}, log = console, storage, newMediaName, detectMediaType, fetchImpl }) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const systemName = () => (env.IMPORT_ACCOUNT_NAME || 'SOCIA Import');

  const systemUserId = async () => {
    const r = await pool.query("SELECT id FROM users WHERE username='socia_import'");
    if (r.rows[0]) return r.rows[0].id;
    // '!' is not a bcrypt hash, and login refuses is_system accounts too, so nobody can sign in as this account.
    const ins = await pool.query(
      "INSERT INTO users(username, display_name, password_hash, bio, is_system, moderation_status) VALUES('socia_import', $1, '!', '', TRUE, 'active') ON CONFLICT (username) DO UPDATE SET is_system=TRUE RETURNING id",
      [systemName()]);
    return ins.rows[0].id;
  };

  const licenseAllowed = (source, embedOnly) => {
    if (source.license_type === 'unknown') return false;
    if (EMBED_KINDS.includes(source.kind) && source.license_type !== EMBED_LICENSES[source.kind]) return false;
    return true;
  };

  // Remove imported copies when a license expires. Called before every source/queue read and sync.
  async function sweepExpired() {
    const exp = await pool.query(
      "UPDATE content_sources SET is_active=FALSE, status='license_expired', last_error='license_expired' WHERE license_expires_at IS NOT NULL AND license_expires_at <= now() AND status <> 'license_expired' RETURNING id, name");
    for (const s of exp.rows) {
      const pub = await pool.query("SELECT post_id FROM import_items WHERE source_id=$1 AND status='approved' AND post_id IS NOT NULL", [s.id]);
      const ids = pub.rows.map(r => r.post_id);
      if (ids.length) await pool.query('DELETE FROM posts WHERE id = ANY($1::text[])', [ids]);
      await pool.query("UPDATE import_items SET status='removed', post_id=NULL, decided_at=now(), decision_reason=COALESCE(decision_reason,'license_expired') WHERE source_id=$1 AND status='approved'", [s.id]);
      await pool.query("INSERT INTO admin_audit_log(admin_id,actor_username,action,target_type,target_id,details) VALUES(NULL,'system','source.license_expired','content_source',$1,$2)",
        [String(s.id), JSON.stringify({ name: s.name, removed_posts: ids.length })]);
      if (log && log.warn) log.warn('[import-hub] license expired for source', s.id, 'removed posts:', ids.length);
    }
    return exp.rows.length;
  }

  async function runSync(source) {
    if (!source.is_active) throw Object.assign(new Error('source_paused'), { code: 'source_paused', status: 409 });
    if (source.status === 'license_expired') throw Object.assign(new Error('license_expired'), { code: 'license_expired', status: 409 });
    if (source.kind !== 'rss') {
      // Embed-only platforms are added link by link (official embed / oEmbed); there is no scraping here.
      await pool.query('UPDATE content_sources SET last_sync_at=now() WHERE id=$1', [source.id]);
      return { fetched: 0, added: 0, skipped: 0, failed: 0, mode: 'manual_links' };
    }
    const feedUrl = safeHttpUrl(source.feed_url);
    if (!feedUrl) throw Object.assign(new Error('invalid_feed_url'), { code: 'invalid_feed_url', status: 400 });
    let xml = '', stat = { fetched: 0, added: 0, skipped: 0, failed: 0 };
    try {
      const r = await doFetch(feedUrl, { headers: { 'user-agent': 'SOCIA-Import/1.0 (+https://socia.app)', accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }, redirect: 'follow', signal: AbortSignal.timeout(9000) });
      if (!r.ok) throw new Error('feed_http_' + r.status);
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      if (ct && !/xml|rss|atom|text\/plain/.test(ct)) throw new Error('feed_not_xml');
      xml = await r.text();
      if (xml.length > MAX_FEED_BYTES) throw new Error('feed_too_large');
    } catch (e) {
      const msg = String((e && e.message) || 'feed_fetch_failed').slice(0, 180);
      await pool.query("UPDATE content_sources SET last_sync_at=now(), last_error=$2 WHERE id=$1", [source.id, msg]);
      throw Object.assign(new Error('sync_failed'), { code: 'sync_failed', status: 502, detail: msg });
    }
    const items = parseFeed(xml);
    stat.fetched = items.length;
    for (const it of items) {
      if (!safeHttpUrl(it.url) || !safeHttpUrl(it.image || 'https://x/') ) { stat.failed++; continue; }
      const ins = await pool.query(
        `INSERT INTO import_items(source_id, external_id, url, title, author, thumbnail_url, summary, status)
         VALUES($1,$2,$3,$4,$5,$6,$7,'pending')
         ON CONFLICT (source_id, external_id) DO NOTHING RETURNING id`,
        [source.id, it.external_id, it.url, it.title, it.author || source.name, it.image || null, it.summary || null]);
      if (ins.rows[0]) stat.added++; else stat.skipped++;
    }
    await pool.query("UPDATE content_sources SET last_sync_at=now(), last_error=NULL, status='connected' WHERE id=$1", [source.id]);
    return stat;
  }

  async function downloadImage(url) {
    const safe = safeHttpUrl(url);
    if (!safe) throw Object.assign(new Error('invalid_media_url'), { code: 'invalid_media_url', status: 400 });
    let r;
    try {
      r = await doFetch(safe, { headers: { 'user-agent': 'SOCIA-Import/1.0' }, redirect: 'follow', signal: AbortSignal.timeout(9000) });
    } catch (e) {
      throw Object.assign(new Error('media_fetch_failed'), { code: 'media_fetch_failed', status: 502 });
    }
    if (!r.ok) throw Object.assign(new Error('media_fetch_failed'), { code: 'media_fetch_failed', status: 502 });
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = detectMediaType(buf);
    if (buf.length > MAX_MEDIA_BYTES || !ct || !ct.startsWith('image/')) throw Object.assign(new Error('unsupported_media_type'), { code: 'unsupported_media_type', status: 415 });
    const name = newMediaName();
    await storage.save(name, buf, ct, null);
    return { name, contentType: ct, path: '/media/' + name };
  }

  const err = (status, code, extra = {}) => Object.assign(new Error(code), { status, code, ...extra });

  // Mount admin endpoints on the existing admin router (re-uses adminAuth/need/audit so permissions stay server-side).
  function attachAdmin(router, { adminAuth, need, audit, ah }) {
    const canManageSources = (req, res, next) => {
      // Sources change what the platform ingests: owner/admin only, and only with content.moderate.
      if (req.admin && ['owner', 'admin'].includes(req.admin.role)) return next();
      return res.status(403).json({ error: 'forbidden', required: 'admin' });
    };
    const str = v => (typeof v === 'string' ? v : '');
    const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };

    router.get('/sources', adminAuth, need('content.view'), ah(async (req, res) => {
      await sweepExpired();
      const { rows } = await pool.query(
        `SELECT s.*,
           (SELECT count(*)::int FROM import_items i WHERE i.source_id=s.id) AS items_total,
           (SELECT count(*)::int FROM import_items i WHERE i.source_id=s.id AND i.status='pending') AS items_pending,
           (SELECT count(*)::int FROM import_items i WHERE i.source_id=s.id AND i.status='approved') AS items_published,
           (SELECT count(*)::int FROM import_items i WHERE i.source_id=s.id AND i.status='rejected') AS items_rejected,
           (SELECT count(*)::int FROM import_items i WHERE i.source_id=s.id AND i.status='removed') AS items_removed
         FROM content_sources s ORDER BY s.id DESC`);
      res.json({ rows, kinds: SOURCE_KINDS, licenses: LICENSE_TYPES, sections: SECTIONS });
    }));

    router.post('/sources', adminAuth, need('content.moderate'), canManageSources, ah(async (req, res) => {
      const b = req.body || {};
      const name = str(b.name).trim().slice(0, 120);
      const kind = SOURCE_KINDS.includes(b.kind) ? b.kind : null;
      const license_type = LICENSE_TYPES.includes(b.license_type) ? b.license_type : 'unknown';
      if (!name || !kind) return res.status(400).json({ error: 'invalid_source' });
      if (kind === 'rss' && !safeHttpUrl(b.feed_url)) return res.status(400).json({ error: 'invalid_feed_url' });
      if ((b.license_type || 'unknown') !== license_type) return res.status(400).json({ error: 'invalid_license' });
      const cats = Array.isArray(b.categories) ? b.categories.filter(c => SECTIONS.includes(c)) : [];
      const section = SECTIONS.includes(b.default_section) ? b.default_section : 'explore';
      const expires = b.license_expires_at ? new Date(b.license_expires_at) : null;
      if (expires && Number.isNaN(expires.getTime())) return res.status(400).json({ error: 'invalid_expiry' });
      const { rows } = await pool.query(
        `INSERT INTO content_sources(name, kind, feed_url, homepage_url, license_type, license_note, categories, default_section, license_expires_at, created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10) RETURNING *`,
        [name, kind, safeHttpUrl(b.feed_url), safeHttpUrl(b.homepage_url), license_type, str(b.license_note).slice(0, 400), JSON.stringify(cats), section, expires, req.admin.id]);
      await audit(req.admin, 'source.create', 'content_source', rows[0].id, { name, kind, license_type }, req);
      res.status(201).json(rows[0]);
    }));

    router.patch('/sources/:id', adminAuth, need('content.moderate'), canManageSources, ah(async (req, res) => {
      const id = int(req.params.id, -1);
      const b = req.body || {};
      const cur = (await pool.query('SELECT * FROM content_sources WHERE id=$1', [id])).rows[0];
      if (!cur) return res.status(404).json({ error: 'not_found' });
      const is_active = typeof b.is_active === 'boolean' ? b.is_active : cur.is_active;
      const license_type = b.license_type !== undefined ? (LICENSE_TYPES.includes(b.license_type) ? b.license_type : null) : cur.license_type;
      if (!license_type) return res.status(400).json({ error: 'invalid_license' });
      const license_note = b.license_note !== undefined ? str(b.license_note).slice(0, 400) : cur.license_note;
      let license_expires_at = cur.license_expires_at;
      if (b.license_expires_at !== undefined) {
        if (b.license_expires_at === null || b.license_expires_at === '') license_expires_at = null;
        else { const d = new Date(b.license_expires_at); if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'invalid_expiry' }); license_expires_at = d; }
      }
      const feed_url = b.feed_url !== undefined ? safeHttpUrl(b.feed_url) : cur.feed_url;
      if (cur.kind === 'rss' && !feed_url) return res.status(400).json({ error: 'invalid_feed_url' });
      const { rows } = await pool.query(
        `UPDATE content_sources SET is_active=$2, license_type=$3, license_note=$4, license_expires_at=$5, feed_url=$6,
           status = CASE WHEN $2 = FALSE THEN 'paused' WHEN status IN ('paused','license_expired','pending') AND $2 = TRUE THEN 'connected' ELSE status END
         WHERE id=$1 RETURNING *`, [id, is_active, license_type, license_note, license_expires_at, feed_url]);
      await audit(req.admin, is_active ? 'source.update' : 'source.pause', 'content_source', id, { name: cur.name, is_active, license_type }, req);
      await sweepExpired();
      res.json(rows[0]);
    }));

    router.post('/sources/:id/sync', adminAuth, need('content.moderate'), canManageSources, ah(async (req, res) => {
      const id = int(req.params.id, -1);
      const src = (await pool.query('SELECT * FROM content_sources WHERE id=$1', [id])).rows[0];
      if (!src) return res.status(404).json({ error: 'not_found' });
      await sweepExpired();
      try {
        const stat = await runSync(src);
        await audit(req.admin, 'source.sync', 'content_source', id, stat, req);
        res.json({ ok: true, ...stat });
      } catch (e) {
        if (e.status) return res.status(e.status).json({ error: e.code, detail: e.detail || null });
        throw e;
      }
    }));

    router.get('/import-items', adminAuth, need('content.view'), ah(async (req, res) => {
      await sweepExpired();
      const status = ['pending', 'approved', 'rejected', 'removed', 'failed'].includes(req.query.status) ? req.query.status : 'pending';
      const srcId = int(req.query.source_id, 0) || null;
      const limit = Math.min(Math.max(int(req.query.limit, 40), 1), 100);
      const off = Math.max(int(req.query.offset, 0), 0);
      const where = 'WHERE i.status=$1 AND ($2::int IS NULL OR i.source_id=$2)';
      const total = (await pool.query(`SELECT count(*)::int n FROM import_items i ${where}`, [status, srcId])).rows[0].n;
      const rows = (await pool.query(
        `SELECT i.*, s.name AS source_name, s.kind AS source_kind, s.license_type, s.license_note, s.license_expires_at, s.is_active AS source_active, s.default_section
         FROM import_items i JOIN content_sources s ON s.id=i.source_id ${where}
         ORDER BY i.created_at DESC, i.id DESC LIMIT $3 OFFSET $4`, [status, srcId, limit, off])).rows;
      const counts = (await pool.query("SELECT count(*) FILTER (WHERE status='pending')::int pending, count(*) FILTER (WHERE status='approved')::int approved, count(*) FILTER (WHERE status='rejected')::int rejected, count(*) FILTER (WHERE status='removed')::int removed, count(*) FILTER (WHERE status='failed')::int failed FROM import_items")).rows[0];
      res.json({ rows, total, counts, status, sections: SECTIONS });
    }));

    // Add one external link for an embed-only platform (or a licensed creator). Metadata via official oEmbed when available.
    router.post('/import-items', adminAuth, need('content.moderate'), canManageSources, ah(async (req, res) => {
      const b = req.body || {};
      const source = (await pool.query('SELECT * FROM content_sources WHERE id=$1', [int(b.source_id, -1)])).rows[0];
      if (!source) return res.status(404).json({ error: 'not_found' });
      if (!source.is_active) return res.status(409).json({ error: 'source_paused' });
      const url = safeHttpUrl(b.url);
      if (!url) return res.status(400).json({ error: 'invalid_url' });
      let title = str(b.title).trim().slice(0, 240), author = str(b.author).trim().slice(0, 160), thumb = safeHttpUrl(b.thumbnail_url) || null;
      if (source.kind === 'youtube' && (!title || !author) && /(?:youtube\.com|youtu\.be)\//i.test(url)) {
        try {
          const o = await doFetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'SOCIA-Import/1.0' } });
          if (o.ok) { const j = await o.json(); title = title || String(j.title || '').slice(0, 240); author = author || String(j.author_name || '').slice(0, 160); thumb = thumb || safeHttpUrl(j.thumbnail_url); }
        } catch (e) { /* metadata stays manual; embedding still works */ }
      }
      if (!title) return res.status(400).json({ error: 'title_required' });
      const ins = await pool.query(
        `INSERT INTO import_items(source_id, external_id, url, title, author, thumbnail_url, summary, embed_only, status)
         VALUES($1,$2,$3,$4,$5,$6,$7,TRUE,'pending')
         ON CONFLICT (source_id, external_id) DO NOTHING RETURNING *`,
        [source.id, url.slice(0, 400), url, title, author || source.name, thumb, str(b.summary).slice(0, 600) || null]);
      if (!ins.rows[0]) return res.status(409).json({ error: 'duplicate_item' });
      await audit(req.admin, 'import.item_added', 'import_item', ins.rows[0].id, { source_id: source.id, url }, req);
      res.status(201).json(ins.rows[0]);
    }));

    router.post('/import-items/:id/decision', adminAuth, need('content.moderate'), ah(async (req, res) => {
      const id = int(req.params.id, -1);
      const b = req.body || {};
      const decision = b.decision === 'approve' ? 'approve' : (b.decision === 'reject' ? 'reject' : null);
      if (!decision) return res.status(400).json({ error: 'invalid_decision' });
      const reason = str(b.reason).trim().slice(0, 300);
      const item = (await pool.query('SELECT * FROM import_items WHERE id=$1', [id])).rows[0];
      if (!item) return res.status(404).json({ error: 'not_found' });
      if (item.status !== 'pending') return res.status(409).json({ error: 'already_decided' });
      const source = (await pool.query('SELECT * FROM content_sources WHERE id=$1', [item.source_id])).rows[0];
      if (!source) return res.status(404).json({ error: 'not_found' });

      // Only owner/admin can publish imported content; moderators may only reject it.
      const canPublish = ['owner', 'admin'].includes(req.admin.role);

      if (decision === 'reject') {
        if (!reason) return res.status(400).json({ error: 'reason_required' });
        await pool.query("UPDATE import_items SET status='rejected', decision_reason=$2, decided_by=$3, decided_at=now() WHERE id=$1 AND status='pending'", [id, reason, req.admin.id]);
        await audit(req.admin, 'import.item_rejected', 'import_item', id, { source_id: source.id, url: item.url, reason }, req);
        return res.json({ ok: true, status: 'rejected' });
      }

      if (!canPublish) return res.status(403).json({ error: 'forbidden', required: 'admin' });
      if (!source.is_active) return res.status(409).json({ error: 'source_inactive' });
      if (source.license_expires_at && new Date(source.license_expires_at) <= new Date()) return res.status(409).json({ error: 'license_expired' });
      if (!licenseAllowed(source, item.embed_only)) return res.status(409).json({ error: 'license_required' });
      if (!['owner', 'admin'].includes(req.admin.role)) return res.status(403).json({ error: 'forbidden' });

      const section = SECTIONS.includes(b.section) ? b.section : (SECTIONS.includes(source.default_section) ? source.default_section : 'explore');
      const category = SECTIONS.includes(b.category) ? b.category : null;
      let mediaPath = null, kind = 'text';
      if (!item.embed_only) {
        if (!item.thumbnail_url) return res.status(409).json({ error: 'no_media' });
        try {
          const saved = await downloadImage(item.thumbnail_url);
          mediaPath = saved.path; kind = 'photo';
        } catch (e) {
          if (e.status) return res.status(e.status).json({ error: e.code });
          throw e;
        }
      }
      const uid = await systemUserId();
      const postId = 'imp' + item.id + Math.random().toString(36).slice(2, 6);
      await pool.query(
        `INSERT INTO posts(id, user_id, kind, caption, media_path, moderation_status, source_id, source_name, source_author, source_url, embed_url, source_license, embed_only, category)
         VALUES($1,$2,$3,$4,$5,'approved',$6,$7,$8,$9,$10,$11,$12,$13)`,
        [postId, uid, kind, item.title, mediaPath, source.id, source.name, item.author || null, item.url, item.embed_only ? item.url : null, source.license_type, !!item.embed_only, category || section]);
      await pool.query("UPDATE import_items SET status='approved', post_id=$2, decision_reason=$3, decided_by=$4, decided_at=now(), section=$5, category=$6 WHERE id=$1 AND status='pending'",
        [id, postId, reason || null, req.admin.id, section, category]);
      await audit(req.admin, 'import.item_approved', 'import_item', id, { source_id: source.id, post_id: postId, section, reason, license_type: source.license_type }, req);
      res.json({ ok: true, status: 'approved', post_id: postId, section });
    }));

    // Revoke a published imported post (permission ended, takedown request, policy change).
    router.post('/import-items/:id/revoke', adminAuth, need('content.moderate'), canManageSources, ah(async (req, res) => {
      const id = int(req.params.id, -1);
      const reason = str((req.body || {}).reason).trim().slice(0, 300) || 'removed';
      const item = (await pool.query('SELECT * FROM import_items WHERE id=$1', [id])).rows[0];
      if (!item) return res.status(404).json({ error: 'not_found' });
      if (item.status !== 'approved') return res.status(409).json({ error: 'not_published' });
      if (item.post_id) await pool.query('DELETE FROM posts WHERE id=$1', [item.post_id]);
      await pool.query("UPDATE import_items SET status='removed', post_id=NULL, decision_reason=$2, decided_by=$3, decided_at=now() WHERE id=$1", [id, reason, req.admin.id]);
      await audit(req.admin, 'import.item_revoked', 'import_item', id, { source_id: item.source_id, post_id: item.post_id, reason }, req);
      res.json({ ok: true, status: 'removed' });
    }));

    router.get('/import/overview', adminAuth, need('content.view'), ah(async (req, res) => {
      await sweepExpired();
      const s = (await pool.query("SELECT count(*)::int total, count(*) FILTER (WHERE is_active)::int active, count(*) FILTER (WHERE status='license_expired')::int expired, count(*) FILTER (WHERE last_error IS NOT NULL AND last_error <> 'license_expired')::int failing FROM content_sources")).rows[0];
      const i = (await pool.query("SELECT count(*) FILTER (WHERE status='pending')::int pending, count(*) FILTER (WHERE status='approved')::int published, count(*) FILTER (WHERE status='removed')::int removed FROM import_items")).rows[0];
      res.json({ sources: s, items: i });
    }));
  }

  return { attachAdmin, sweepExpired, runSync, parseFeed, systemUserId };
}

module.exports = { createImportHub, parseFeed, SOURCE_KINDS, LICENSE_TYPES, SECTIONS };
