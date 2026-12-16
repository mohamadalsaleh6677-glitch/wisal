'use strict';
// Moderation service: applies the text/media review engine at write-time, records every decision,
// runs the progressive sanction ladder (warnings → restriction → suspension; bans are ALWAYS human)
// and publishes/unpublishes content. Vision analysis is OPTIONAL and only runs when an external
// provider is configured (VISION_PROVIDER=http + VISION_API_URL + VISION_API_KEY).
const crypto = require('crypto');
const engine = require('./moderation');

const SEV = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
const VISION_FLAG_LABELS = /(nsfw|nudity|nude|sexual|porn|adult|explicit|gore|violence|violent|weapon|gun|drug|csam|child|minor|abuse|selfharm|self-harm|hate)/i;
const VISION_CRITICAL = /(csam|child sexual|child_abuse|child abuse|minor sexual|loli)/i;
const noop = () => {};

function createModeration({ pool, env = {}, log = console }) {
  const visionProvider = String(env.VISION_PROVIDER || 'none').toLowerCase();
  const visionUrl = String(env.VISION_API_URL || '');
  const visionKey = String(env.VISION_API_KEY || '');
  const visionThreshold = Number(env.VISION_THRESHOLD || 0.7);
  const visionEnabled = visionProvider === 'http' && /^https?:\/\//.test(visionUrl);
  const mediaReviewRequired = env.MEDIA_REVIEW_REQUIRED === 'true';
  const visionTimeout = Number(env.VISION_TIMEOUT_MS || 5000);

  const sha = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');

  // ---- optional external computer-vision provider (strict JSON contract, see README) ----
  // Request:  POST VISION_API_URL  Authorization: Bearer VISION_API_KEY
  //           { content_type, image_base64, context }
  // Response: { labels: [{ name, score }], nsfw?, violence?, csam? }  (extra boolean fields optional)
  async function analyzeMedia(buffer, contentType) {
    if (!visionEnabled) return { configured: false, scanned: false, flagged: false, labels: [] };
    if (!buffer || !buffer.length) return { configured: true, scanned: false, flagged: false, labels: [] };
    if (!String(contentType || '').startsWith('image/') && !String(contentType || '').startsWith('video/')) return { configured: true, scanned: false, flagged: false, labels: [] };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), visionTimeout);
    try {
      const r = await fetch(visionUrl, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', ...(visionKey ? { Authorization: 'Bearer ' + visionKey } : {}) },
        body: JSON.stringify({ content_type: contentType, image_base64: buffer.toString('base64'), context: 'socia_moderation' }),
      });
      if (!r.ok) return { configured: true, scanned: false, flagged: false, labels: [], error: 'vision_http_' + r.status };
      const data = await r.json().catch(() => null);
      if (!data || typeof data !== 'object') return { configured: true, scanned: false, flagged: false, labels: [], error: 'vision_bad_response' };
      const labels = Array.isArray(data.labels) ? data.labels.filter(l => l && typeof l.name === 'string').map(l => ({ name: l.name.slice(0, 60), score: Number(l.score) || 0 })) : [];
      let flagged = false, critical = false; const hits = [];
      for (const l of labels) {
        if (l.score >= visionThreshold && VISION_FLAG_LABELS.test(l.name)) { flagged = true; hits.push(l.name); if (VISION_CRITICAL.test(l.name)) critical = true; }
      }
      for (const k of ['nsfw', 'violence', 'csam']) if (data[k] === true) { flagged = true; hits.push(k); if (k === 'csam') critical = true; }
      return { configured: true, scanned: true, flagged, critical, labels: labels.slice(0, 8), hits };
    } catch (e) {
      return { configured: true, scanned: false, flagged: false, labels: [], error: e && e.name === 'AbortError' ? 'vision_timeout' : 'vision_error' };
    } finally { clearTimeout(timer); }
  }

  // Combine text + media verdicts. Never returns 'accepted' for a hard text violation.
  async function evaluate({ text = '', context = 'post', media = null } = {}) {
    const t = engine.evaluateText(text, { context });
    let decision = t.decision, severity = t.severity, categories = t.categories.slice(), reasons = t.reasons.slice(), findings = t.findings.slice();
    let mediaScanned = false, mediaNotes = null, vision = { configured: visionEnabled, scanned: false };
    if (media && media.buffer) {
      vision = await analyzeMedia(media.buffer, media.contentType);
      mediaScanned = !!vision.scanned;
      if (vision.scanned && vision.flagged) {
        mediaNotes = 'flagged:' + (vision.hits || []).join(',');
        const cat = vision.critical ? 'csam' : 'media_flagged';
        if (!categories.includes(cat)) categories.push(cat);
        if (!reasons.includes(cat)) reasons.push(cat);
        if (vision.critical) { decision = 'rejected'; severity = 'critical'; }
        else if (decision !== 'rejected') { decision = 'review'; if (SEV[severity] < SEV.high) severity = 'high'; }
      } else if (vision.configured && !vision.scanned) {
        mediaNotes = vision.error || 'vision_unavailable';
        if (decision === 'accepted') decision = 'review';
        if (!reasons.includes('vision_error')) reasons.push('vision_error');
        if (!categories.includes('vision_error')) categories.push('vision_error');
      } else if (!vision.configured) {
        mediaNotes = 'no_vision_provider';
        if (decision === 'accepted' && mediaReviewRequired) {
          decision = 'review'; if (!categories.includes('media_unscanned')) categories.push('media_unscanned');
          if (!reasons.includes('media_unscanned')) reasons.push('media_unscanned');
        }
      }
    }
    if (!reasons.length && decision === 'review') reasons.push('human_review');
    if (!reasons.length && decision === 'needs_edit') reasons.push('insult');
    return {
      decision, severity, categories, reasons: [...new Set(reasons)], matched: findings.map(f => ({ cat: f.cat, sev: f.sev, count: f.count || 1 })),
      media_scanned: mediaScanned, media_notes: mediaNotes, vision,
    };
  }

  const statusOf = decision => ({ accepted: 'approved', rejected: 'rejected', needs_edit: 'needs_edit', review: 'review' }[decision] || 'review');

  async function recordItem({ contentType, contentId = null, parentId = null, userId = null, username = null, text = '', payload = {}, mediaPath = null, mediaType = null, result, source = 'auto', status = null, published = false }) {
    const r = await pool.query(
      `INSERT INTO moderation_items(content_type,content_id,parent_id,user_id,username,payload,text_snapshot,text_hash,status,decision,severity,categories,reasons,matched,media_path,media_type,media_scanned,media_notes,source,is_published)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [contentType, contentId === null ? null : String(contentId), parentId === null ? null : String(parentId), userId, username,
        JSON.stringify(payload || {}), String(text || '').slice(0, 2000), sha(text), status || statusOf(result.decision), result.decision,
        result.severity || 'none', result.categories || [], JSON.stringify(result.reasons || []), JSON.stringify(result.matched || []),
        mediaPath, mediaType, !!result.media_scanned, result.media_notes || null, source, !!published]);
    return r.rows[0];
  }

  async function decisionLog({ itemId, adminId = null, actorUsername = 'system', actorRole = 'system', action, fromStatus = null, toStatus = null, note = '' }) {
    await pool.query('INSERT INTO moderation_decisions(item_id,admin_id,actor_username,actor_role,action,from_status,to_status,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [itemId, adminId, actorUsername, actorRole, action, fromStatus, toStatus, note || null]);
  }

  // ---- progressive sanctions (never a ban automatically) ----
  async function activeSanctions(userId) {
    const { rows } = await pool.query(
      `SELECT * FROM user_sanctions WHERE user_id=$1 AND is_active=TRUE AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC`, [userId]);
    return rows;
  }
  async function applySanction({ userId, type, categories = [], reason = '', itemId = null, source = 'auto', issuedBy = null, issuedByUsername = null, hours = null, needsReview = false }) {
    let expiresAt = null;
    if (hours) { const r = await pool.query("SELECT now() + ($1 || ' hours')::interval AS t", [String(hours)]); expiresAt = r.rows[0].t; }
    const s = (await pool.query(
      `INSERT INTO user_sanctions(user_id,type,categories,reason,item_id,source,issued_by,issued_by_username,expires_at,needs_review) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [userId, type, categories, String(reason || '').slice(0, 400), itemId, source, issuedBy, issuedByUsername, expiresAt, !!needsReview])).rows[0];
    if (type === 'suspension' || type === 'ban') {
      await pool.query(
        `UPDATE users SET moderation_status=$2, moderation_reason=$3, moderated_at=now(), moderated_by=NULL, suspended_until=$4 WHERE id=$1`,
        [userId, type === 'ban' ? 'banned' : (issuedBy ? 'disabled' : 'disabled'), String(reason || '').slice(0, 300), expiresAt]);
    } else if (type === 'feature_restriction') {
      await pool.query('UPDATE users SET restricted_until=$2, restriction_reason=$3 WHERE id=$1', [userId, expiresAt, String(reason || '').slice(0, 300)]);
    }
    return s;
  }
  // Called right after an automatic 'rejected' verdict. Ladder keyed by severity + prior violations in 30 days.
  async function autoSanction({ userId, item, result }) {
    if (!userId) return null;
    const priors = (await pool.query(
      `SELECT count(*)::int n FROM user_sanctions WHERE user_id=$1 AND type IN ('warning','feature_restriction','suspension') AND reason NOT LIKE '[lifted]%' AND created_at > now() - interval '30 days'`, [userId])).rows[0].n;
    const sev = result.severity || 'low';
    const base = { userId, categories: result.categories || [], reason: (result.reasons || []).join(', ').slice(0, 300) || 'community standards violation', itemId: item ? item.id : null, source: 'auto' };
    if (sev === 'critical') return applySanction({ ...base, type: 'suspension', hours: 72, needsReview: true, reason: 'critical violation pending human review: ' + base.reason });
    if (sev === 'high') {
      if (priors >= 1) return applySanction({ ...base, type: 'suspension', hours: 24, needsReview: true });
      return applySanction({ ...base, type: 'warning' });
    }
    if (priors >= 2) return applySanction({ ...base, type: 'feature_restriction', hours: 24 });
    return applySanction({ ...base, type: 'warning' });
  }
  async function liftSanction(sanctionId, adminId = null, note = '') {
    const { rows } = await pool.query('UPDATE user_sanctions SET is_active=FALSE, lifted_by=$2, lifted_at=now(), reason=CASE WHEN reason LIKE \'[lifted]%\' THEN reason ELSE \'[lifted] \' || COALESCE($3, \'\') || \' \' || reason END WHERE id=$1 AND is_active=TRUE RETURNING *', [sanctionId, adminId, note || '']);
    const s = rows[0]; if (!s) return null;
    if (s.type === 'suspension' || s.type === 'ban') {
      // restore account only if no other active suspension/ban remains
      const still = (await pool.query("SELECT count(*)::int n FROM user_sanctions WHERE user_id=$1 AND is_active=TRUE AND lifted_at IS NULL AND type IN ('suspension','ban') AND (expires_at IS NULL OR expires_at > now())", [s.user_id])).rows[0].n;
      if (!still) await pool.query("UPDATE users SET moderation_status='active', moderation_reason=NULL, suspended_until=NULL WHERE id=$1", [s.user_id]);
    }
    if (s.type === 'feature_restriction') {
      const still = (await pool.query("SELECT count(*)::int n FROM user_sanctions WHERE user_id=$1 AND is_active=TRUE AND lifted_at IS NULL AND type='feature_restriction' AND (expires_at IS NULL OR expires_at > now())", [s.user_id])).rows[0].n;
      if (!still) await pool.query('UPDATE users SET restricted_until=NULL, restriction_reason=NULL WHERE id=$1', [s.user_id]);
    }
    return s;
  }

  // ---- publish / unpublish / remove content ----
  async function setContentStatus(contentType, contentId, status) {
    if (!contentId) return false;
    if (contentType === 'post') { const r = await pool.query('UPDATE posts SET moderation_status=$2 WHERE id=$1', [contentId, status]); return r.rowCount > 0; }
    if (contentType === 'comment') { const r = await pool.query('UPDATE comments SET moderation_status=$2 WHERE id=$1', [contentId, status]); return r.rowCount > 0; }
    if (contentType === 'story') { const r = await pool.query('UPDATE stories SET moderation_status=$2 WHERE id=$1', [contentId, status]); return r.rowCount > 0; }
    return false;
  }
  // Publish a pending/approved item; for items rejected before insert, recreate the content from payload when possible.
  async function publishItem(item) {
    if (item.content_id && item.content_type !== 'profile' && item.content_type !== 'message') {
      const ok = await setContentStatus(item.content_type, item.content_id, 'approved');
      if (ok) return { published: true, content_id: item.content_id };
    }
    const p = item.payload || {};
    if (item.content_type === 'post' && p.id && p.kind) {
      let mediaPath = item.media_path || null;
      const r = await pool.query(
        `INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename,moderation_status,created_at)
         VALUES($1,$2,$3,$4,$5,$6,'approved',now()) ON CONFLICT (id) DO UPDATE SET moderation_status='approved' RETURNING id`,
        [p.id, item.user_id, p.kind, String(p.caption || '').slice(0, 2000), mediaPath, p.original_filename || null]);
      return { published: true, content_id: r.rows[0].id, recreated: true };
    }
    if (item.content_type === 'comment' && p.post_id && String(p.body || '').trim()) {
      const r = await pool.query("INSERT INTO comments(user_id,post_id,body,parent_id,moderation_status) VALUES($1,$2,$3,$4,'approved') RETURNING id",
        [item.user_id, p.post_id, String(p.body).slice(0, 1000), p.parent_id || null]);
      return { published: true, content_id: String(r.rows[0].id), recreated: true };
    }
    return { published: false };
  }

  return { evaluate, recordItem, decisionLog, autoSanction, applySanction, liftSanction, activeSanctions, setContentStatus, publishItem, analyzeMedia, statusOf, visionEnabled, mediaReviewRequired, visionProvider };
}

module.exports = { createModeration };
