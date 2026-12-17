#!/usr/bin/env node
'use strict';
/*
 * Safe deletion of ONE test account from a STAGING/TEST database only.
 *
 * Default mode is DRY-RUN: it opens a READ ONLY transaction, prints what would
 * be deleted, and rolls back. Nothing is changed unless --apply is passed
 * together with --confirm-username, --confirm-db and --i-confirm-staging.
 *
 * Usage:
 *   node scripts/delete-test-account.js --find="أبو عبيدة" --database-url=postgres://...
 *   node scripts/delete-test-account.js --id=12 --database-url=postgres://...
 *   node scripts/delete-test-account.js --id=12 --apply --confirm-username=abu_obayda \
 *        --confirm-db=wisal_staging --i-confirm-staging --database-url=postgres://...
 *
 * Connection string comes from --database-url or STAGING_DATABASE_URL.
 * DATABASE_URL is intentionally NOT used automatically (it may point to production).
 *
 * Refuses to run against production-looking targets (NODE_ENV/APP_ENV=production,
 * database named prod / wisal-db) and refuses to touch the founder account.
 */
require('dotenv').config();
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

const args = {};
for (const a of process.argv.slice(2)) {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/s);
  if (!m) { console.error('Unknown argument: ' + a); process.exit(2); }
  args[m[1]] = m[2] === undefined ? true : m[2];
}
const APPLY = args.apply === true || args.apply === 'true';
const JSON_OUT = args.json === true || args.json === 'true';
const FOUNDER_USERNAME = 'wasal01';

const HANDLED_TABLES = new Set([
  'users', 'posts', 'likes', 'comments', 'follows', 'saves', 'notifications',
  'stories', 'story_views', 'messages', 'media_files', 'follow_requests',
  'sessions', 'refresh_tokens', 'password_resets',
]);

function die(msg, code = 2) {
  if (JSON_OUT) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
  else console.error('ERROR: ' + msg);
  process.exit(code || 1);
}

function maskUrl(u) {
  try {
    const url = new URL(u);
    if (url.password) url.password = '***';
    return url.toString();
  } catch { return '<unparseable>'; }
}

