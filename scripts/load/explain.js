'use strict';
// Wave3 local EXPLAIN (ANALYZE, BUFFERS) collector for the hot queries on seeded synthetic data.
//   DATABASE_URL=... node scripts/load/explain.js --users-file /tmp/socia-wave1/load-users.json --out /tmp/socia-wave1/w3/explain.json
// DML plans run inside BEGIN ... ROLLBACK so nothing is left behind.
const fs = require('node:fs');
const { Client } = require('pg');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
const USERS_FILE = arg('users-file', '/tmp/socia-wave1/load-users.json');
const OUT = arg('out', '/tmp/socia-wave1/w3/explain.json');
const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')).users;
const u = users[0];
const uname = users[1].username;

const H = [
  { name: 'auth_session', params: [u.id, 'x'.repeat(64)], sql:
    `SELECT u.id, u.username, u.moderation_status, u.suspended_until, u.token_version, u.is_private,
            s.id AS session_id, s.revoked_at, s.expires_at
       FROM users u LEFT JOIN user_sessions s ON s.id=$2 AND s.user_id=u.id
      WHERE u.id=$1` },
  { name: 'feed_page', params: [null, 21, 0, u.id, null, null], sql:
    `WITH page AS (
       SELECT p.id,p.user_id,p.kind,p.caption,p.media_path,p.original_filename,p.duration_seconds,p.created_at,
              p.view_count,p.pinned_at, to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_ts,
              p.source_name,p.source_author,p.source_url,p.embed_url,p.source_license,p.embed_only,p.category,
              u.username,u.display_name,u.avatar_url,u.is_system,u.is_private AS _author_private
       FROM posts p JOIN users u ON u.id=p.user_id
       WHERE ($1::text IS NULL OR p.kind=$1) AND p.moderation_status='approved' AND u.moderation_status='active'
         AND (NOT u.is_private OR ($4::int IS NOT NULL AND (u.id=$4 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$4 AND f.following_id=u.id AND f.status='accepted'))))
         AND ($4::int IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$4 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$4)))
         AND ($5::timestamptz IS NULL OR (p.created_at, p.id) < ($5::timestamptz, $6::text))
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT $2 OFFSET $3)
     SELECT * FROM page` },
  { name: 'profile', params: [uname, u.id], sql:
    `WITH u AS (SELECT * FROM users WHERE username=$1 AND moderation_status='active'),
       rel AS (SELECT
         EXISTS(SELECT 1 FROM follows f, u WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='accepted') AS is_following,
         EXISTS(SELECT 1 FROM follows f, u WHERE f.follower_id=$2 AND f.following_id=u.id AND f.status='pending') AS follow_pending,
         EXISTS(SELECT 1 FROM user_blocks b, u WHERE $2::int IS NOT NULL AND ((b.blocker_id=$2 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$2))) AS blocked),
       vis AS (SELECT rel.*, (NOT COALESCE(u.is_private, FALSE) OR ($2::int IS NOT NULL AND ($2::int = u.id OR rel.is_following))) AS can_see FROM u, rel)
     SELECT u.*, v.blocked, v.is_following, v.follow_pending, v.can_see,
            CASE WHEN v.can_see THEN (SELECT count(*)::int FROM posts p WHERE p.user_id=u.id AND p.moderation_status='approved') ELSE 0 END AS posts_count,
            (SELECT count(*)::int FROM follows f WHERE f.following_id=u.id AND f.status='accepted') AS followers_count,
            (SELECT count(*)::int FROM follows f WHERE f.follower_id=u.id AND f.status='accepted') AS following_count
     FROM u, vis v` },
  { name: 'messages_read', params: [u.id, u.peerId], sql:
    `SELECT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=$2) OR (b.blocker_id=$2 AND b.blocked_id=$1)) AS blocked,
            COALESCE((SELECT json_agg(x) FROM (
              SELECT m.id,m.from_id,m.to_id,m.group_id,m.body,m.kind,m.media_path,m.media_mime,m.media_name,m.media_size,
                     m.duration_seconds,m.reply_to,m.delivered_at,m.read_at,m.deleted_at,m.created_at,
                     u.username,u.display_name,u.avatar_url
              FROM messages m JOIN users u ON u.id=m.from_id
              WHERE m.group_id IS NULL AND ((m.from_id=$1 AND m.to_id=$2) OR (m.from_id=$2 AND m.to_id=$1))
              ORDER BY m.created_at ASC LIMIT 200) x), '[]'::json) AS items` },
  { name: 'threads', params: [u.id], sql:
    `WITH mine AS (
       SELECT m.*, CASE WHEN m.from_id=$1 THEN m.to_id ELSE m.from_id END AS other_id
       FROM messages m WHERE m.group_id IS NULL AND (m.from_id=$1 OR m.to_id=$1)),
     latest AS (SELECT DISTINCT ON (other_id) other_id, body, created_at, from_id, kind, deleted_at FROM mine ORDER BY other_id, created_at DESC)
     SELECT u.id,u.username,u.display_name,u.avatar_url,
            CASE WHEN l.deleted_at IS NULL THEN l.body ELSE '' END AS last_body,
            CASE WHEN l.deleted_at IS NULL THEN l.kind ELSE 'deleted' END AS last_kind,
            l.created_at AS last_at, (l.from_id=$1) AS last_from_me,
            (SELECT count(*)::int FROM messages x WHERE x.from_id=l.other_id AND x.to_id=$1 AND x.group_id IS NULL AND x.read_at IS NULL AND x.deleted_at IS NULL) AS unread
     FROM latest l JOIN users u ON u.id=l.other_id
     WHERE NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=l.other_id) OR (b.blocker_id=l.other_id AND b.blocked_id=$1))
     ORDER BY l.created_at DESC LIMIT 100` },
  { name: 'notifications_list', params: [u.id], sql:
    `SELECT n.id,n.type,n.post_id,n.actor_id,n.is_read,n.created_at,
            u.username AS actor_username, u.display_name AS actor_name, u.avatar_url
     FROM notifications n LEFT JOIN users u ON u.id=n.actor_id
     WHERE n.user_id=$1 AND (n.post_id IS NULL OR EXISTS(SELECT 1 FROM posts p WHERE p.id=n.post_id AND p.moderation_status='approved'))
       AND (n.actor_id IS NULL OR NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=n.actor_id) OR (b.blocker_id=n.actor_id AND b.blocked_id=$1)))
     ORDER BY n.created_at DESC LIMIT 50` },
  { name: 'groups_list', params: [u.id], sql:
    `SELECT g.id, g.name, g.avatar_url, g.owner_id, g.created_at,
            (SELECT count(*)::int FROM chat_group_members x WHERE x.group_id=g.id) AS member_count,
            lm.body AS last_body, lm.kind AS last_kind, lm.media_name AS last_media_name, lm.created_at AS last_at,
            lm.from_id AS last_from_id, lu.username AS last_username, lm.deleted_at AS last_deleted_at,
            (SELECT count(*)::int FROM messages x WHERE x.group_id=g.id AND x.deleted_at IS NULL AND x.from_id<>$1
               AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)) AS unread
     FROM chat_group_members m
     JOIN chat_groups g ON g.id=m.group_id
     LEFT JOIN LATERAL (SELECT body, kind, media_name, created_at, from_id, deleted_at FROM messages WHERE group_id=g.id ORDER BY created_at DESC LIMIT 1) lm ON true
     LEFT JOIN users lu ON lu.id=lm.from_id
     WHERE m.user_id=$1
     ORDER BY COALESCE(lm.created_at, g.created_at) DESC LIMIT 100` },
  { name: 'group_messages_page', params: [u.groupId, null], sql:
    `SELECT m.id,m.from_id,m.to_id,m.group_id,m.body,m.kind,m.media_path,m.media_mime,m.media_name,m.media_size,
            m.duration_seconds,m.reply_to,m.delivered_at,m.read_at,m.deleted_at,m.created_at, u.username, u.display_name, u.avatar_url
     FROM messages m JOIN users u ON u.id=m.from_id
     WHERE m.group_id=$1 AND ($2::timestamptz IS NULL OR m.created_at < $2)
     ORDER BY m.created_at DESC LIMIT 100` },
  { name: 'presence_online_among', params: [users.slice(0, 50).map(x => x.id), 30000], sql:
    `SELECT DISTINCT user_id FROM shared_presence WHERE user_id = ANY($1::int[]) AND last_seen_at > now() - ($2::double precision * interval '1 millisecond')` },
  { name: 'group_member_ids', params: [u.groupId], sql: 'SELECT user_id FROM chat_group_members WHERE group_id=$1' },
  { name: 'notifications_insert_batch', dml: true, params: [users.slice(1, 50).map(x => x.id), u.id, u.groupId], sql:
    `INSERT INTO notifications(user_id,actor_id,type,post_id)
     SELECT uid, $2, 'group_message', $3 FROM unnest($1::int[]) AS uid` },
  { name: 'notifications_insert_single', dml: true, params: [users[1].id, u.id, u.groupId], sql:
    `INSERT INTO notifications(user_id,actor_id,type,post_id) VALUES($1,$2,'group_message',$3)` },
  { name: 'shared_rate_limit_upsert', dml: true, params: ['explain:test:key', 60000], sql:
    `INSERT INTO shared_rate_limits(bucket_key, window_start, hits, reset_at)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) * 1000 / $2) * $2 / 1000), 1, to_timestamp((floor(extract(epoch FROM now()) * 1000 / $2) + 1) * $2 / 1000))
     ON CONFLICT (bucket_key, window_start) DO UPDATE SET hits = shared_rate_limits.hits + 1
     RETURNING hits, reset_at` },
  { name: 'delivered_sweep', dml: true, params: [u.id], sql:
    `UPDATE messages SET delivered_at=now() WHERE to_id=$1 AND delivered_at IS NULL AND group_id IS NULL AND deleted_at IS NULL RETURNING id, from_id` },
];

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, options: '-c application_name=wave3-explain' });
  await c.connect();
  const out = { generated_at: new Date().toISOString(), user_id: u.id, group_id: u.groupId, plans: {} };
  for (const h of H) {
    const sql = 'EXPLAIN (ANALYZE, BUFFERS) ' + h.sql;
    let rows;
    if (h.dml) {
      await c.query('BEGIN');
      try { rows = (await c.query(sql, h.params)).rows; } finally { await c.query('ROLLBACK'); }
    } else rows = (await c.query(sql, h.params)).rows;
    const lines = rows.map(r => r['QUERY PLAN']);
    const execLine = lines.find(l => /Execution Time/.test(l)) || '';
    const planLine = lines.find(l => /Planning Time/.test(l)) || '';
    out.plans[h.name] = {
      execution_ms: Number((execLine.match(/[\d.]+/) || [0])[0]),
      planning_ms: Number((planLine.match(/[\d.]+/) || [0])[0]),
      seq_scans: lines.filter(l => /Seq Scan/.test(l)).length,
      indexes_used: [...new Set(lines.map(l => (l.match(/Index (Only )?Scan(?: Backward)? using (\S+)/) || [])[2]).filter(Boolean))],
      plan: lines,
    };
    console.log(h.name.padEnd(28), String(out.plans[h.name].execution_ms).padStart(8) + 'ms', 'seq=' + out.plans[h.name].seq_scans, 'idx=' + out.plans[h.name].indexes_used.join(','));
  }
  fs.mkdirSync(require('node:path').dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log('EXPLAIN_DONE ' + OUT);
  await c.end();
})().catch(e => { console.error(e); process.exit(1); });