function parseDbUrl(u) {
  try {
    const url = new URL(u);
    return {
      protocol: url.protocol.replace(':', ''),
      host: url.hostname,
      port: url.port || '5432',
      database: decodeURIComponent(url.pathname.replace(/^\//, '')),
      user: decodeURIComponent(url.username || ''),
      sslmode: url.searchParams.get('sslmode') || '',
    };
  } catch { return null; }
}

const RAW_URL = (typeof args['database-url'] === 'string' && args['database-url']) ||
  process.env.STAGING_DATABASE_URL || '';
if (!RAW_URL) {
  die('No staging database configured. Pass --database-url=postgres://... or set STAGING_DATABASE_URL. ' +
      '(DATABASE_URL is intentionally ignored to avoid touching production.)');
}
const URL_INFO = parseDbUrl(RAW_URL);
if (!URL_INFO) die('Could not parse the database URL.');

function envFlag(name) { return String(process.env[name] || '').toLowerCase(); }
const ENV_INFO = {
  NODE_ENV: process.env.NODE_ENV || null,
  APP_ENV: process.env.APP_ENV || null,
  ENVIRONMENT: process.env.ENVIRONMENT || null,
  RENDER: process.env.RENDER || null,
  RENDER_SERVICE_NAME: process.env.RENDER_SERVICE_NAME || null,
  RENDER_GIT_BRANCH: process.env.RENDER_GIT_BRANCH || null,
};

function environmentProblems() {
  const problems = [];
  for (const key of ['NODE_ENV', 'APP_ENV', 'ENVIRONMENT']) {
    if (['production', 'prod'].includes(envFlag(key))) problems.push(`${key}=${process.env[key]} looks like production`);
  }
  const db = (URL_INFO.database || '').toLowerCase();
  if (/(^|[_-])prod(uction)?([_-]|$)/.test(db)) problems.push(`database name "${URL_INFO.database}" looks like production`);
  if (db === 'wisal-db' || db === 'wisal') problems.push(`database name "${URL_INFO.database}" is the production database name`);
  if (/prod/i.test(URL_INFO.host || '')) problems.push(`database host "${URL_INFO.host}" looks like production`);
  if (URL_INFO.sslmode === 'disable' && envFlag('NODE_ENV') === 'production') problems.push('sslmode=disable in production');
  return problems;
}

async function tableExists(c, name) {
  const r = await c.query('SELECT to_regclass($1) IS NOT NULL AS ok', ['public.' + name]);
  return r.rows[0].ok;
}
async function columnExists(c, table, col) {
  const r = await c.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema=\'public\' AND table_name=$1 AND column_name=$2',
    [table, col]);
  return r.rowCount > 0;
}

async function findUsers(c, text) {
  const like = '%' + text + '%';
  const hasPrivate = await columnExists(c, 'users', 'is_private');
  const r = await c.query(
    `SELECT id, username, display_name, is_founder, created_at,
            ${hasPrivate ? 'is_private' : 'false AS is_private'},
            (SELECT count(*)::int FROM posts p WHERE p.user_id = users.id) AS posts,
            (SELECT count(*)::int FROM stories s WHERE s.user_id = users.id) AS stories
     FROM users
     WHERE username ILIKE $1 OR coalesce(display_name,'') ILIKE $1
     ORDER BY id`, [like]);
  return r.rows;
}

async function inspect(c, targetId) {
  const out = {};
  const hasTokenVersion = await columnExists(c, 'users', 'token_version');
  const hasPrivate = await columnExists(c, 'users', 'is_private');
  const hasFollowRequests = await tableExists(c, 'follow_requests');
  const hasStoryViews = await tableExists(c, 'story_views');
  const hasMedia = await tableExists(c, 'media_files');
  const hasStories = await tableExists(c, 'stories');
  const hasMessages = await tableExists(c, 'messages');
  const hasNotifications = await tableExists(c, 'notifications');
  const hasComments = await tableExists(c, 'comments');
  const hasParentId = hasComments ? await columnExists(c, 'comments', 'parent_id') : false;

  const u = await c.query(
    `SELECT id, username, display_name, is_founder, created_at, avatar_url,
            ${hasPrivate ? 'is_private' : 'false AS is_private'},
            ${hasTokenVersion ? 'token_version' : 'NULL::int AS token_version'}
     FROM users WHERE id = $1 ${APPLY ? 'FOR UPDATE' : ''}`, [targetId]);
  if (!u.rowCount) return { notFound: true };
  const user = u.rows[0];

  const posts = await c.query('SELECT id, kind, caption, media_path, original_filename, created_at FROM posts WHERE user_id=$1 ORDER BY created_at', [targetId]);
  const postIds = posts.rows.map(r => r.id);
  const stories = hasStories ? await c.query('SELECT id, media_path, created_at FROM stories WHERE user_id=$1', [targetId]) : { rows: [] };
  const storyIds = stories.rows.map(r => r.id);

  const media = new Set();
  const addMedia = p => { if (p && typeof p === 'string') { const n = p.split('?')[0].split('/').filter(Boolean).pop(); if (n) media.add(n); } };
  posts.rows.forEach(r => addMedia(r.media_path));
  stories.rows.forEach(r => addMedia(r.media_path));
  addMedia(user.avatar_url);
  let mediaOwnedRows = [];
  if (hasMedia) {
    const mr = await c.query('SELECT name, content_type, size FROM media_files WHERE user_id=$1 ORDER BY name', [targetId]);
    mediaOwnedRows = mr.rows;
    mr.rows.forEach(r => media.add(r.name));
  }
  // Media referenced by other users must never be deleted, even if linked to target somehow.
  const protectedMedia = new Set();
  const candidateNames = Array.from(media);
  if (candidateNames.length) {
    if (hasMedia) {
      const pr = await c.query(
        'SELECT DISTINCT name FROM media_files WHERE name = ANY($1::text[]) AND user_id IS NOT NULL AND user_id <> $2',
        [candidateNames, targetId]);
      pr.rows.forEach(r => protectedMedia.add(r.name));
    }
    const checkRef = async (sql, params, extract) => {
      try {
        const rr = await c.query(sql, params);
        rr.rows.forEach(r => { const n = extract(r); if (candidateNames.includes(n)) protectedMedia.add(n); });
      } catch (_) { /* referenced table/column shape differs; ignore */ }
    };
    await checkRef('SELECT media_path FROM posts WHERE user_id IS DISTINCT FROM $1 AND media_path IS NOT NULL', [targetId], r => (r.media_path || '').split('?')[0].split('/').filter(Boolean).pop());
    await checkRef('SELECT media_path FROM stories WHERE user_id IS DISTINCT FROM $1 AND media_path IS NOT NULL', [targetId], r => (r.media_path || '').split('?')[0].split('/').filter(Boolean).pop());
    await checkRef('SELECT avatar_url FROM users WHERE id IS DISTINCT FROM $1 AND avatar_url IS NOT NULL', [targetId], r => (r.avatar_url || '').split('?')[0].split('/').filter(Boolean).pop());
  }
  const mediaToDelete = candidateNames.filter(n => !protectedMedia.has(n));

  const counts = {};
  counts.posts = postIds.length;
  counts.likes = (await c.query('SELECT count(*)::int AS n FROM likes WHERE user_id=$1 OR post_id = ANY($2::text[])', [targetId, postIds])).rows[0].n;
  const hisComments = await c.query('SELECT id, post_id FROM comments WHERE user_id=$1', [targetId]);
  const hisCommentIds = hisComments.rows.map(r => r.id);
  const commentsOnHisPosts = postIds.length
    ? await c.query('SELECT id FROM comments WHERE post_id = ANY($1::text[])', [postIds])
    : { rows: [] };
  const allCommentIds = Array.from(new Set([...hisCommentIds, ...commentsOnHisPosts.rows.map(r => r.id)]));
  counts.comments = (await c.query(
    'SELECT count(*)::int AS n FROM comments WHERE user_id=$1 OR post_id = ANY($2::text[])', [targetId, postIds])).rows[0].n;
  let keptReplies = [];
  if (hasParentId && hisCommentIds.length) {
    const rr = await c.query(
      `SELECT id FROM comments WHERE parent_id = ANY($1::int[]) AND user_id <> $2
       AND NOT (post_id = ANY($3::text[]))`, [hisCommentIds, targetId, postIds]);
    keptReplies = rr.rows.map(r => r.id);
  }
  counts.replies_kept_parent_detached = keptReplies.length;
  counts.follows = (await c.query('SELECT count(*)::int AS n FROM follows WHERE follower_id=$1 OR following_id=$1', [targetId])).rows[0].n;
  counts.follow_requests = hasFollowRequests
    ? (await c.query('SELECT count(*)::int AS n FROM follow_requests WHERE requester_id=$1 OR target_id=$1', [targetId])).rows[0].n : 0;
  counts.saves = (await c.query('SELECT count(*)::int AS n FROM saves WHERE user_id=$1 OR post_id = ANY($2::text[])', [targetId, postIds])).rows[0].n;
  counts.notifications = hasNotifications
    ? (await c.query('SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 OR actor_id=$1 OR post_id = ANY($2::text[])', [targetId, postIds])).rows[0].n : 0;
  counts.stories = storyIds.length;
  counts.story_views = hasStoryViews
    ? (await c.query('SELECT count(*)::int AS n FROM story_views WHERE user_id=$1 OR story_id = ANY($2::text[])', [targetId, storyIds])).rows[0].n : 0;
  counts.messages = hasMessages
    ? (await c.query('SELECT count(*)::int AS n FROM messages WHERE from_id=$1 OR to_id=$1', [targetId])).rows[0].n : 0;
  counts.media_files = mediaToDelete.length;
  counts.media_protected_referenced_by_others = protectedMedia.size;
  // Optional session-like tables.
  for (const t of ['sessions', 'refresh_tokens', 'password_resets']) {
    if (await tableExists(c, t)) {
      const hasUser = await columnExists(c, t, 'user_id');
      if (hasUser) counts[t] = (await c.query(`SELECT count(*)::int AS n FROM ${t} WHERE user_id=$1`, [targetId])).rows[0].n;
    }
  }

  // Unhandled tables with foreign keys to rows we are about to delete.
  const unhandled = [];
  const fk = await c.query(`
    SELECT conrelid::regclass::text AS tbl, a.attname AS col, confrelid::regclass::text AS ref
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND confrelid IN (to_regclass('public.users'), to_regclass('public.posts'),
                        to_regclass('public.stories'), to_regclass('public.comments'))`);
  for (const row of fk.rows) {
    const tbl = row.tbl.replace(/^public\./, '');
    if (HANDLED_TABLES.has(tbl)) continue;
    const ref = row.ref.replace(/^public\./, '');
    let ids;
    if (ref === 'users') ids = [targetId];
    else if (ref === 'posts') ids = postIds;
    else if (ref === 'stories') ids = storyIds;
    else ids = allCommentIds;
    let n = 0;
    try {
      const q = Array.isArray(ids) && typeof ids[0] === 'number' && ref === 'users'
        ? await c.query(`SELECT count(*)::int AS n FROM ${tbl} WHERE ${row.col} = $1`, [targetId])
        : await c.query(`SELECT count(*)::int AS n FROM ${tbl} WHERE ${row.col} = ANY($1)`, [ids]);
      n = q.rows[0].n;
    } catch (_) { n = -1; }
    if (n !== 0) unhandled.push({ table: tbl, column: row.col, references: ref, rows: n });
  }

  // Local uploads (dev/local storage only).
  const uploadsDir = typeof args['uploads-dir'] === 'string' ? args['uploads-dir'] : path.join(process.cwd(), 'uploads');
  let uploadFiles = [];
  if (fs.existsSync(uploadsDir) && fs.statSync(uploadsDir).isDirectory()) {
    uploadFiles = fs.readdirSync(uploadsDir)
      .filter(f => mediaToDelete.includes(f) && fs.statSync(path.join(uploadsDir, f)).isFile());
  }

  out.user = {
    id: user.id, username: user.username, display_name: user.display_name,
    is_founder: !!user.is_founder, is_private: !!user.is_private,
    token_version: user.token_version, created_at: user.created_at,
  };
  out.posts = posts.rows;
  out.stories = stories.rows;
  out.media = { toDelete: mediaToDelete, ownedRows: mediaOwnedRows, protected: Array.from(protectedMedia) };
  out.uploadFiles = uploadFiles;
  out.uploadsDir = uploadsDir;
  out.counts = counts;
  out.unhandled = unhandled;
  out.keptReplies = keptReplies;
  out._ids = { postIds, storyIds, hisCommentIds, allCommentIds, mediaToDelete, hasTokenVersion, hasFollowRequests, hasStoryViews, hasMedia, hasStories, hasMessages, hasNotifications, hasParentId };
  return out;
}

// Counts of rows that do NOT belong to the target; must be identical before/after apply.
async function othersCounts(c, targetId, info) {
  const { postIds, storyIds, mediaToDelete, hasFollowRequests, hasStoryViews, hasMedia } = info._ids;
  const onlyIf = async (tbl, sql, params) => (await tableExists(c, tbl)) ? (await c.query(sql, params)).rows[0].n : null;
  return {
    users: (await c.query('SELECT count(*)::int AS n FROM users WHERE id <> $1', [targetId])).rows[0].n,
    posts: (await c.query('SELECT count(*)::int AS n FROM posts WHERE user_id IS DISTINCT FROM $1', [targetId])).rows[0].n,
    likes: (await c.query('SELECT count(*)::int AS n FROM likes WHERE user_id <> $1 AND NOT (post_id = ANY($2::text[]))', [targetId, postIds])).rows[0].n,
    comments: (await c.query('SELECT count(*)::int AS n FROM comments WHERE user_id <> $1 AND NOT (post_id = ANY($2::text[]))', [targetId, postIds])).rows[0].n,
    follows: (await c.query('SELECT count(*)::int AS n FROM follows WHERE follower_id <> $1 AND following_id <> $1', [targetId])).rows[0].n,
    saves: (await c.query('SELECT count(*)::int AS n FROM saves WHERE user_id <> $1 AND NOT (post_id = ANY($2::text[]))', [targetId, postIds])).rows[0].n,
    notifications: await onlyIf('notifications',
      'SELECT count(*)::int AS n FROM notifications WHERE user_id <> $1 AND actor_id IS DISTINCT FROM $1 AND (post_id IS NULL OR NOT (post_id = ANY($2::text[])))', [targetId, postIds]),
    stories: await onlyIf('stories', 'SELECT count(*)::int AS n FROM stories WHERE user_id IS DISTINCT FROM $1', [targetId]),
    story_views: hasStoryViews
      ? (await c.query('SELECT count(*)::int AS n FROM story_views WHERE user_id <> $1 AND NOT (story_id = ANY($2::text[]))', [targetId, storyIds])).rows[0].n : null,
    messages: await onlyIf('messages',
      'SELECT count(*)::int AS n FROM messages WHERE from_id IS DISTINCT FROM $1 AND to_id IS DISTINCT FROM $1', [targetId]),
    media_files: hasMedia
      ? (await c.query('SELECT count(*)::int AS n FROM media_files WHERE NOT (name = ANY($1::text[]))', [mediaToDelete])).rows[0].n : null,
    follow_requests: hasFollowRequests
      ? (await c.query('SELECT count(*)::int AS n FROM follow_requests WHERE requester_id <> $1 AND target_id <> $1', [targetId])).rows[0].n : null,
  };
}

async function main() {
  const envProblems = environmentProblems();
  const client = new Client({ connectionString: RAW_URL, application_name: 'wisal-delete-test-account' });
  await client.connect();

  const dbInfo = (await client.query(
    'SELECT current_database() AS database, current_user AS "user", coalesce(inet_server_addr()::text, \'local\') AS host, inet_server_port() AS port, current_setting(\'server_version\') AS server_version'
  )).rows[0];
  const info = {
    mode: APPLY ? 'apply' : 'dry-run',
    environment: { ...ENV_INFO, url: maskUrl(RAW_URL), connection: URL_INFO, server: dbInfo },
    productionChecks: envProblems,
    stagingConfirmed: args['i-confirm-staging'] === true || args['i-confirm-staging'] === 'true',
  };

  // ---- read-only discovery mode ----
  if (typeof args.find === 'string' && args.find) {
    const rows = await findUsers(client, args.find);
    await client.end();
    const report = { ok: true, mode: 'find', environment: info.environment, productionChecks: envProblems, query: args.find, matches: rows };
    if (JSON_OUT) { console.log(JSON.stringify(report, null, 2)); return; }
    console.log(`Database: ${URL_INFO.user}@${URL_INFO.host}:${URL_INFO.port}/${URL_INFO.database}  (env NODE_ENV=${ENV_INFO.NODE_ENV || '-'}, APP_ENV=${ENV_INFO.APP_ENV || '-'})`);
    if (envProblems.length) { console.log('WARNING: environment looks like PRODUCTION: ' + envProblems.join('; ')); }
    console.log(`Matches for "${args.find}" (read-only, nothing changed):`);
    if (!rows.length) console.log('  (no matches)');
    for (const r of rows) {
      console.log(`  id=${r.id}  username=${r.username}  display_name=${r.display_name || ''}  founder=${r.is_founder ? 'YES' : 'no'}  private=${r.is_private ? 'yes' : 'no'}  posts=${r.posts}  stories=${r.stories}  created=${r.created_at ? new Date(r.created_at).toISOString() : '-'}`);
    }
    return;
  }

  // ---- target id required ----
  const idRaw = args.id;
  if (idRaw === undefined || !/^[1-9][0-9]{0,9}$/.test(String(idRaw))) {
    await client.end();
    die('Provide the numeric account id with --id=<number>. Use --find="name" first to locate it read-only.');
  }
  const targetId = parseInt(idRaw, 10);

  if (envProblems.length) {
    await client.end();
    die('Refusing to run: environment looks like PRODUCTION: ' + envProblems.join('; '));
  }

  await client.query(APPLY ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
  await client.query("SET LOCAL lock_timeout = '5s'");
  let result, othersBefore, otherUsersBefore;
  try {
    result = await inspect(client, targetId);
    if (result.notFound) {
      await client.query('ROLLBACK');
      await client.end();
      die(`No account with id=${targetId} in this database. Nothing changed.`, 1);
    }
    const u = result.user;
    if (u.is_founder) { await client.query('ROLLBACK'); await client.end(); die(`Refusing: account id=${targetId} (${u.username}) is the founder account.`, 1); }
    if (String(u.username).toLowerCase() === FOUNDER_USERNAME) { await client.query('ROLLBACK'); await client.end(); die(`Refusing: account id=${targetId} has the founder username ${FOUNDER_USERNAME}.`, 1); }
    const founderRow = await client.query('SELECT id FROM users WHERE is_founder = true AND id = $1', [targetId]);
    if (founderRow.rowCount) { await client.query('ROLLBACK'); await client.end(); die('Refusing: target is flagged as founder.', 1); }

    if (result.unhandled.length) {
      const msg = 'Unhandled tables reference this account: ' + result.unhandled.map(x => `${x.table}.${x.column} (${x.rows} rows)`).join(', ');
      if (APPLY) { await client.query('ROLLBACK'); await client.end(); die('Refusing to apply: ' + msg + '. Add handling before deleting.', 1); }
      info.warning = msg;
    }

    othersBefore = await othersCounts(client, targetId, result);
    otherUsersBefore = (await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n;

    if (!APPLY) {
      await client.query('ROLLBACK');
      report(result, info, null);
      await client.end();
      return;
    }

    // ---- apply ----
    if (!info.stagingConfirmed) { await client.query('ROLLBACK'); await client.end(); die('Refusing to apply without --i-confirm-staging.', 1); }
    if (args['confirm-db'] !== dbInfo.database) {
      await client.query('ROLLBACK'); await client.end();
      die(`--confirm-db must exactly match the connected database name "${dbInfo.database}".`, 1);
    }
    if (args['confirm-username'] !== u.username) {
      await client.query('ROLLBACK'); await client.end();
      die(`--confirm-username must exactly match the account username "${u.username}".`, 1);
    }

    const ids = result._ids;
    const deleted = {};

    if (ids.hasParentId && result.keptReplies.length) {
      const r = await client.query(
        `UPDATE comments SET parent_id = NULL WHERE parent_id = ANY($1::int[]) AND user_id <> $2
         AND NOT (post_id = ANY($3::text[]))`, [ids.hisCommentIds, targetId, ids.postIds]);
      deleted.replies_parent_detached = r.rowCount;
    }
    if (ids.hasStoryViews) {
      deleted.story_views = (await client.query('DELETE FROM story_views WHERE user_id=$1 OR story_id = ANY($2::text[])', [targetId, ids.storyIds])).rowCount;
    }
    if (ids.hasMessages) {
      deleted.messages = (await client.query('DELETE FROM messages WHERE from_id=$1 OR to_id=$1', [targetId])).rowCount;
    }
    if (ids.hasNotifications) {
      deleted.notifications = (await client.query('DELETE FROM notifications WHERE user_id=$1 OR actor_id=$1 OR post_id = ANY($2::text[])', [targetId, ids.postIds])).rowCount;
    }
    deleted.likes = (await client.query('DELETE FROM likes WHERE user_id=$1 OR post_id = ANY($2::text[])', [targetId, ids.postIds])).rowCount;
    deleted.saves = (await client.query('DELETE FROM saves WHERE user_id=$1 OR post_id = ANY($2::text[])', [targetId, ids.postIds])).rowCount;
    deleted.comments = (await client.query('DELETE FROM comments WHERE user_id=$1 OR post_id = ANY($2::text[])', [targetId, ids.postIds])).rowCount;
    deleted.follows = (await client.query('DELETE FROM follows WHERE follower_id=$1 OR following_id=$1', [targetId])).rowCount;
    if (ids.hasFollowRequests) {
      deleted.follow_requests = (await client.query('DELETE FROM follow_requests WHERE requester_id=$1 OR target_id=$1', [targetId])).rowCount;
    }
    for (const t of ['sessions', 'refresh_tokens', 'password_resets']) {
      if (await tableExists(client, t) && await columnExists(client, t, 'user_id')) {
        deleted[t] = (await client.query(`DELETE FROM ${t} WHERE user_id=$1`, [targetId])).rowCount;
      }
    }
    if (ids.hasStories) {
      deleted.stories = (await client.query('DELETE FROM stories WHERE user_id=$1', [targetId])).rowCount;
    }
    deleted.posts = (await client.query('DELETE FROM posts WHERE user_id=$1', [targetId])).rowCount;
    if (ids.hasMedia && ids.mediaToDelete.length) {
      deleted.media_files = (await client.query('DELETE FROM media_files WHERE name = ANY($1::text[])', [ids.mediaToDelete])).rowCount;
    } else deleted.media_files = 0;

    // End the account's sessions explicitly, then delete the account row itself.
    if (ids.hasTokenVersion) {
      await client.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [targetId]);
      deleted.token_version_incremented = 1;
    }
    const delUser = await client.query(
      `DELETE FROM users WHERE id = $1 AND is_founder = false AND lower(username) <> $2`, [targetId, FOUNDER_USERNAME]);
    deleted.users = delUser.rowCount;
    if (delUser.rowCount !== 1) throw new Error('Expected to delete exactly 1 account row, got ' + delUser.rowCount);

    // Verify target has no remaining rows and other users' data is untouched.
    const remaining = await inspect(client, targetId);
    const relatedLeft = Object.entries(remaining.counts || {}).filter(([k, v]) => typeof v === 'number' && v > 0 && !k.startsWith('replies_kept') && k !== 'media_protected_referenced_by_others');
    if (!remaining.notFound || relatedLeft.length) {
      throw new Error('Post-delete verification failed: ' + JSON.stringify(remaining.notFound ? relatedLeft : 'account still exists'));
    }
    const othersAfter = await othersCounts(client, targetId, result);
    const diffs = [];
    for (const k of Object.keys(othersBefore)) {
      if (othersBefore[k] !== othersAfter[k]) diffs.push(`${k}: ${othersBefore[k]} -> ${othersAfter[k]}`);
    }
    if (diffs.length) throw new Error('Other users data would change, rolling back: ' + diffs.join('; '));
    const totalUsersAfter = (await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n;

    await client.query('COMMIT');

    // Local upload files (if any) are removed only after a successful commit.
    deleted.local_upload_files = [];
    for (const f of result.uploadFiles) {
      try { fs.unlinkSync(path.join(result.uploadsDir, f)); deleted.local_upload_files.push(f); }
      catch (e) { deleted.local_upload_files.push(f + ' (failed: ' + e.code + ')'); }
    }

    report(result, info, {
      deleted,
      verification: {
        target_removed: true,
        others_before: othersBefore,
        others_after: othersAfter,
        others_unchanged: true,
        users_total_before: otherUsersBefore,
        users_total_after: totalUsersAfter,
      },
    });
    await client.end();
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    try { await client.end(); } catch (_) {}
    die(e.message || String(e), 1);
  }

  function report(res, envInfo, applyResult) {
    const c = res.counts;
    if (JSON_OUT) {
      const payload = {
        ok: true, mode: envInfo.mode,
        environment: envInfo.environment,
        productionChecks: envInfo.productionChecks,
        stagingConfirmed: envInfo.stagingConfirmed,
        target: res.user,
        linkedData: {
          counts: c,
          post_ids: res.posts.map(p => p.id),
          posts: res.posts.map(p => ({ id: p.id, kind: p.kind, created_at: p.created_at, caption: (p.caption || '').slice(0, 60) })),
          story_ids: res.stories.map(s => s.id),
          stories: res.stories.map(s => ({ id: s.id, created_at: s.created_at })),
          media_files: res.media.toDelete,
          media_owned_rows: res.media.ownedRows,
          media_protected_referenced_by_others: res.media.protected,
          upload_files: res.uploadFiles,
          replies_by_others_kept: res.keptReplies,
        },
        unhandledReferences: res.unhandled,
        warning: envInfo.warning || null,
        applied: applyResult || null,
      };
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    const L = [];
    L.push('==============================================================');
    L.push(`  ${envInfo.mode === 'apply' ? 'APPLY' : 'DRY-RUN (nothing changed)'} — delete one test account`);
    L.push('==============================================================');
    L.push(`Database : ${envInfo.environment.connection.user}@${envInfo.environment.connection.host}:${envInfo.environment.connection.port}/${dbInfo.database}`);
    L.push(`Server   : PostgreSQL ${String(dbInfo.server_version).split(' ')[0]} at ${dbInfo.host}:${dbInfo.port}`);
    L.push(`Env flags: NODE_ENV=${ENV_INFO.NODE_ENV || '-'} APP_ENV=${ENV_INFO.APP_ENV || '-'} ENVIRONMENT=${ENV_INFO.ENVIRONMENT || '-'} RENDER=${ENV_INFO.RENDER || '-'}${ENV_INFO.RENDER_SERVICE_NAME ? ' (' + ENV_INFO.RENDER_SERVICE_NAME + ')' : ''}`);
    L.push(`URL      : ${envInfo.environment.url}`);
    L.push(`Production check: ${envInfo.productionChecks.length ? 'FAILED -> ' + envInfo.productionChecks.join('; ') : 'PASSED (no production indicators found)'}`);
    L.push(`Staging confirmation flag provided: ${envInfo.stagingConfirmed ? 'yes' : 'no'}`);
    if (envInfo.warning) L.push(`WARNING  : ${envInfo.warning}`);
    L.push('');
    L.push('TARGET ACCOUNT');
    L.push(`  id=${res.user.id}  username=${res.user.username}  display_name=${res.user.display_name || '-'}`);
    L.push(`  founder=${res.user.is_founder ? 'YES (BLOCKED)' : 'no'}  private=${res.user.is_private ? 'yes' : 'no'}  token_version=${res.user.token_version === null ? 'n/a' : res.user.token_version}  created=${res.user.created_at ? new Date(res.user.created_at).toISOString() : '-'}`);
    L.push('');
    L.push('LINKED DATA TO DELETE');
    const rows = [
      ['account row (users)', 1],
      ['posts (owned)', c.posts],
      ['stories (owned)', c.stories],
      ['story_views (his or on his stories)', c.story_views],
      ['messages (from/to him)', c.messages],
      ['notifications (his, by him, or about his posts)', c.notifications],
      ['likes (by him or on his posts)', c.likes],
      ['saves (by him or on his posts)', c.saves],
      ['comments (by him or on his posts)', c.comments],
      ['follows (either direction)', c.follows],
      ['follow_requests (either direction)', c.follow_requests],
      ['media_files (DB media owned/referenced by him)', c.media_files],
    ];
    for (const t of ['sessions', 'refresh_tokens', 'password_resets']) if (c[t] !== undefined) rows.push([t, c[t]]);
    for (const [name, n] of rows) L.push(`  ${String(n).padStart(5)}  ${name}`);
    if (c.media_files || res.media.toDelete.length) {
      L.push('  media names: ' + (res.media.toDelete.join(', ') || '-'));
    }
    if (res.uploadsDir && res.uploadFiles.length) L.push(`  local upload files: ${res.uploadFiles.join(', ')} (dir: ${res.uploadsDir})`);
    if (c.media_protected_referenced_by_others) L.push(`  media kept because other accounts reference them: ${res.media.protected.join(', ')}`);
    if (res.keptReplies.length) L.push(`  replies by other users kept (parent_id detached, not deleted): ${res.keptReplies.length}`);
    if (res.unhandled.length) {
      L.push('  UNHANDLED REFERENCES (apply will be refused until handled):');
      for (const x of res.unhandled) L.push(`    ${x.table}.${x.column} -> ${x.references} (${x.rows} rows)`);
    }
    if (res.posts.length) {
      L.push('  post ids: ' + res.posts.map(p => `${p.id}(${p.kind})`).join(', '));
    }
    if (res.stories.length) L.push('  story ids: ' + res.stories.map(s => s.id).join(', '));
    L.push('');
    if (!applyResult) {
      L.push('DRY-RUN complete — the transaction was rolled back; NOTHING was changed.');
      L.push(`To apply after approval: --id=${res.user.id} --apply --confirm-username=${res.user.username} --confirm-db=${dbInfo.database} --i-confirm-staging`);
    } else {
      L.push('APPLY complete (committed)');
      L.push('Deleted rows: ' + JSON.stringify(applyResult.deleted));
      const v = applyResult.verification;
      L.push(`Verification: target removed=${v.target_removed}; other users' rows unchanged=${v.others_unchanged}; users total ${v.users_total_before} -> ${v.users_total_after}`);
      L.push('Other users before/after: ' + JSON.stringify(v.others_before) + ' / ' + JSON.stringify(v.others_after));
    }
    L.push('==============================================================');
    console.log(L.join('\n'));
  }
}

main().catch(e => die(e.message || String(e), 1));
